// Error kinds crossing the Worker boundary. Only the kind is posted; raw
// exception messages stay inside the Worker so that witness values, secrets or
// library internals never reach the UI, logs or analytics.
export const PROVER_ERROR_KINDS = [
  "configuration",
  "manifest",
  "artifact-unavailable",
  "artifact-integrity",
  "unsound-setup",
  "invalid-statement",
  "witness",
  "prove",
  "statement-mismatch",
  "local-verify",
  "out-of-memory",
  "cancelled",
  /** FS-11: the request's deadline passed; the Worker was terminated and is restarted on the next request. */
  "timeout",
  "internal"
] as const;

export type ProverErrorKind = (typeof PROVER_ERROR_KINDS)[number];

export function isProverErrorKind(value: unknown): value is ProverErrorKind {
  return typeof value === "string" && (PROVER_ERROR_KINDS as readonly string[]).includes(value);
}

export class ProverError extends Error {
  readonly kind: ProverErrorKind;

  constructor(kind: ProverErrorKind, options?: { cause?: unknown }) {
    super(kind, options);
    this.name = "ProverError";
    this.kind = kind;
  }
}

function looksLikeMemoryExhaustion(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error instanceof RangeError && /alloc|memory|array buffer|invalid array length/i.test(error.message);
}

export function classifyFailure(error: unknown, fallback: ProverErrorKind): ProverError {
  if (error instanceof ProverError) return error;
  if (looksLikeMemoryExhaustion(error)) return new ProverError("out-of-memory", { cause: error });
  return new ProverError(fallback, { cause: error });
}
