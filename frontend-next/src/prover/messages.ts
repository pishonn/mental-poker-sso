// Main thread <-> prover Worker protocol v1. Messages are structured-clone
// plain data. Secrets travel only main -> Worker inside a prove statement and
// are never echoed back; shuffle permutations and nonces are computed inside the
// Worker and never leave it.
import type { Groth16Proof } from "../crypto/proofCodec";
import type { Ciphertext, PointDec } from "../crypto/protocol";
import { isCircuitName, type CircuitName } from "../crypto/spec";
import { isProverErrorKind, type ProverErrorKind } from "./errors";

export const STAGES = ["artifacts", "witness", "prove", "verify"] as const;
export type Stage = (typeof STAGES)[number];

export type ProveStatement =
  | { circuit: "keyOwnership"; ctx: string; secret: string }
  | { circuit: "shuffle"; ctx: string; oldDeck: Ciphertext[]; jointPk: PointDec; secret?: string }
  | { circuit: "decryptShare"; ctx: string; deck: Ciphertext[]; index: number; secret: string };

export type WorkerRequestBody =
  | { type: "configure"; artifactBase: string }
  | { type: "manifest" }
  | { type: "prove"; statement: ProveStatement }
  | { type: "audit"; circuit: CircuitName; expectedSignals: string[]; loggedSignals: string[]; calldata: string }
  | { type: "selfTest" };

export type WorkerRequest = WorkerRequestBody & { id: number };

export interface ProofResult {
  circuit: CircuitName;
  circuitId: number;
  publicSignals: string[];
  proof: Groth16Proof;
  calldata: `0x${string}`;
  timings: Partial<Record<Stage, number>>;
  /** Only for shuffle: the re-encrypted deck to submit as calldata. */
  newDeck?: Ciphertext[];
}

export interface AuditResult {
  ok: boolean;
  reason?: "statement-mismatch" | "invalid-proof" | "malformed-proof";
}

export interface ManifestSummary {
  setup: string;
  manifestSha256: string;
  sourceSha256: string;
  circuits: { name: CircuitName; id: number; publicSignals: string[] }[];
}

export type SelfTestResult = ProofResult & { circuit: "keyOwnership" };

export type WorkerResponse =
  | { id: number; type: "stage"; stage: Stage }
  | { id: number; type: "result"; result: unknown }
  | { id: number; type: "error"; error: { kind: ProverErrorKind } };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

export function isWorkerResponse(value: unknown): value is WorkerResponse {
  if (!isRecord(value) || !Number.isSafeInteger(value.id)) return false;
  if (value.type === "stage") return (STAGES as readonly unknown[]).includes(value.stage);
  if (value.type === "result") return "result" in value;
  if (value.type === "error") return isRecord(value.error) && isProverErrorKind(value.error.kind);
  return false;
}

function parseStatement(value: unknown): ProveStatement | undefined {
  if (!isRecord(value) || typeof value.ctx !== "string") return undefined;
  switch (value.circuit) {
    case "keyOwnership":
      return typeof value.secret === "string"
        ? { circuit: "keyOwnership", ctx: value.ctx, secret: value.secret }
        : undefined;
    case "shuffle":
      return Array.isArray(value.oldDeck) && Array.isArray(value.jointPk) && (value.secret === undefined || typeof value.secret === "string")
        ? {
            circuit: "shuffle",
            ctx: value.ctx,
            oldDeck: value.oldDeck as Ciphertext[],
            jointPk: value.jointPk as unknown as PointDec,
            ...(value.secret === undefined ? {} : { secret: value.secret })
          }
        : undefined;
    case "decryptShare":
      return Array.isArray(value.deck) && Number.isSafeInteger(value.index) && typeof value.secret === "string"
        ? {
            circuit: "decryptShare",
            ctx: value.ctx,
            deck: value.deck as Ciphertext[],
            index: value.index as number,
            secret: value.secret
          }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * undefined: not addressed to us (no numeric id), ignore silently.
 * "invalid": has an id but a malformed body; answer with invalid-statement.
 */
export function parseRequest(value: unknown): WorkerRequest | "invalid" | undefined {
  if (!isRecord(value) || !Number.isSafeInteger(value.id)) return undefined;
  const id = value.id as number;
  switch (value.type) {
    case "configure":
      return typeof value.artifactBase === "string" ? { id, type: "configure", artifactBase: value.artifactBase } : "invalid";
    case "manifest":
      return { id, type: "manifest" };
    case "selfTest":
      return { id, type: "selfTest" };
    case "prove": {
      const statement = parseStatement(value.statement);
      return statement ? { id, type: "prove", statement } : "invalid";
    }
    case "audit":
      return isCircuitName(value.circuit) &&
        isStringArray(value.expectedSignals) &&
        isStringArray(value.loggedSignals) &&
        typeof value.calldata === "string"
        ? {
            id,
            type: "audit",
            circuit: value.circuit,
            expectedSignals: value.expectedSignals,
            loggedSignals: value.loggedSignals,
            calldata: value.calldata
          }
        : "invalid";
    default:
      return "invalid";
  }
}
