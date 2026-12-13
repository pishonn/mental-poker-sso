// Shared proof contract v1 (docs/backend/ARCHITECTURE.md, "증명과 덱 인코딩").
// test/crypto.test.ts asserts equality with circuits/lib/spec.mjs and the
// prover rejects a manifest whose circuit table differs from this one.
export const PROTOCOL_VERSION = 1;
export const DECK_SIZE = 52;
export const TREE_SIZE = 64;
export const TREE_DEPTH = 6;

export const CIRCUITS = {
  keyOwnership: { id: 1, publicSignals: ["ctx", "pkX", "pkY", "ctxTag"] },
  shuffle: { id: 2, publicSignals: ["ctx", "prevRoot", "nextRoot", "jointPkX", "jointPkY", "ctxTag"] },
  decryptShare: {
    id: 3,
    publicSignals: ["ctx", "deckRoot", "index", "pkX", "pkY", "Rx", "Ry", "Sx", "Sy", "shareX", "shareY", "ctxTag"]
  }
} as const;

export type CircuitName = keyof typeof CIRCUITS;
export const CIRCUIT_NAMES: readonly CircuitName[] = ["keyOwnership", "shuffle", "decryptShare"];

export function isCircuitName(value: unknown): value is CircuitName {
  return typeof value === "string" && (CIRCUIT_NAMES as readonly string[]).includes(value);
}
