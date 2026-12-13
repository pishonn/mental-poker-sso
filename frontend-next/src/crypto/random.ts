// Browser CSPRNG sampling for secret keys, shuffle permutations and
// re-encryption nonces. Rejection sampling avoids modulo bias.
import { SUBORDER, toDecimal, type Decimal } from "./field";
import { DECK_SIZE } from "./spec";

export type RandomFill = (bytes: Uint8Array) => void;

const cryptoFill: RandomFill = (bytes) => {
  globalThis.crypto.getRandomValues(bytes);
};

export function randomScalar(fill: RandomFill = cryptoFill): Decimal {
  const bytes = new Uint8Array(32);
  try {
    for (;;) {
      fill(bytes);
      bytes[0] &= 0x07; // 251 bits; SUBORDER < 2^251, acceptance about 76%.
      let n = 0n;
      for (const byte of bytes) n = (n << 8n) | BigInt(byte);
      if (n > 0n && n < SUBORDER) return toDecimal(n);
    }
  } finally {
    bytes.fill(0);
  }
}

export function randomUint32Below(bound: number, fill: RandomFill = cryptoFill): number {
  if (!Number.isInteger(bound) || bound <= 0 || bound > 2 ** 32) throw new RangeError("Invalid bound");
  const word = new Uint32Array(1);
  const view = new Uint8Array(word.buffer);
  const limit = 2 ** 32 - (2 ** 32 % bound);
  for (;;) {
    fill(view);
    if (word[0] < limit) return word[0] % bound;
  }
}

export function randomPermutation(size: number = DECK_SIZE, fill: RandomFill = cryptoFill): number[] {
  const indices = Array.from({ length: size }, (_, i) => i);
  for (let i = size - 1; i > 0; i--) {
    const j = randomUint32Below(i + 1, fill);
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  return indices;
}
