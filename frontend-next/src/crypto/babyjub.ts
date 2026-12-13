// Independent BigInt implementation of circomlib Baby Jubjub
// (twisted Edwards a*x^2 + y^2 = 1 + d*x^2*y^2 over BN254 Fr).
// It is deliberately separate from circomlibjs so that the differential test
// against circuits/lib/protocol.mjs compares two implementations.
import { FR, SUBORDER, fieldElement, toDecimal, type Decimal } from "./field";

export const A = 168700n;
export const D = 168696n;

export type Point = readonly [bigint, bigint];
export type PointDec = readonly [Decimal, Decimal];

export const IDENTITY: Point = [0n, 1n];
export const BASE8: Point = [
  5299619240641551281634865583518297030282874472190772894086521144482721001553n,
  16950150798460657717958625567821834550301663161624707787222815936182638968203n
];
// SUBORDER = 1 (mod 8), so this is 8^-1 in the prime-order subgroup.
export const INVERSE_COFACTOR = (7n * SUBORDER + 1n) / 8n;

type Projective = readonly [bigint, bigint, bigint];

function mod(a: bigint): bigint {
  const r = a % FR;
  return r < 0n ? r + FR : r;
}

export function invert(a: bigint): bigint {
  let r0 = FR;
  let r1 = mod(a);
  if (r1 === 0n) throw new RangeError("Inverse of zero");
  let t0 = 0n;
  let t1 = 1n;
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [t0, t1] = [t1, t0 - q * t1];
  }
  return mod(t0);
}

export function isOnCurve([x, y]: Point): boolean {
  if (x < 0n || x >= FR || y < 0n || y >= FR) return false;
  const x2 = (x * x) % FR;
  const y2 = (y * y) % FR;
  return mod(A * x2 + y2) === mod(1n + ((D * x2) % FR) * y2);
}

// Unified projective addition (EFD add-2008-bbjlp); complete on Baby Jubjub.
function add(p: Projective, q: Projective): Projective {
  const [x1, y1, z1] = p;
  const [x2, y2, z2] = q;
  const a = (z1 * z2) % FR;
  const b = (a * a) % FR;
  const c = (x1 * x2) % FR;
  const d = (y1 * y2) % FR;
  const e = (((D * c) % FR) * d) % FR;
  const f = mod(b - e);
  const g = (b + e) % FR;
  const x3 = (((a * f) % FR) * mod((x1 + y1) * (x2 + y2) - c - d)) % FR;
  const y3 = (((a * g) % FR) * mod(d - A * c)) % FR;
  return [x3, y3, (f * g) % FR];
}

function affine([x, y, z]: Projective): Point {
  const zi = invert(z);
  return [(x * zi) % FR, (y * zi) % FR];
}

export function addPoints(p: Point, q: Point): Point {
  return affine(add([p[0], p[1], 1n], [q[0], q[1], 1n]));
}

export function negate([x, y]: Point): Point {
  return [mod(-x), y];
}

export function mulPoint(p: Point, scalar: bigint): Point {
  if (scalar < 0n) throw new RangeError("Negative scalar");
  let acc: Projective = [0n, 1n, 1n];
  let base: Projective = [p[0], p[1], 1n];
  for (let e = scalar; e > 0n; e >>= 1n) {
    if (e & 1n) acc = add(acc, base);
    base = add(base, base);
  }
  return affine(acc);
}

export function isIdentity([x, y]: Point): boolean {
  return x === 0n && y === 1n;
}

export function inSubgroup(p: Point): boolean {
  return isOnCurve(p) && isIdentity(mulPoint(p, SUBORDER));
}

export function decodePoint(value: readonly unknown[]): Point {
  if (!Array.isArray(value) || value.length !== 2) throw new RangeError("Expected an affine point");
  return [fieldElement(value[0]), fieldElement(value[1])];
}

export function encodePoint([x, y]: Point): PointDec {
  return [toDecimal(x), toDecimal(y)];
}

export function pointKey([x, y]: Point): string {
  return x.toString(10) + "," + y.toString(10);
}
