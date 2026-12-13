// BN254 scalar field, Baby Jubjub prime subgroup order and the BN254 base
// field used by Groth16 proof coordinates. Values mirror circuits/lib/spec.mjs
// and are cross-checked by test/crypto.test.ts.
export const FR = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const SUBORDER = 2736030358979909402780800718157159386076813972158567259200215660948447373041n;
export const PAIRING_BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

/** Canonical base-10 string without sign or leading zeros. */
export type Decimal = string;

const CANONICAL = /^(0|[1-9][0-9]*)$/;

export function canonicalUInt(value: unknown, upper: bigint): bigint {
  let n: bigint;
  if (typeof value === "bigint") {
    n = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("Expected a canonical unsigned integer");
    n = BigInt(value);
  } else if (typeof value === "string") {
    if (!CANONICAL.test(value)) throw new TypeError("Expected a canonical unsigned integer");
    n = BigInt(value);
  } else {
    throw new TypeError("Expected a canonical unsigned integer");
  }
  if (n < 0n || n >= upper) throw new RangeError("Unsigned integer out of range");
  return n;
}

export function fieldElement(value: unknown): bigint {
  return canonicalUInt(value, FR);
}

/** Secret scalars and randomizers: 0 < x < subgroup order. */
export function secretScalar(value: unknown): bigint {
  const n = canonicalUInt(value, SUBORDER);
  if (n === 0n) throw new RangeError("Secret scalar must be nonzero");
  return n;
}

export function toDecimal(n: bigint): Decimal {
  return n.toString(10);
}
