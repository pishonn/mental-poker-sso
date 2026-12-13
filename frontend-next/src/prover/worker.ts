// Dedicated module Worker entry. The local demo can pipe a shuffle witness
// to the prover on the same machine. Neither path logs or stores it.
import pinJson from "../generated/circuit-pin.json";
import { createProtocolMath } from "../crypto/protocol";
import { ProverCore, parsePin, snarkjsBackend, type ArtifactSource, type SnarkBackend, type SnarkOutput } from "./core";
import { ProverError } from "./errors";
import { createProverHandler } from "./handler";

interface WorkerScope {
  location: { href: string; origin: string };
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

const scope = self as unknown as WorkerScope;

function fetchSource(artifactBase: string): ArtifactSource {
  const base = new URL(artifactBase);
  // Artifacts must come from the same origin as the app bundle (an IPFS
  // gateway path or the local dev server); CSP connect-src enforces the same.
  if (base.origin !== scope.location.origin || !base.pathname.endsWith("/")) throw new ProverError("configuration");
  return {
    async fetchBytes(path) {
      const response = await fetch(new URL(path, base), { credentials: "omit", cache: "no-cache", redirect: "error" });
      if (!response.ok) throw new ProverError("artifact-unavailable");
      return new Uint8Array(await response.arrayBuffer());
    }
  };
}

const pin = parsePin(pinJson);
const location = new URL(scope.location.href);
const localProver = import.meta.env.VITE_MP_LOCAL_RAPIDSNARK === "1" &&
  ((location.hostname === "play.mental-poker.test" && location.protocol === "https:" && location.port === "9543") ||
    (pin.setup === "DEV ONLY" && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)));
const proofBackend: SnarkBackend = localProver ? {
  ...snarkjsBackend,
  async proveLocalShuffle(witness) {
    if (!witness.data) return undefined;
    const response = await fetch(new URL("/v1/local/shuffle-proof", location), {
      method: "POST", credentials: "omit", redirect: "error",
      headers: { "Content-Type": "application/octet-stream", "X-MP-Shuffle-Pin": pin.manifestSha256 },
      body: witness.data, signal: AbortSignal.timeout(47_000)
    }).catch(() => undefined);
    if (!response?.ok) return undefined;
    const result: SnarkOutput = await response.json();
    // RapidSNARK's BN254 output omits the curve field used by the Solidity codec.
    // The core still compares the inputs and verifies the proof against the pinned key.
    if (result.proof?.protocol === "groth16" && result.proof.curve === undefined) {
      return { ...result, proof: { ...result.proof, curve: "bn128" } };
    }
    return result;
  }
} : snarkjsBackend;

const handle = createProverHandler({
  createCore: (artifactBase) => new ProverCore(fetchSource(artifactBase), pin, proofBackend),
  loadMath: createProtocolMath,
  post: (message) => scope.postMessage(message)
});

scope.onmessage = (event) => {
  void handle(event.data);
};
