import { curves } from "snarkjs";

// snarkjs encodes BN254 points as decimal coordinates with an affine z marker.
const BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

function isCanonicalCoordinate(value) {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,76})$/.test(value) && BigInt(value) < BASE_FIELD;
}

function isCanonicalAffineG1(point) {
  return Array.isArray(point) && point.length === 3 && point[2] === "1" && point.every(isCanonicalCoordinate);
}

function isCanonicalAffineG2(point) {
  return Array.isArray(point) && point.length === 3 && point.every((pair) =>
    Array.isArray(pair) && pair.length === 2 && pair.every(isCanonicalCoordinate)
  ) && point[2][0] === "1" && point[2][1] === "0";
}

function sameG2UpToSign(group, a, b) {
  return group.eq(a, b) || group.eq(a, group.neg(b));
}

// Fresh builds also verify the zkey transcript before exporting either verifier.
export async function isDevelopmentVerificationKey(key, publicCount) {
  if (key?.protocol !== "groth16" || key.curve !== "bn128" || key.nPublic !== publicCount) return false;
  if (!Array.isArray(key.IC) || key.IC.length !== publicCount + 1) return false;
  const g1 = [key.vk_alpha_1, ...key.IC];
  const g2 = [key.vk_beta_2, key.vk_gamma_2, key.vk_delta_2];
  if (!g1.every(isCanonicalAffineG1) || !g2.every(isCanonicalAffineG2)) return false;

  const { G1, G2, r, terminate } = await curves.getCurveFromName("bn128", { singleThread: true });
  try {
    // BN254 G1 has cofactor 1. The twist has a nontrivial cofactor.
    for (const encoded of g1) {
      const point = G1.fromObject(encoded.map(BigInt));
      if (G1.isZero(point) || !G1.isValid(point)) return false;
    }
    const points = g2.map((encoded) => G2.fromObject(encoded.map((pair) => pair.map(BigInt))));
    for (const point of points) {
      if (G2.isZero(point) || !G2.isValid(point) || !G2.isZero(G2.timesScalar(point, r))) return false;
    }
    const [, gamma, delta] = points;
    return !sameG2UpToSign(G2, delta, G2.g) && !sameG2UpToSign(G2, delta, gamma);
  } finally {
    await terminate();
  }
}
