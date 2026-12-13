// Main-thread client for the prover Worker. snarkjs cannot be interrupted,
// so cancellation terminates the Worker (rejecting every pending request) and
// a fresh Worker is created lazily for the next request.
import type { CircuitName } from "../crypto/spec";
import { ProverError } from "./errors";
import {
  isWorkerResponse,
  type AuditResult,
  type ManifestSummary,
  type ProofResult,
  type ProveStatement,
  type SelfTestResult,
  type Stage,
  type WorkerRequestBody
} from "./messages";

export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface RequestOptions {
  onStage?: (stage: Stage) => void;
  signal?: AbortSignal;
  /** Overrides the default deadline of this request kind (ms). */
  timeoutMs?: number;
}

/** Deadline keys: request type, or "prove:<circuit>". */
export type DeadlineKey = "manifest" | "audit" | "selfTest" | "prove:keyOwnership" | "prove:shuffle" | "prove:decryptShare";

/**
 * FS-11: default per-request deadlines. Generous for a desktop browser that
 * still has to download the circuit artifacts (the shuffle zkey is ~158 MB);
 * a request without any answer by then is treated as a hung Worker.
 */
export const DEFAULT_DEADLINES: Record<DeadlineKey, number> = {
  manifest: 120_000,
  audit: 180_000,
  selfTest: 600_000,
  "prove:keyOwnership": 300_000,
  "prove:decryptShare": 300_000,
  "prove:shuffle": 900_000
};

export interface ProverClientOptions {
  createWorker: () => WorkerLike;
  /** Absolute URL of the directory holding manifest.json, ending with "/". */
  artifactBase: string;
  deadlines?: Partial<Record<DeadlineKey, number>>;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: ProverError): void;
  onStage?: (stage: Stage) => void;
}

const CONFIGURE_ID = 0;

function deadlineKey(body: WorkerRequestBody): DeadlineKey | undefined {
  switch (body.type) {
    case "manifest":
    case "audit":
    case "selfTest":
      return body.type;
    case "prove":
      return `prove:${body.statement.circuit}`;
    default:
      return undefined;
  }
}

export class ProverClient {
  readonly #options: ProverClientOptions;
  readonly #deadlines: Record<DeadlineKey, number>;
  #worker: WorkerLike | undefined;
  #shareWorker: ProverClient | undefined;
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;
  #restarts = 0;

  constructor(options: ProverClientOptions) {
    this.#options = options;
    this.#deadlines = { ...DEFAULT_DEADLINES, ...options.deadlines };
  }

  /** Workers terminated because a request missed its deadline (FS-11 diagnostics). */
  get timeoutRestarts(): number {
    return this.#restarts;
  }

  fork(): ProverClient {
    return new ProverClient(this.#options);
  }

  manifest(options?: RequestOptions): Promise<ManifestSummary> {
    return this.#request({ type: "manifest" }, options);
  }

  prove(statement: ProveStatement, options?: RequestOptions): Promise<ProofResult> {
    return this.#request({ type: "prove", statement }, options);
  }

  async proveShares(statements: readonly Extract<ProveStatement, { circuit: "decryptShare" }>[],
    options?: RequestOptions): Promise<ProofResult[]> {
    if (statements.length < 2) return Promise.all(statements.map((statement) => this.prove(statement, options)));
    const secondary = this.#shareWorker ??= new ProverClient(this.#options);
    const abort = new AbortController();
    const signal = options?.signal ? AbortSignal.any([abort.signal, options.signal]) : abort.signal;
    const proofs: ProofResult[] = [];
    const run = async (client: ProverClient, start: number) => {
      for (let index = start; index < statements.length; index += 2) {
        proofs[index] = await client.prove(statements[index], { signal, onStage: start === 0 ? options?.onStage : undefined });
      }
    };
    try {
      await Promise.all([run(this, 0), run(secondary, 1)]);
      return proofs;
    } finally {
      abort.abort();
      // The second Worker can be released between rounds. The main Worker retains the shuffle artifacts.
      secondary.cancel();
    }
  }

  audit(
    circuit: CircuitName,
    expectedSignals: string[],
    loggedSignals: string[],
    calldata: string,
    options?: RequestOptions
  ): Promise<AuditResult> {
    return this.#request({ type: "audit", circuit, expectedSignals, loggedSignals, calldata }, options);
  }

  selfTest(options?: RequestOptions): Promise<SelfTestResult> {
    return this.#request({ type: "selfTest" }, options);
  }

  /** Terminates the Worker; every pending request rejects with "cancelled". */
  cancel(): void {
    this.#shareWorker?.cancel();
    this.#reset(new ProverError("cancelled"));
  }

  get busy(): boolean {
    return this.#pending.size > 0;
  }

  /**
   * Every request has a deadline (FS-11). snarkjs cannot be interrupted, so a
   * request that misses it terminates the Worker: every pending request of
   * that Worker rejects with "timeout" (they were queued behind the hung one),
   * and the next request starts a fresh Worker (lazy restart). An aborted
   * signal (screen left, user cancel) behaves like cancel().
   */
  #request<T>(body: WorkerRequestBody, options: RequestOptions = {}): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(new ProverError("cancelled"));
    const worker = this.#ensureWorker();
    const id = this.#nextId++;
    const key = deadlineKey(body);
    const ms = options.timeoutMs ?? (key ? this.#deadlines[key] : undefined);
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => this.cancel();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const detach = () => {
        options.signal?.removeEventListener("abort", onAbort);
        clearTimeout(timer);
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        resolve: (value) => {
          detach();
          resolve(value as T);
        },
        reject: (error) => {
          detach();
          reject(error);
        },
        onStage: options.onStage
      });
      if (ms !== undefined && ms > 0) {
        timer = setTimeout(() => {
          if (this.#worker !== worker || !this.#pending.has(id)) return;
          this.#restarts++;
          this.#reset(new ProverError("timeout"));
        }, ms);
      }
      worker.postMessage({ ...body, id });
    });
  }

  #ensureWorker(): WorkerLike {
    if (this.#worker) return this.#worker;
    const worker = this.#options.createWorker();
    worker.onmessage = (event) => {
      if (this.#worker === worker) this.#onMessage(event.data);
    };
    worker.onerror = (event) => {
      (event as { preventDefault?: () => void } | null)?.preventDefault?.();
      if (this.#worker === worker) this.#reset(new ProverError("internal"));
    };
    this.#worker = worker;
    worker.postMessage({ id: CONFIGURE_ID, type: "configure", artifactBase: this.#options.artifactBase });
    return worker;
  }

  #reset(error: ProverError): void {
    const worker = this.#worker;
    this.#worker = undefined;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const p of pending) p.reject(error);
  }

  #onMessage(data: unknown): void {
    if (!isWorkerResponse(data)) return;
    if (data.id === CONFIGURE_ID) {
      if (data.type === "error") this.#reset(new ProverError(data.error.kind));
      return;
    }
    const pending = this.#pending.get(data.id);
    if (!pending) return;
    if (data.type === "stage") {
      pending.onStage?.(data.stage);
      return;
    }
    this.#pending.delete(data.id);
    if (data.type === "result") pending.resolve(data.result);
    else pending.reject(new ProverError(data.error.kind));
  }
}
