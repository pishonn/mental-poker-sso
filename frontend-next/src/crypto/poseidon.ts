// circomlib Poseidon over BN254 Fr (the same parameters the circuits use).
// circomlibjs is the audited-by-use reference; we do not re-implement the
// round constants.
import { buildPoseidon } from "circomlibjs";
import { fieldElement, toDecimal, type Decimal } from "./field";

export type PoseidonHash = (inputs: readonly unknown[]) => Decimal;

let cached: Promise<PoseidonHash> | undefined;

export function loadPoseidon(): Promise<PoseidonHash> {
  cached ??= buildPoseidon()
    .then((poseidon) => {
      const hash: PoseidonHash = (inputs) =>
        toDecimal(BigInt(poseidon.F.toObject(poseidon(inputs.map((value) => fieldElement(value))))));
      return hash;
    })
    .catch((error: unknown) => {
      cached = undefined;
      throw error;
    });
  return cached;
}
