import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { readDevelopmentManifest, sha256 } from "../../circuits/lib/dev-evm-release.mjs";
import { CIRCUITS, createMentalPokerCrypto, encodeSolidityProof } from "../../circuits/lib/protocol.mjs";

const requireCircuits = createRequire(new URL("../../circuits/package.json", import.meta.url));
const buildDir = new URL("../../circuits/build/", import.meta.url);
const path = (artifact) => fileURLToPath(new URL(artifact.path, buildDir));
const proofTimeoutMs = 120_000;

async function makeProof(name, witness, wasm, zkey) {
  const { groth16 } = requireCircuits("snarkjs");
  const started = performance.now();
  const { proof, publicSignals } = await groth16.fullProve(witness, wasm, zkey, undefined, undefined,
    { singleThread: true });
  assert.deepEqual(publicSignals, CIRCUITS[name].publicSignals.map((field) => witness[field]));
  return { proof: encodeSolidityProof(proof), elapsedMs: Math.round(performance.now() - started) };
}

if (!isMainThread) {
  let math;
  let loaded;
  async function readVerified(artifact) {
    const bytes = await readFile(path(artifact));
    assert.equal(sha256(bytes), artifact.sha256);
    return bytes;
  }

  parentPort.on("message", async ({ name, witness, ctx, deck, indices, secret }) => {
    try {
      if (loaded?.name !== name) {
        const { wasm, zkey } = workerData[name].artifacts;
        const [wasmBytes, zkeyBytes] = await Promise.all([readVerified(wasm), readVerified(zkey)]);
        loaded = { name, wasm: wasmBytes, zkey: zkeyBytes };
      }
      const prove = (input) => makeProof(name, input, loaded.wasm, loaded.zkey);
      if (name !== "decryptShare") {
        parentPort.postMessage(await prove(witness));
        return;
      }
      math ??= await createMentalPokerCrypto();
      const started = performance.now();
      const batch = [];
      const proofTimingsMs = [];
      for (const index of indices) {
        const input = math.shareInput(ctx, deck, index, secret);
        const { proof, elapsedMs } = await prove(input);
        batch.push({ index, ciphertext: deck[index], share: [input.shareX, input.shareY], proof });
        proofTimingsMs.push(elapsedMs);
      }
      parentPort.postMessage({ batch, proofTimingsMs, elapsedMs: Math.round(performance.now() - started) });
    } catch {
      // Do not transfer an error that could include a witness.
      parentPort.postMessage(null);
    }
  });
}

class CapacityProverWorker {
  #worker;
  #job;
  #stopped = false;
  #closing;

  constructor(artifacts) {
    this.#worker = new Worker(new URL(import.meta.url), { workerData: artifacts, stdout: true, stderr: true });
    this.#worker.stdout.resume();
    this.#worker.stderr.resume();
    this.#worker.on("message", (result) => {
      if (result === null) this.#job?.finish(new Error("Capacity proof failed"));
      else this.#job?.finish(null, result);
    });
    const stopped = () => {
      this.#stopped = true;
      this.#job?.finish(new Error("Capacity proof worker stopped"));
    };
    this.#worker.on("error", stopped);
    this.#worker.once("exit", stopped);
  }

  prove(input, signal) {
    signal.throwIfAborted();
    assert.ok(!this.#stopped && !this.#closing && !this.#job);
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        this.#job = undefined;
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => {
        finish(signal.reason);
        void this.close().catch(() => {});
      };
      this.#job = { finish };
      signal.addEventListener("abort", abort, { once: true });
      try {
        this.#worker.postMessage(input);
      } catch {
        finish(new Error("Capacity proof worker could not accept a job"));
      }
    });
  }

  close() {
    this.#closing ??= this.#worker.terminate();
    return this.#closing;
  }
}

export async function createCapacityProver(manifestSha256, signal) {
  const manifestBytes = await readFile(new URL("manifest.json", buildDir), { signal });
  assert.equal(sha256(manifestBytes), manifestSha256);
  const manifest = readDevelopmentManifest(manifestBytes);
  const samples = {};
  for (const [name, { artifacts: { wasm, zkey } }] of Object.entries(manifest.circuits)) {
    const [wasmStat, zkeyStat] = await Promise.all([stat(path(wasm)), stat(path(zkey))]);
    samples[name] = { count: 0, firstElapsedMs: 0, elapsedMs: 0, maxElapsedMs: 0, maxProcessRssKiB: 0,
      wasmBytes: wasmStat.size, zkeyBytes: zkeyStat.size };
  }

  function record(name, timings) {
    const stats = samples[name];
    if (stats.count === 0) stats.firstElapsedMs = timings[0];
    for (const elapsedMs of timings) {
      stats.count++;
      stats.elapsedMs += elapsedMs;
      stats.maxElapsedMs = Math.max(stats.maxElapsedMs, elapsedMs);
    }
    stats.maxProcessRssKiB = Math.max(stats.maxProcessRssKiB, process.resourceUsage().maxRSS);
  }

  async function withWorkers(count, run) {
    const workers = [];
    signal.throwIfAborted();
    try {
      for (let i = 0; i < count; i++) workers.push(new CapacityProverWorker(manifest.circuits));
      return await run(workers.map((worker) => async (name, input) => {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(proofTimeoutMs)]);
        const result = await worker.prove({ name, ...input }, deadline);
        record(name, result.proofTimingsMs ?? [result.elapsedMs]);
        return result;
      }));
    } finally {
      await Promise.all(workers.map((worker) => worker.close()));
    }
  }

  return {
    samples,
    // Free the shuffle worker and its large artifact buffers before opening one share worker per active batch.
    withKeyAndShuffleProver: (run) => withWorkers(1, ([prove]) => run(async (name, witness) =>
      (await prove(name, { witness })).proof)),
    withShareProvers: (run) => withWorkers(Math.min(4, availableParallelism()), (provers) =>
      run(provers.map((prove) => (input) => prove("decryptShare", input))))
  };
}
