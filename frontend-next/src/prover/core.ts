// Prover core shared by the Web Worker and Node tests. It refuses to prove
// unless manifest.json matches the SHA-256 pinned into the bundle and every
// wasm/zkey/vkey matches the manifest, then runs a real snarkjs Groth16 proof
// and verifies it locally before anything is returned for submission.
import * as snarkjs from "snarkjs";
import { sha256Hex } from "../crypto/digest";
import { decodeSolidityProof, encodeSolidityProof, type Groth16Proof } from "../crypto/proofCodec";
import type { WitnessInput } from "../crypto/protocol";
import { CIRCUITS, CIRCUIT_NAMES, type CircuitName } from "../crypto/spec";
import { signalsEqual } from "../crypto/statements";
import { ProverError, classifyFailure } from "./errors";
import type { AuditResult, ManifestSummary, ProofResult, Stage } from "./messages";
import { verificationKeyDefect } from "./setupCheck";

export interface CircuitPin {
  schemaVersion: 1;
  protocolVersion: 1 | 2;
  setup: string;
  manifestSha256: string;
  sourceSha256: string;
}

export interface ArtifactSource {
  /** Path is relative to the manifest directory. */
  fetchBytes(path: string): Promise<Uint8Array>;
}

export interface WitnessHandle {
  type: "mem";
  data?: Uint8Array;
}

export interface SnarkBackend {
  calculateWitness(input: object, wasm: Uint8Array): Promise<WitnessHandle>;
  prove(zkey: Uint8Array, witness: WitnessHandle): Promise<SnarkOutput>;
  proveLocalShuffle?(witness: WitnessHandle): Promise<SnarkOutput | undefined>;
  verify(vkey: unknown, publicSignals: readonly string[], proof: Groth16Proof): Promise<boolean>;
}

export type SnarkOutput = { proof: Groth16Proof; publicSignals: string[] };

export const snarkjsBackend: SnarkBackend = {
  async calculateWitness(input, wasm) {
    const witness: WitnessHandle = { type: "mem" };
    await snarkjs.wtns.calculate(input, { type: "mem", data: wasm }, witness);
    if (!(witness.data instanceof Uint8Array)) throw new ProverError("witness");
    return witness;
  },
  prove: (zkey, witness) => snarkjs.groth16.prove({ type: "mem", data: zkey }, witness),
  verify: (vkey, publicSignals, proof) => snarkjs.groth16.verify(vkey, [...publicSignals], proof)
};

interface ArtifactRef {
  path: string;
  sha256: string;
}

interface VerifiedCircuit {
  id: number;
  publicSignals: string[];
  wasm: ArtifactRef;
  zkey: ArtifactRef;
  vkey: ArtifactRef;
}

export interface VerifiedManifest {
  setup: string;
  manifestSha256: string;
  sourceSha256: string;
  circuits: Record<CircuitName, VerifiedCircuit>;
}

interface LoadedCircuit {
  id: number;
  publicSignals: string[];
  wasm: Uint8Array;
  zkey: Uint8Array;
  vkey: unknown;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/;

export { sha256Hex };

export function isSafeArtifactPath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > 256) return false;
  return path.split("/").every((segment) => SAFE_SEGMENT.test(segment) && segment !== "." && segment !== "..");
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export function parsePin(value: unknown): CircuitPin {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    (value.protocolVersion !== 1 && value.protocolVersion !== 2) ||
    typeof value.setup !== "string" ||
    typeof value.manifestSha256 !== "string" ||
    !SHA256_HEX.test(value.manifestSha256) ||
    typeof value.sourceSha256 !== "string"
  ) {
    throw new ProverError("configuration");
  }
  return {
    schemaVersion: 1,
    protocolVersion: value.protocolVersion,
    setup: value.setup,
    manifestSha256: value.manifestSha256,
    sourceSha256: value.sourceSha256
  };
}

function artifactRef(value: unknown): ArtifactRef {
  if (!isRecord(value) || !isSafeArtifactPath(value.path) || typeof value.sha256 !== "string" || !SHA256_HEX.test(value.sha256)) {
    throw new ProverError("manifest");
  }
  return { path: value.path, sha256: value.sha256 };
}

/** Validates the manifest against the compiled-in proof contract and circuit version. */
export function validateManifest(value: unknown, manifestSha256: string, pin: CircuitPin): VerifiedManifest {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    value.protocolVersion !== pin.protocolVersion ||
    value.proofSystem !== "groth16" ||
    value.pairingCurve !== "bn128" ||
    value.setup !== pin.setup ||
    value.sourceSha256 !== pin.sourceSha256 ||
    !isRecord(value.circuits)
  ) {
    throw new ProverError("manifest");
  }
  const circuits = {} as Record<CircuitName, VerifiedCircuit>;
  for (const name of CIRCUIT_NAMES) {
    const entry = value.circuits[name];
    const spec = CIRCUITS[name];
    if (!isRecord(entry) || entry.id !== spec.id || !signalsEqual(entry.publicSignals as unknown[], spec.publicSignals)) {
      throw new ProverError("manifest");
    }
    if (!isRecord(entry.artifacts)) throw new ProverError("manifest");
    circuits[name] = {
      id: spec.id,
      publicSignals: [...spec.publicSignals],
      wasm: artifactRef(entry.artifacts.wasm),
      zkey: artifactRef(entry.artifacts.zkey),
      vkey: artifactRef(entry.artifacts.vkey)
    };
  }
  return { setup: value.setup as string, manifestSha256, sourceSha256: value.sourceSha256 as string, circuits };
}

export class ProverCore {
  readonly #source: ArtifactSource;
  readonly #pin: CircuitPin;
  readonly #backend: SnarkBackend;
  readonly #digest: (bytes: Uint8Array) => Promise<string>;
  #manifest: Promise<VerifiedManifest> | undefined;
  readonly #circuits = new Map<CircuitName, Promise<LoadedCircuit>>();
  readonly #vkeys = new Map<CircuitName, Promise<unknown>>();

  constructor(
    source: ArtifactSource,
    pin: CircuitPin,
    backend: SnarkBackend = snarkjsBackend,
    digest: (bytes: Uint8Array) => Promise<string> = sha256Hex
  ) {
    this.#source = source;
    this.#pin = pin;
    this.#backend = backend;
    this.#digest = digest;
  }

  manifest(): Promise<VerifiedManifest> {
    this.#manifest ??= this.#loadManifest().catch((error: unknown) => {
      this.#manifest = undefined;
      throw error;
    });
    return this.#manifest;
  }

  async summary(): Promise<ManifestSummary> {
    const m = await this.manifest();
    return {
      setup: m.setup,
      manifestSha256: m.manifestSha256,
      sourceSha256: m.sourceSha256,
      circuits: CIRCUIT_NAMES.map((name) => ({ name, id: m.circuits[name].id, publicSignals: [...m.circuits[name].publicSignals] }))
    };
  }

  circuit(name: CircuitName): Promise<LoadedCircuit> {
    let loading = this.#circuits.get(name);
    if (!loading) {
      loading = this.#loadCircuit(name).catch((error: unknown) => {
        this.#circuits.delete(name);
        throw error;
      });
      this.#circuits.set(name, loading);
    }
    return loading;
  }

  /**
   * FS-27: the verification key alone, for verify()/audit(). Checking a proof
   * needs no wasm or proving key, so re-verifying the public record no longer
   * downloads and holds the ~158 MB shuffle zkey. The key gets exactly the
   * checks it gets as part of circuit(): manifest pin, SHA-256, shape and the
   * forgeability test (verificationKeyDefect).
   */
  verificationKey(name: CircuitName): Promise<unknown> {
    let loading = this.#vkeys.get(name);
    if (!loading) {
      loading = this.#loadVerificationKey(name).catch((error: unknown) => {
        this.#vkeys.delete(name);
        throw error;
      });
      this.#vkeys.set(name, loading);
    }
    return loading;
  }

  async prove(name: CircuitName, input: WitnessInput, onStage: (stage: Stage) => void = () => {}): Promise<ProofResult> {
    const timings: Partial<Record<Stage, number>> = {};
    let started = performance.now();
    const finish = (stage: Stage) => {
      const now = performance.now();
      timings[stage] = Math.round(now - started);
      started = now;
    };

    onStage("artifacts");
    const local = name === "shuffle" && this.#backend.proveLocalShuffle !== undefined;
    const circuit = local ? await this.#loadLocalShuffle() : await this.circuit(name);
    const record = input as unknown as Record<string, unknown>;
    const expected = circuit.publicSignals.map((key) => {
      const value = record[key];
      if (typeof value !== "string") throw new ProverError("invalid-statement");
      return value;
    });
    finish("artifacts");

    onStage("witness");
    let witness: WitnessHandle;
    try {
      witness = await this.#backend.calculateWitness(input, circuit.wasm);
    } catch (error) {
      throw classifyFailure(error, "witness");
    }
    try {
      finish("witness");
      onStage("prove");
      let output: SnarkOutput;
      try {
        const native = local ? await this.#backend.proveLocalShuffle?.(witness) : undefined;
        output = native ?? await this.#backend.prove((await this.circuit(name)).zkey, witness);
      } catch (error) {
        throw classifyFailure(error, "prove");
      }
      finish("prove");
      // The proof must be about exactly the statement the caller asked for.
      if (!signalsEqual(output.publicSignals, expected)) throw new ProverError("statement-mismatch");

      onStage("verify");
      let valid: boolean;
      try {
        valid = await this.#backend.verify(circuit.vkey, output.publicSignals, output.proof);
      } catch (error) {
        throw classifyFailure(error, "local-verify");
      }
      // Never hand out a proof the chain would reject: that would be an
      // attributable failure and forfeit the submitter's deposit.
      if (valid !== true) throw new ProverError("local-verify");
      finish("verify");
      return {
        circuit: name,
        circuitId: circuit.id,
        publicSignals: [...output.publicSignals],
        proof: output.proof,
        calldata: encodeSolidityProof(output.proof),
        timings
      };
    } finally {
      witness.data?.fill(0);
      witness.data = undefined;
    }
  }

  async verify(name: CircuitName, proof: Groth16Proof, publicSignals: readonly string[]): Promise<boolean> {
    // A key that fails its checks throws (artifact-integrity, unsound-setup, …);
    // only the verdict of the pairing check itself becomes `false`.
    const vkey = await this.verificationKey(name);
    try {
      return (await this.#backend.verify(vkey, publicSignals, proof)) === true;
    } catch {
      return false;
    }
  }

  /** Audits a proof seen on chain against signals rebuilt from trusted state. */
  async audit(name: CircuitName, expectedSignals: readonly string[], loggedSignals: readonly string[], calldata: string): Promise<AuditResult> {
    if (!signalsEqual(expectedSignals, loggedSignals)) return { ok: false, reason: "statement-mismatch" };
    let proof: Groth16Proof;
    try {
      proof = decodeSolidityProof(calldata);
    } catch {
      return { ok: false, reason: "malformed-proof" };
    }
    return (await this.verify(name, proof, loggedSignals)) ? { ok: true } : { ok: false, reason: "invalid-proof" };
  }

  async #fetch(path: string): Promise<Uint8Array> {
    try {
      return await this.#source.fetchBytes(path);
    } catch (error) {
      throw classifyFailure(error, "artifact-unavailable");
    }
  }

  async #loadManifest(): Promise<VerifiedManifest> {
    const bytes = await this.#fetch("manifest.json");
    const digest = await this.#digest(bytes);
    if (digest !== this.#pin.manifestSha256) throw new ProverError("manifest");
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new ProverError("manifest");
    }
    return validateManifest(parsed, digest, this.#pin);
  }

  async #verified(ref: ArtifactRef): Promise<Uint8Array> {
    const bytes = await this.#fetch(ref.path);
    if ((await this.#digest(bytes)) !== ref.sha256) throw new ProverError("artifact-integrity");
    return bytes;
  }

  async #loadCircuit(name: CircuitName): Promise<LoadedCircuit> {
    const entry = (await this.manifest()).circuits[name];
    const [wasm, zkey, vkeyBytes] = await Promise.all([this.#verified(entry.wasm), this.#verified(entry.zkey), this.#verified(entry.vkey)]);
    return { id: entry.id, publicSignals: entry.publicSignals, wasm, zkey, vkey: this.#checkedVerificationKey(entry, vkeyBytes) };
  }

  async #loadLocalShuffle(): Promise<Omit<LoadedCircuit, "zkey">> {
    const entry = (await this.manifest()).circuits.shuffle;
    const [wasm, vkey] = await Promise.all([this.#verified(entry.wasm), this.verificationKey("shuffle")]);
    return { id: entry.id, publicSignals: entry.publicSignals, wasm, vkey };
  }

  async #loadVerificationKey(name: CircuitName): Promise<unknown> {
    const entry = (await this.manifest()).circuits[name];
    return this.#checkedVerificationKey(entry, await this.#verified(entry.vkey));
  }

  /** Parses hash-checked vkey bytes; refuses a malformed or forgeable key. */
  #checkedVerificationKey(entry: VerifiedCircuit, vkeyBytes: Uint8Array): unknown {
    let vkey: unknown;
    try {
      vkey = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(vkeyBytes));
    } catch {
      throw new ProverError("artifact-integrity");
    }
    if (!isRecord(vkey) || vkey.protocol !== "groth16" || vkey.curve !== "bn128" || vkey.nPublic !== entry.publicSignals.length) {
      throw new ProverError("manifest");
    }
    // A forgeable key must never be used, not even to audit proofs from the
    // chain: under delta = gamma every forged proof would "verify".
    if (verificationKeyDefect(vkey, entry.publicSignals.length) !== undefined) throw new ProverError("unsound-setup");
    return vkey;
  }
}
