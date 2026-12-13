// Structural soundness checks on a Groth16 (BN254) verification key, applied
// by the prover core before a vkey is used to prove, verify or audit.
//
// Why: snarkjs `groth16 setup` without a phase-2 contribution yields
// delta = gamma = G2 generator. Then e(vk_x, gamma)·e(C, delta) collapses to
// e(vk_x + C, G2), and anyone holding only the public vkey can forge a proof
// for ANY public input (e.g. A = alpha, B = beta, C = -vk_x). The same holds
// whenever delta = ±gamma. These checks reject those keys. They cannot detect
// an unknown discrete-log relation between delta and gamma; that is what the
// (here DEV ONLY, single-party) phase-2 ceremony is trusted for.
//
// Also checked: canonical affine encodings, points on the BN254 curve (G1) or
// its sextic twist (G2), no identity points, |IC| = nPublic + 1, and (round 6)
// membership of beta, gamma and delta in the prime-order G2 subgroup, i.e.
// r·Q = O. G1 needs no subgroup test: BN254 G1 has cofactor 1, so every point
// on the curve is in the group. The twist has a large cofactor, and a pairing
// evaluated on a twist point outside G2 is not the bilinear map the Groth16
// soundness argument is about. This matches circuits/scripts/verification-key.mjs.
import { FR, PAIRING_BASE_FIELD as P } from "../crypto/field";

type Fp2 = readonly [bigint, bigint];

const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;

const mod = (a: bigint): bigint => {
  const r = a % P;
  return r < 0n ? r + P : r;
};

function inv(a: bigint): bigint {
  let [r0, r1] = [mod(a), P];
  let [s0, s1] = [1n, 0n];
  if (r0 === 0n) throw new RangeError("no inverse");
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  return mod(s0);
}

const f2mul = (a: Fp2, b: Fp2): Fp2 => [mod(a[0] * b[0] - a[1] * b[1]), mod(a[0] * b[1] + a[1] * b[0])];
const f2add = (a: Fp2, b: Fp2): Fp2 => [mod(a[0] + b[0]), mod(a[1] + b[1])];
const f2sub = (a: Fp2, b: Fp2): Fp2 => [mod(a[0] - b[0]), mod(a[1] - b[1])];
const f2sqr = (a: Fp2): Fp2 => f2mul(a, a);
const f2small = (a: Fp2, k: bigint): Fp2 => [mod(a[0] * k), mod(a[1] * k)];
const f2zero = (a: Fp2): boolean => a[0] === 0n && a[1] === 0n;
const f2inv = (a: Fp2): Fp2 => {
  const n = inv(a[0] * a[0] + a[1] * a[1]);
  return [mod(a[0] * n), mod(-a[1] * n)];
};

/** Twist coefficient b' = 3 / (9 + u) for BN254 G2. */
export const TWIST_B: Fp2 = f2mul([3n, 0n], f2inv([9n, 1n]));

/** BN254 G2 generator as encoded by snarkjs (x = [x0,x1], y = [y0,y1], affine). */
export const G2_GENERATOR = [
  [
    "10857046999023057135944570762232829481370756359578518086990519993285655852781",
    "11559732032986387107991004021392285783925812861821192530917403151452391805634"
  ],
  [
    "8495653923123431417604973247489272438418190587263600148770280649306958101930",
    "4082367875863433681332203403145435568316851327593401208105741076214120093531"
  ],
  ["1", "0"]
] as const;

function coordinate(value: unknown): bigint {
  if (typeof value !== "string" || !DECIMAL.test(value)) throw new RangeError("coordinate");
  const n = BigInt(value);
  if (n >= P) throw new RangeError("coordinate");
  return n;
}

export function parseG1(point: unknown): readonly [bigint, bigint] {
  if (!Array.isArray(point) || point.length !== 3 || point[2] !== "1") throw new RangeError("g1");
  const x = coordinate(point[0]);
  const y = coordinate(point[1]);
  if (mod(y * y) !== mod(x * x * x + 3n)) throw new RangeError("g1 not on curve");
  return [x, y];
}

export function parseG2(point: unknown): readonly [Fp2, Fp2] {
  if (!Array.isArray(point) || point.length !== 3) throw new RangeError("g2");
  const [px, py, pz] = point as unknown[];
  if (!Array.isArray(pz) || pz.length !== 2 || pz[0] !== "1" || pz[1] !== "0") throw new RangeError("g2");
  if (!Array.isArray(px) || px.length !== 2 || !Array.isArray(py) || py.length !== 2) throw new RangeError("g2");
  const x: Fp2 = [coordinate(px[0]), coordinate(px[1])];
  const y: Fp2 = [coordinate(py[0]), coordinate(py[1])];
  const lhs = f2mul(y, y);
  const rhs = f2add(f2mul(f2mul(x, x), x), TWIST_B);
  if (lhs[0] !== rhs[0] || lhs[1] !== rhs[1]) throw new RangeError("g2 not on twist");
  return [x, y];
}

const g2Equal = (a: readonly [Fp2, Fp2], b: readonly [Fp2, Fp2]) =>
  a[0][0] === b[0][0] && a[0][1] === b[0][1] && a[1][0] === b[1][0] && a[1][1] === b[1][1];
const g2Neg = (a: readonly [Fp2, Fp2]): readonly [Fp2, Fp2] => [a[0], [mod(-a[1][0]), mod(-a[1][1])]];

// --- Jacobian arithmetic on the twist y² = x³ + b' (a = 0) -----------------
// (X, Y, Z) represents (X/Z², Y/Z³); Z = 0 is the point at infinity.
type Jacobian = readonly [Fp2, Fp2, Fp2];
const INFINITY: Jacobian = [[1n, 0n], [1n, 0n], [0n, 0n]];

/** dbl-2009-l. Doubling infinity or a 2-torsion point (Y = 0) yields Z = 0. */
function g2Double(p: Jacobian): Jacobian {
  const [x, y, z] = p;
  if (f2zero(z)) return INFINITY;
  const a = f2sqr(x);
  const b = f2sqr(y);
  const c = f2sqr(b);
  const d = f2small(f2sub(f2sub(f2sqr(f2add(x, b)), a), c), 2n);
  const e = f2small(a, 3n);
  const f = f2sqr(e);
  const x3 = f2sub(f, f2small(d, 2n));
  const y3 = f2sub(f2mul(e, f2sub(d, x3)), f2small(c, 8n));
  const z3 = f2small(f2mul(y, z), 2n);
  return [x3, y3, z3];
}

/** madd-2007-bl: Jacobian p plus affine q, with the equal / opposite cases. */
function g2AddAffine(p: Jacobian, q: readonly [Fp2, Fp2]): Jacobian {
  const [x1, y1, z1] = p;
  if (f2zero(z1)) return [q[0], q[1], [1n, 0n]];
  const z1z1 = f2sqr(z1);
  const u2 = f2mul(q[0], z1z1);
  const s2 = f2mul(f2mul(q[1], z1), z1z1);
  const h = f2sub(u2, x1);
  const rr = f2small(f2sub(s2, y1), 2n);
  if (f2zero(h)) return f2zero(rr) ? g2Double(p) : INFINITY;
  const hh = f2sqr(h);
  const i = f2small(hh, 4n);
  const j = f2mul(h, i);
  const v = f2mul(x1, i);
  const x3 = f2sub(f2sub(f2sqr(rr), j), f2small(v, 2n));
  const y3 = f2sub(f2mul(rr, f2sub(v, x3)), f2small(f2mul(y1, j), 2n));
  const z3 = f2sub(f2sub(f2sqr(f2add(z1, h)), z1z1), hh);
  return [x3, y3, z3];
}

function g2MulJacobian(q: readonly [Fp2, Fp2], k: bigint): Jacobian {
  if (k < 0n) throw new RangeError("scalar");
  let acc = INFINITY;
  for (let bit = BigInt(k.toString(2).length - 1); bit >= 0n; bit--) {
    acc = g2Double(acc);
    if ((k >> bit) & 1n) acc = g2AddAffine(acc, q);
  }
  return acc;
}

/**
 * k·Q for an affine twist point Q (as returned by `parseG2`). Returns null for
 * the point at infinity. Exported for differential tests against ffjavascript.
 */
export function g2Multiply(q: readonly [Fp2, Fp2], k: bigint): readonly [Fp2, Fp2] | null {
  const [x, y, z] = g2MulJacobian(q, k);
  if (f2zero(z)) return null;
  const zi = f2inv(z);
  const zi2 = f2sqr(zi);
  return [f2mul(x, zi2), f2mul(y, f2mul(zi2, zi))];
}

/** True iff the (on-twist) affine point Q lies in the order-r subgroup G2. */
export function g2InSubgroup(q: readonly [Fp2, Fp2]): boolean {
  return f2zero(g2MulJacobian(q, FR)[2]);
}

export type SetupDefect =
  | "shape"
  | "encoding"
  | "g2-outside-subgroup"
  | "delta-is-generator"
  | "delta-equals-gamma"
  | "delta-equals-minus-gamma";

/** Returns undefined for an acceptable key, otherwise the first defect found. */
export function verificationKeyDefect(vkey: unknown, nPublic: number): SetupDefect | undefined {
  if (typeof vkey !== "object" || vkey === null) return "shape";
  const k = vkey as Record<string, unknown>;
  if (k.protocol !== "groth16" || k.curve !== "bn128" || k.nPublic !== nPublic) return "shape";
  if (!Array.isArray(k.IC) || k.IC.length !== nPublic + 1) return "shape";
  let beta: readonly [Fp2, Fp2];
  let gamma: readonly [Fp2, Fp2];
  let delta: readonly [Fp2, Fp2];
  try {
    parseG1(k.vk_alpha_1);
    beta = parseG2(k.vk_beta_2);
    gamma = parseG2(k.vk_gamma_2);
    delta = parseG2(k.vk_delta_2);
    for (const ic of k.IC) parseG1(ic);
  } catch {
    return "encoding";
  }
  for (const point of [beta, gamma, delta]) {
    if (!g2InSubgroup(point)) return "g2-outside-subgroup";
  }
  const generator = parseG2(G2_GENERATOR);
  if (g2Equal(delta, generator) || g2Equal(delta, g2Neg(generator))) return "delta-is-generator";
  if (g2Equal(delta, gamma)) return "delta-equals-gamma";
  if (g2Equal(delta, g2Neg(gamma))) return "delta-equals-minus-gamma";
  return undefined;
}
