// Browser-side protocol math: initial deck, Poseidon deck tree, joint key,
// ElGamal re-encryption and decryption shares, and Circom witness inputs.
// The witness schema matches circuits/src/*.circom and is differentially
// tested against circuits/lib/protocol.mjs (test/differential.test.ts).
import {
  BASE8,
  INVERSE_COFACTOR,
  addPoints,
  decodePoint,
  encodePoint,
  inSubgroup,
  isIdentity,
  mulPoint,
  negate,
  pointKey,
  type Point,
  type PointDec
} from "./babyjub";
import { FR, canonicalUInt, fieldElement, secretScalar, toDecimal, type Decimal } from "./field";
import { loadPoseidon, type PoseidonHash } from "./poseidon";
import { DECK_SIZE, TREE_SIZE } from "./spec";

export type { PointDec } from "./babyjub";
export type Ciphertext = readonly [Decimal, Decimal, Decimal, Decimal];

export interface KeyWitnessInput {
  ctx: Decimal;
  ctxTag: Decimal;
  pkX: Decimal;
  pkY: Decimal;
  secret: Decimal;
}

export interface ShuffleWitnessInput {
  ctx: Decimal;
  ctxTag: Decimal;
  prevRoot: Decimal;
  nextRoot: Decimal;
  jointPkX: Decimal;
  jointPkY: Decimal;
  oldDeck: Ciphertext[];
  newDeck: Ciphertext[];
  permutation: number[][];
  randomizers: Decimal[];
  shuffleSecret?: Decimal;
  jointLift: PointDec;
  oldRLifts: PointDec[];
  oldSLifts: PointDec[];
}

export interface ShareWitnessInput {
  ctx: Decimal;
  deckRoot: Decimal;
  index: Decimal;
  pkX: Decimal;
  pkY: Decimal;
  Rx: Decimal;
  Ry: Decimal;
  Sx: Decimal;
  Sy: Decimal;
  shareX: Decimal;
  shareY: Decimal;
  ctxTag: Decimal;
  secret: Decimal;
  siblings: Decimal[];
  rLift: PointDec;
  sLift: PointDec;
}

export type WitnessInput = KeyWitnessInput | ShuffleWitnessInput | ShareWitnessInput;

export interface ProtocolMath {
  hash: PoseidonHash;
  contextTag(ctx: unknown): Decimal;
  shuffleContextTag(ctx: unknown, pk: PointDec): Decimal;
  shuffleOrder(ctx: unknown, secret: unknown): number[];
  publicKey(secret: unknown): PointDec;
  initialDeck(): Ciphertext[];
  deckTree(deck: readonly Ciphertext[]): Decimal[];
  deckRoot(deck: readonly Ciphertext[]): Decimal;
  merkleSiblings(deck: readonly Ciphertext[], index: number): Decimal[];
  jointKey(keys: readonly PointDec[]): PointDec;
  keyInput(ctx: unknown, secret: unknown): KeyWitnessInput;
  shuffleInput(
    ctx: unknown,
    oldDeck: readonly Ciphertext[],
    jointPk: PointDec,
    indices: readonly number[],
    randomizers: readonly unknown[],
    shuffleSecret?: unknown
  ): ShuffleWitnessInput;
  shareInput(ctx: unknown, deck: readonly Ciphertext[], index: unknown, secret: unknown): ShareWitnessInput;
  computeShare(ciphertext: Ciphertext, secret: unknown): PointDec;
  openCard(ciphertext: Ciphertext, shares: readonly PointDec[]): number;
  decryptOwnCard(ciphertext: Ciphertext, otherShares: readonly PointDec[], secret: unknown): number;
}

export async function createProtocolMath(): Promise<ProtocolMath> {
  return buildProtocolMath(await loadPoseidon());
}

const factorials = [1n];
for (let i = 1; i <= DECK_SIZE; i++) factorials.push(factorials[i - 1] * BigInt(i));
const shuffleCount = factorials[DECK_SIZE];
const shuffleSampleLimit = FR - FR % shuffleCount;

export function buildProtocolMath(hash: PoseidonHash): ProtocolMath {
  const cards: Point[] = [];
  for (let i = 0, p: Point = BASE8; i < DECK_SIZE; i++, p = addPoints(p, BASE8)) cards.push(p);
  const cardNumbers = new Map(cards.map((p, i) => [pointKey(p), i] as const));

  const subgroup = (value: readonly unknown[]): Point => {
    const p = decodePoint(value);
    if (!inSubgroup(p)) throw new RangeError("Expected a Baby Jubjub subgroup point");
    return p;
  };
  const lift = (p: Point): PointDec => encodePoint(mulPoint(p, INVERSE_COFACTOR));
  const contextTag = (ctx: unknown): Decimal => hash([1n, fieldElement(ctx)]);
  const shuffleContextTag = (ctx: unknown, pk: PointDec): Decimal => hash([2n, fieldElement(ctx), ...decodePoint(pk), 0n]);
  const contextInput = (ctx: unknown) => {
    const field = toDecimal(fieldElement(ctx));
    return { ctx: field, ctxTag: hash([1n, field]) };
  };

  function checkDeck(deck: readonly Ciphertext[]): void {
    if (!Array.isArray(deck) || deck.length !== DECK_SIZE) throw new RangeError("Expected 52 ciphertexts");
    for (const entry of deck) {
      if (!Array.isArray(entry) || entry.length !== 4) throw new RangeError("Expected [Rx,Ry,Sx,Sy]");
    }
  }

  function deckTree(deck: readonly Ciphertext[]): Decimal[] {
    checkDeck(deck);
    const heap: Decimal[] = Array(TREE_SIZE * 2).fill("0");
    for (let i = 0; i < DECK_SIZE; i++) heap[TREE_SIZE + i] = hash([i, ...deck[i]]);
    for (let i = TREE_SIZE - 1; i > 0; i--) heap[i] = hash([heap[i * 2], heap[i * 2 + 1]]);
    return heap;
  }

  function siblingsFrom(heap: readonly Decimal[], index: number): Decimal[] {
    const siblings: Decimal[] = [];
    for (let cursor = TREE_SIZE + index; cursor > 1; cursor >>= 1) siblings.push(heap[cursor ^ 1]);
    return siblings;
  }

  function publicKey(secret: unknown): PointDec {
    return encodePoint(mulPoint(BASE8, secretScalar(secret)));
  }

  function jointKey(keys: readonly PointDec[]): PointDec {
    let joint: Point = [0n, 1n];
    for (const key of keys) {
      const pk = subgroup(key);
      if (isIdentity(pk)) throw new RangeError("Identity player key");
      joint = addPoints(joint, pk);
    }
    if (isIdentity(joint)) throw new RangeError("Identity aggregate key");
    return encodePoint(joint);
  }

  function keyInput(ctx: unknown, secret: unknown): KeyWitnessInput {
    const x = secretScalar(secret);
    const [pkX, pkY] = encodePoint(mulPoint(BASE8, x));
    return { ...contextInput(ctx), pkX, pkY, secret: toDecimal(x) };
  }

  function shuffleOrder(ctx: unknown, secret: unknown): number[] {
    const field = fieldElement(ctx);
    const scalar = secretScalar(secret);
    for (let attempt = 0; attempt < 5; attempt++) {
      const sample = BigInt(hash([3n, scalar, field, attempt]));
      if (sample >= shuffleSampleLimit) continue;
      let rank = sample % shuffleCount;
      const remaining = Array.from({ length: DECK_SIZE }, (_, index) => index);
      const order: number[] = [];
      for (let size = DECK_SIZE; size > 0; size--) {
        const place = factorials[size - 1];
        order.push(remaining.splice(Number(rank / place), 1)[0]);
        rank %= place;
      }
      return order;
    }
    throw new RangeError("No shuffle sample in the unbiased range");
  }

  function shuffleInput(
    ctx: unknown,
    oldDeck: readonly Ciphertext[],
    jointPk: PointDec,
    indices: readonly number[],
    randomizers: readonly unknown[],
    shuffleSecret?: unknown
  ): ShuffleWitnessInput {
    if (
      !Array.isArray(indices) ||
      indices.length !== DECK_SIZE ||
      new Set(indices).size !== DECK_SIZE ||
      !indices.every((i) => Number.isInteger(i) && i >= 0 && i < DECK_SIZE)
    ) {
      throw new RangeError("Expected a 52-card permutation");
    }
    if (!Array.isArray(randomizers) || randomizers.length !== DECK_SIZE) throw new RangeError("Expected 52 randomizers");
    const prevRoot = deckTree(oldDeck)[1];
    const joint = subgroup(jointPk);
    if (isIdentity(joint)) throw new RangeError("Identity aggregate key");

    const oldR = oldDeck.map((entry) => subgroup(entry.slice(0, 2)));
    const oldS = oldDeck.map((entry) => subgroup(entry.slice(2, 4)));
    const nonces = randomizers.map((r) => secretScalar(r));
    const newDeck: Ciphertext[] = indices.map((source, i) => {
      const r = addPoints(oldR[source], mulPoint(BASE8, nonces[i]));
      if (isIdentity(r)) throw new RangeError("Identity shuffle output");
      const s = addPoints(oldS[source], mulPoint(joint, nonces[i]));
      return [...encodePoint(r), ...encodePoint(s)] as Ciphertext;
    });
    const [jointPkX, jointPkY] = encodePoint(joint);
    const context = contextInput(ctx);
    const secret = shuffleSecret === undefined ? undefined : toDecimal(secretScalar(shuffleSecret));
    return {
      ...context,
      ...(secret !== undefined && { shuffleSecret: secret, ctxTag: shuffleContextTag(context.ctx, publicKey(secret)) }),
      prevRoot,
      nextRoot: deckTree(newDeck)[1],
      jointPkX,
      jointPkY,
      oldDeck: oldDeck.map((entry) => [...entry] as Ciphertext),
      newDeck,
      permutation: indices.map((source) => Array.from({ length: DECK_SIZE }, (_, j) => Number(source === j))),
      randomizers: nonces.map(toDecimal),
      jointLift: lift(joint),
      oldRLifts: oldR.map(lift),
      oldSLifts: oldS.map(lift)
    };
  }

  function shareInput(ctx: unknown, deck: readonly Ciphertext[], index: unknown, secret: unknown): ShareWitnessInput {
    const i = Number(canonicalUInt(index, BigInt(DECK_SIZE)));
    const { ctx: field, ctxTag, pkX, pkY, secret: x } = keyInput(ctx, secret);
    const heap = deckTree(deck);
    const r = subgroup(deck[i].slice(0, 2));
    const s = subgroup(deck[i].slice(2, 4));
    if (isIdentity(r)) throw new RangeError("Identity ciphertext R");
    const [Rx, Ry] = encodePoint(r);
    const [Sx, Sy] = encodePoint(s);
    const [shareX, shareY] = encodePoint(mulPoint(r, BigInt(x)));
    return {
      ctx: field,
      deckRoot: heap[1],
      index: String(i),
      pkX,
      pkY,
      Rx,
      Ry,
      Sx,
      Sy,
      shareX,
      shareY,
      ctxTag,
      secret: x,
      siblings: siblingsFrom(heap, i),
      rLift: lift(r),
      sLift: lift(s)
    };
  }

  function computeShare(ciphertext: Ciphertext, secret: unknown): PointDec {
    const r = subgroup(ciphertext.slice(0, 2));
    if (isIdentity(r)) throw new RangeError("Identity ciphertext R");
    return encodePoint(mulPoint(r, secretScalar(secret)));
  }

  function openCard(ciphertext: Ciphertext, shares: readonly PointDec[]): number {
    let unmasked = subgroup(ciphertext.slice(2, 4));
    if (shares.length === 0) throw new RangeError("Expected decryption shares");
    for (const share of shares) unmasked = addPoints(unmasked, negate(subgroup(share)));
    const card = cardNumbers.get(pointKey(unmasked));
    if (card === undefined) throw new RangeError("Shares did not open a card");
    return card;
  }

  return {
    hash,
    contextTag,
    shuffleContextTag,
    shuffleOrder,
    publicKey,
    initialDeck: () => cards.map((p) => ["0", "1", ...encodePoint(p)] as Ciphertext),
    deckTree,
    deckRoot: (deck) => deckTree(deck)[1],
    merkleSiblings: (deck, index) => siblingsFrom(deckTree(deck), Number(canonicalUInt(index, BigInt(DECK_SIZE)))),
    jointKey,
    keyInput,
    shuffleInput,
    shareInput,
    computeShare,
    openCard,
    // The holder's own share is computed here and never leaves the browser.
    decryptOwnCard: (ciphertext, otherShares, secret) =>
      openCard(ciphertext, [...otherShares, computeShare(ciphertext, secret)])
  };
}
