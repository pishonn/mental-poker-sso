// Transport-independent Worker message handler. worker.ts binds it to the
// real DedicatedWorkerGlobalScope; tests bind it to a structured-clone
// loopback. Requests run strictly one at a time to bound memory use.
import { contextField } from "../crypto/context";
import type { ProtocolMath, WitnessInput } from "../crypto/protocol";
import { randomPermutation, randomScalar } from "../crypto/random";
import { DECK_SIZE } from "../crypto/spec";
import { ProverError, classifyFailure } from "./errors";
import type { ProverCore } from "./core";
import { parseRequest, type ProofResult, type ProveStatement, type Stage, type WorkerResponse } from "./messages";

export interface HandlerDeps {
  createCore(artifactBase: string): ProverCore;
  loadMath(): Promise<ProtocolMath>;
  post(message: WorkerResponse): void;
  /** Injection point for tests of the protocol; defaults to the CSPRNG. */
  random?: { scalar(): string; permutation(): number[] };
}

/**
 * Synthetic context for the self-test. table = 0x0 is never a deployed table,
 * so the resulting proof cannot be replayed into a real game.
 */
export const SELF_TEST_CONTEXT = {
  chainId: 31337n,
  table: "0x0000000000000000000000000000000000000000",
  matchId: "0x" + "00".repeat(32),
  handId: 0,
  phase: 0,
  seq: 0,
  actor: "0x0000000000000000000000000000000000000000"
} as const;

export function createProverHandler(deps: HandlerDeps): (message: unknown) => Promise<void> {
  const random = deps.random ?? { scalar: () => randomScalar(), permutation: () => randomPermutation() };
  let core: ProverCore | undefined;
  let math: Promise<ProtocolMath> | undefined;
  let queue: Promise<void> = Promise.resolve();

  const loadMath = () => {
    math ??= deps.loadMath().catch((error: unknown) => {
      math = undefined;
      throw classifyFailure(error, "internal");
    });
    return math;
  };
  const requireCore = () => {
    if (!core) throw new ProverError("configuration");
    return core;
  };

  async function build(statement: ProveStatement): Promise<{ input: WitnessInput; scrub(): void }> {
    const m = await loadMath();
    try {
      switch (statement.circuit) {
        case "keyOwnership":
          return { input: m.keyInput(statement.ctx, statement.secret), scrub() {} };
        case "decryptShare":
          return { input: m.shareInput(statement.ctx, statement.deck, statement.index, statement.secret), scrub() {} };
        case "shuffle": {
          // Permutation and nonces are created here and dropped after proving.
          const indices = statement.secret === undefined ? random.permutation() : m.shuffleOrder(statement.ctx, statement.secret);
          const nonces = Array.from({ length: DECK_SIZE }, () => random.scalar());
          const input = m.shuffleInput(statement.ctx, statement.oldDeck, statement.jointPk, indices, nonces, statement.secret);
          return {
            input,
            scrub() {
              indices.fill(0);
              nonces.fill("0");
              input.permutation.length = 0;
              input.randomizers.length = 0;
              delete input.shuffleSecret;
            }
          };
        }
      }
    } catch (error) {
      throw classifyFailure(error, "invalid-statement");
    }
  }

  async function handle(message: unknown): Promise<void> {
    const request = parseRequest(message);
    if (request === undefined) return;
    if (request === "invalid") {
      const id = (message as { id: number }).id;
      deps.post({ id, type: "error", error: { kind: "invalid-statement" } });
      return;
    }
    const { id } = request;
    const stage = (s: Stage) => deps.post({ id, type: "stage", stage: s });
    try {
      switch (request.type) {
        case "configure":
          try {
            core = deps.createCore(request.artifactBase);
          } catch (error) {
            throw classifyFailure(error, "configuration");
          }
          deps.post({ id, type: "result", result: { configured: true } });
          return;
        case "manifest":
          deps.post({ id, type: "result", result: await requireCore().summary() });
          return;
        case "audit": {
          const result = await requireCore().audit(request.circuit, request.expectedSignals, request.loggedSignals, request.calldata);
          deps.post({ id, type: "result", result });
          return;
        }
        case "selfTest": {
          const m = await loadMath();
          const input = m.keyInput(contextField(SELF_TEST_CONTEXT), random.scalar());
          const result = await requireCore().prove("keyOwnership", input, stage);
          deps.post({ id, type: "result", result });
          return;
        }
        case "prove": {
          const prover = requireCore();
          const { input, scrub } = await build(request.statement);
          try {
            const proof: ProofResult = await prover.prove(request.statement.circuit, input, stage);
            if (request.statement.circuit === "shuffle") proof.newDeck = (input as { newDeck: ProofResult["newDeck"] }).newDeck;
            deps.post({ id, type: "result", result: proof });
          } finally {
            scrub();
          }
          return;
        }
      }
    } catch (error) {
      deps.post({ id, type: "error", error: { kind: classifyFailure(error, "internal").kind } });
    }
  }

  return (message) => {
    queue = queue.then(() => handle(message));
    return queue;
  };
}
