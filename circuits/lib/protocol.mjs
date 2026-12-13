import { buildBabyjub, buildPoseidon } from "circomlibjs";
import ethers from "ethers";
import { DECK_SIZE, FR, IDENTITY, SUBORDER, TREE_SIZE } from "./spec.mjs";

export * from "./spec.mjs";

const { defaultAbiCoder, keccak256 } = ethers.utils;
// Because SUBORDER = 1 (mod 8), this is 8^-1 in the prime-order subgroup.
const INVERSE_COFACTOR = (7n * SUBORDER + 1n) / 8n;
const CONTEXT_TYPES = ["uint16", "uint256", "address", "bytes32", "uint32", "uint8", "uint32", "address"];
const PROOF_TYPES = ["uint256[2]", "uint256[2][2]", "uint256[2]"];
const PAIRING_BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

function canonicalUInt(value, upper) {
  if (
    (typeof value === "string" && !/^(0|[1-9][0-9]*)$/.test(value)) ||
    (typeof value === "number" && !Number.isSafeInteger(value)) ||
    !["string", "bigint", "number"].includes(typeof value)
  ) {
    throw new TypeError("Expected a canonical unsigned integer");
  }
  const n = BigInt(value);
  if (n < 0n || n >= upper) throw new RangeError("Unsigned integer out of range");
  return n;
}

function scalar(value) {
  const n = canonicalUInt(value, SUBORDER);
  if (n === 0n) throw new RangeError("Secret scalar must be nonzero");
  return n;
}

export function contextField({ chainId, table, matchId, handId, phase, seq, actor }) {
  const encoded = defaultAbiCoder.encode(CONTEXT_TYPES, [1, chainId, table, matchId, handId, phase, seq, actor]);
  return (BigInt(keccak256(encoded)) % FR).toString();
}

export function encodeSolidityProof(proof) {
  if (proof.protocol !== "groth16" || proof.curve !== "bn128") {
    throw new TypeError("Expected a BN254 Groth16 proof");
  }
  const pair = (coordinates) => [0, 1].map((i) => canonicalUInt(coordinates[i], PAIRING_BASE_FIELD).toString());
  return defaultAbiCoder.encode(PROOF_TYPES, [
    pair(proof.pi_a),
    [pair(proof.pi_b[0]).reverse(), pair(proof.pi_b[1]).reverse()],
    pair(proof.pi_c)
  ]);
}

export function randomScalar() {
  const bytes = new Uint8Array(32);
  for (;;) {
    globalThis.crypto.getRandomValues(bytes);
    bytes[0] &= 7;
    let n = 0n;
    for (const byte of bytes) n = (n << 8n) | BigInt(byte);
    if (n > 0n && n < SUBORDER) return n.toString();
  }
}

export function randomPermutation() {
  const indices = Array.from({ length: DECK_SIZE }, (_, i) => i);
  const sample = new Uint32Array(1);
  for (let i = DECK_SIZE - 1; i > 0; i--) {
    const span = i + 1;
    const limit = 2 ** 32 - (2 ** 32 % span);
    do {
      globalThis.crypto.getRandomValues(sample);
    } while (sample[0] >= limit);
    const j = sample[0] % span;
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  return indices;
}

export async function createMentalPokerCrypto() {
  const [curve, poseidon] = await Promise.all([buildBabyjub(), buildPoseidon()]);
  const point = (p) => {
    if (p.length !== 2) throw new RangeError("Expected an affine point");
    return p.map((coordinate) => curve.F.e(canonicalUInt(coordinate, FR)));
  };
  const encode = (p) => p.map((coordinate) => curve.F.toObject(coordinate).toString());
  const hash = (values) => poseidon.F.toObject(poseidon(values.map((value) => canonicalUInt(value, FR)))).toString();

  function subgroupPoint(p) {
    const decoded = point(p);
    if (!curve.inSubgroup(decoded)) throw new RangeError("Expected a Baby Jubjub subgroup point");
    return decoded;
  }

  function lift(decoded) {
    return encode(curve.mulPointEscalar(decoded, INVERSE_COFACTOR));
  }

  function contextInput(ctx) {
    const field = canonicalUInt(ctx, FR).toString();
    return { ctx: field, ctxTag: hash([1, field]) };
  }

  const cards = Array.from({ length: DECK_SIZE }, (_, i) => encode(curve.mulPointEscalar(curve.Base8, BigInt(i + 1))));
  const cardNumbers = new Map(cards.map((coordinates, i) => [coordinates.join(","), i]));
  const initialDeck = () => cards.map((coordinates) => [...IDENTITY, ...coordinates]);

  function tree(deck) {
    if (deck.length !== DECK_SIZE) throw new RangeError("Expected 52 ciphertexts");
    const heap = Array(TREE_SIZE * 2).fill("0");
    for (let i = 0; i < DECK_SIZE; i++) {
      if (deck[i].length !== 4) throw new RangeError("Expected [Rx,Ry,Sx,Sy]");
      heap[TREE_SIZE + i] = hash([i, ...deck[i]]);
    }
    for (let i = TREE_SIZE - 1; i > 0; i--) {
      heap[i] = hash([heap[i * 2], heap[i * 2 + 1]]);
    }
    return heap;
  }

  function deckRoot(deck) {
    return tree(deck)[1];
  }

  function jointKey(keys) {
    let joint = point(IDENTITY);
    for (const key of keys) {
      const pk = subgroupPoint(key);
      if (curve.F.isZero(pk[0])) throw new RangeError("Identity player key");
      joint = curve.addPoint(joint, pk);
    }
    if (curve.F.isZero(joint[0])) throw new RangeError("Identity aggregate key");
    return encode(joint);
  }

  function keyInput(ctx, secret) {
    const x = scalar(secret);
    const [pkX, pkY] = encode(curve.mulPointEscalar(curve.Base8, x));
    return { ...contextInput(ctx), pkX, pkY, secret: x.toString() };
  }

  function shuffleContextTag(ctx, [pkX, pkY]) {
    return hash([2, canonicalUInt(ctx, FR), canonicalUInt(pkX, FR), canonicalUInt(pkY, FR), 0]);
  }

  const factorials = [1n];
  for (let i = 1; i <= DECK_SIZE; i++) factorials.push(factorials[i - 1] * BigInt(i));
  const shuffleCount = factorials[DECK_SIZE];
  const shuffleSampleLimit = FR - FR % shuffleCount;

  function shuffleOrder(ctx, secret) {
    const field = canonicalUInt(ctx, FR);
    const x = scalar(secret);
    for (let attempt = 0; attempt < 5; attempt++) {
      const sample = BigInt(hash([3, x, field, attempt]));
      if (sample >= shuffleSampleLimit) continue;
      let rank = sample % shuffleCount;
      const remaining = Array.from({ length: DECK_SIZE }, (_, index) => index);
      const order = [];
      for (let size = DECK_SIZE; size > 0; size--) {
        const place = factorials[size - 1];
        order.push(remaining.splice(Number(rank / place), 1)[0]);
        rank %= place;
      }
      return order;
    }
    throw new RangeError("No shuffle sample in the unbiased range");
  }

  function shuffleInput(ctx, oldDeck, jointPk, indices, randomizers, shuffleSecret) {
    if (indices.length !== DECK_SIZE || new Set(indices).size !== DECK_SIZE ||
        !indices.every((i) => Number.isInteger(i) && i >= 0 && i < DECK_SIZE)) {
      throw new RangeError("Expected a 52-card permutation");
    }
    if (randomizers.length !== DECK_SIZE) throw new RangeError("Expected 52 randomizers");

    const prevRoot = deckRoot(oldDeck);
    const joint = subgroupPoint(jointPk);
    if (curve.F.isZero(joint[0])) throw new RangeError("Identity aggregate key");

    const oldR = oldDeck.map((entry) => subgroupPoint(entry.slice(0, 2)));
    const oldS = oldDeck.map((entry) => subgroupPoint(entry.slice(2, 4)));
    const newDeck = indices.map((index, i) => {
      const nonce = scalar(randomizers[i]);
      const r = curve.addPoint(oldR[index], curve.mulPointEscalar(curve.Base8, nonce));
      if (curve.F.isZero(r[0])) throw new RangeError("Identity shuffle output");
      const s = curve.addPoint(oldS[index], curve.mulPointEscalar(joint, nonce));
      return [...encode(r), ...encode(s)];
    });
    const permutation = indices.map((index) => Array.from({ length: DECK_SIZE }, (_, j) => Number(index === j)));
    const [jointPkX, jointPkY] = encode(joint);
    const context = contextInput(ctx);
    if (shuffleSecret !== undefined) {
      const { pkX, pkY, secret } = keyInput(ctx, shuffleSecret);
      context.ctxTag = shuffleContextTag(context.ctx, [pkX, pkY]);
      context.shuffleSecret = secret;
    }
    return {
      ...context, prevRoot, nextRoot: deckRoot(newDeck), jointPkX, jointPkY,
      oldDeck, newDeck, permutation, randomizers: randomizers.map(String), jointLift: lift(joint),
      oldRLifts: oldR.map(lift), oldSLifts: oldS.map(lift)
    };
  }

  function shareInput(ctx, deck, index, secret) {
    const i = Number(canonicalUInt(index, BigInt(DECK_SIZE)));
    const { ctx: field, ctxTag, pkX, pkY, secret: x } = keyInput(ctx, secret);
    const heap = tree(deck);
    const siblings = [];
    for (let cursor = TREE_SIZE + i; cursor > 1; cursor >>= 1) {
      siblings.push(heap[cursor ^ 1]);
    }
    const r = subgroupPoint(deck[i].slice(0, 2));
    const s = subgroupPoint(deck[i].slice(2, 4));
    if (curve.F.isZero(r[0])) throw new RangeError("Identity ciphertext R");
    const [Rx, Ry, Sx, Sy] = [...encode(r), ...encode(s)];
    const [shareX, shareY] = encode(curve.mulPointEscalar(r, BigInt(x)));
    return {
      ctx: field, deckRoot: heap[1], index: String(i), pkX, pkY, Rx, Ry, Sx, Sy, shareX, shareY,
      ctxTag, secret: x, siblings, rLift: lift(r), sLift: lift(s)
    };
  }

  function openCard(ciphertext, shares) {
    let unmasked = subgroupPoint(ciphertext.slice(2, 4));
    if (shares.length === 0) throw new RangeError("Expected decryption shares");
    for (const share of shares) {
      const [x, y] = subgroupPoint(share);
      unmasked = curve.addPoint(unmasked, [curve.F.neg(x), y]);
    }
    const card = cardNumbers.get(encode(unmasked).join(","));
    if (card === undefined) throw new RangeError("Shares did not open a card");
    return card;
  }

  return { initialDeck, deckRoot, jointKey, keyInput, shuffleContextTag, shuffleOrder, shuffleInput, shareInput, openCard };
}
