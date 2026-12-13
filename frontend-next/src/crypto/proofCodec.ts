// bytes proof = abi.encode(uint256[2] a, uint256[2][2] b, uint256[2] c), with
// each Fp2 pair of b reversed (snarkjs exportSolidityCallData order).
import { decodeAbiParameters, encodeAbiParameters, parseAbiParameters, type Hex } from "viem";
import { PAIRING_BASE_FIELD, canonicalUInt, toDecimal } from "./field";

export interface Groth16Proof {
  pi_a: string[];
  pi_b: string[][];
  pi_c: string[];
  protocol: string;
  curve: string;
}

const PROOF_TYPES = parseAbiParameters("uint256[2], uint256[2][2], uint256[2]");
const PROOF_HEX = /^0x[0-9a-fA-F]{512}$/;

function coordinate(value: unknown): bigint {
  return canonicalUInt(typeof value === "bigint" ? value : String(value), PAIRING_BASE_FIELD);
}

function pair(values: readonly unknown[]): readonly [bigint, bigint] {
  if (!Array.isArray(values) || values.length < 2) throw new TypeError("Expected a coordinate pair");
  return [coordinate(values[0]), coordinate(values[1])];
}

export function encodeSolidityProof(proof: Groth16Proof): Hex {
  if (proof.protocol !== "groth16" || proof.curve !== "bn128") throw new TypeError("Expected a BN254 Groth16 proof");
  const a = pair(proof.pi_a);
  const b0 = pair(proof.pi_b[0]);
  const b1 = pair(proof.pi_b[1]);
  const c = pair(proof.pi_c);
  return encodeAbiParameters(PROOF_TYPES, [
    a,
    [
      [b0[1], b0[0]],
      [b1[1], b1[0]]
    ],
    c
  ]);
}

export function decodeSolidityProof(data: string): Groth16Proof {
  if (!PROOF_HEX.test(data)) throw new TypeError("Expected a 256-byte Groth16 proof");
  const [a, b, c] = decodeAbiParameters(PROOF_TYPES, data as Hex);
  const all = [a[0], a[1], b[0][0], b[0][1], b[1][0], b[1][1], c[0], c[1]];
  if (all.some((n) => n >= PAIRING_BASE_FIELD)) throw new RangeError("Proof coordinate out of range");
  return {
    pi_a: [toDecimal(a[0]), toDecimal(a[1]), "1"],
    pi_b: [
      [toDecimal(b[0][1]), toDecimal(b[0][0])],
      [toDecimal(b[1][1]), toDecimal(b[1][0])],
      ["1", "0"]
    ],
    pi_c: [toDecimal(c[0]), toDecimal(c[1]), "1"],
    protocol: "groth16",
    curve: "bn128"
  };
}
