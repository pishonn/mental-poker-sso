// Expected public signals rebuilt from trusted state, never from the log
// entry under audit. A ProofAccepted log is accepted by the client only if its
// publicSignals equal these values exactly and the Groth16 proof verifies.
import type { Decimal } from "./field";
import type { Ciphertext, PointDec, ProtocolMath } from "./protocol";
import { decodePoint } from "./babyjub";
import { canonicalUInt, fieldElement, toDecimal } from "./field";
import { DECK_SIZE } from "./spec";

const dec = (value: unknown): Decimal => toDecimal(fieldElement(value));
const point = (p: PointDec): [Decimal, Decimal] => {
  const [x, y] = decodePoint(p);
  return [toDecimal(x), toDecimal(y)];
};

export function expectedKeySignals(math: ProtocolMath, s: { ctx: Decimal; pk: PointDec }): Decimal[] {
  return [dec(s.ctx), ...point(s.pk), math.contextTag(s.ctx)];
}

export function expectedShuffleSignals(
  math: ProtocolMath,
  s: { ctx: Decimal; prevDeck: readonly Ciphertext[]; nextDeck: readonly Ciphertext[]; jointPk: PointDec; shufflerKey?: PointDec }
): Decimal[] {
  const tag = s.shufflerKey ? math.shuffleContextTag(s.ctx, s.shufflerKey) : math.contextTag(s.ctx);
  return [dec(s.ctx), math.deckRoot(s.prevDeck), math.deckRoot(s.nextDeck), ...point(s.jointPk), tag];
}

export function expectedShareSignals(
  math: ProtocolMath,
  s: { ctx: Decimal; deck: readonly Ciphertext[]; index: number; pk: PointDec; share: PointDec }
): Decimal[] {
  const i = Number(canonicalUInt(s.index, BigInt(DECK_SIZE)));
  const ciphertext = s.deck[i].map(dec);
  return [
    dec(s.ctx),
    math.deckRoot(s.deck),
    String(i),
    ...point(s.pk),
    ...ciphertext,
    ...point(s.share),
    math.contextTag(s.ctx)
  ];
}

export function signalsEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((value, i) => typeof value === "string" && value === b[i])
  );
}
