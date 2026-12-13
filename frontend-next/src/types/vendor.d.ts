declare module "circomlibjs" {
  interface PoseidonFn {
    (inputs: readonly bigint[]): unknown;
    F: { toObject(value: unknown): bigint };
  }
  export function buildPoseidon(): Promise<PoseidonFn>;
}

declare module "snarkjs" {
  type MemFile = { type: "mem"; data?: Uint8Array };
  /** ffjavascript point group, used only by tests as an independent oracle. */
  interface CurveGroup {
    readonly g: Uint8Array;
    fromObject(point: readonly (readonly bigint[])[]): Uint8Array;
    isValid(point: Uint8Array): boolean;
    isZero(point: Uint8Array): boolean;
    eq(a: Uint8Array, b: Uint8Array): boolean;
    timesScalar(point: Uint8Array, scalar: bigint): Uint8Array;
  }
  export const curves: {
    getCurveFromName(
      name: "bn128",
      options?: { singleThread?: boolean }
    ): Promise<{ G2: CurveGroup; r: bigint; terminate(): Promise<void> }>;
  };
  export const wtns: {
    calculate(input: object, wasm: MemFile, out: MemFile): Promise<void>;
  };
  export const groth16: {
    prove(
      zkey: MemFile,
      witness: MemFile
    ): Promise<{
      proof: { pi_a: string[]; pi_b: string[][]; pi_c: string[]; protocol: string; curve: string };
      publicSignals: string[];
    }>;
    verify(
      vkey: unknown,
      publicSignals: string[],
      proof: { pi_a: string[]; pi_b: string[][]; pi_c: string[]; protocol: string; curve: string }
    ): Promise<boolean>;
  };
}
