// FS-02: before a deposit or a proof write, the browser compares the deployed
// table and its dependencies with the release identity pinned in the build
// (config/deployment.ts `release`, the same fields as
// docs/backend/SECURITY_INTEROP_V1.md and backend/src/local-release.mjs
// assertReleaseAt):
//   * the deployment block hash at `deploymentBlock`;
//   * keccak256 of the runtime code of the table and of every verifier,
//     Poseidon contract and linked library, read at ONE pinned block;
//   * the table's immutable getters hash2/hash5/keyVerifier/shuffleVerifier/
//     shareVerifier at that block equal the pinned dependency addresses.
// The circuit manifest digest is bound to the build pin by
// assertReleaseProfile (vite.config.ts and main.ts), and the Worker refuses
// artifacts that do not match that pin, so the browser's vkeys and the
// verifiers come from one manifest. Deposits additionally require the
// Worker's own successful manifest check with that digest
// (verifyWorkerManifest); proof writes already carry a proof the Worker could
// only produce after the same check.
//
// Trust: the code and block reads come from the configured RPC. This catches a
// misconfigured or swapped deployment (wrong verifier, relinked library,
// redeployed table); a fully hostile RPC that forges eth_getCode is not
// detected here (no state proofs), see docs/frontend/ARCHITECTURE.md.
import { getAddress, keccak256, type Hex } from "viem";
import { PROOF_ROLES, type Deployment } from "../config/deployment";
import type { ManifestSummary } from "../prover/messages";
import { isCancelledBeforeSend, type SendGate } from "./rpc";
import type { TableReader } from "./tableClient";

/** `cancelled` (FS-08, round 5): the asking screen was left; the check stopped, nothing was sent. */
export type ReleaseFailure = "missing" | "block" | "code" | "getter" | "rpc" | "manifest" | "cancelled";

/**
 * FS-02 (round-1 peer finding): the build pin alone does not show that THIS
 * page can actually prove. Before a deposit, the prover Worker must have
 * fetched manifest.json, hashed it and accepted it against the bundle pin
 * (prover/core.ts #loadManifest), and the digest it reports must equal the
 * release's manifestSha256 (and its setup label the deployment's). A missing,
 * unreachable or altered manifest — which would leave a funded seat unable to
 * prove and therefore forfeit — blocks the deposit before any RPC call.
 */
export async function verifyWorkerManifest(
  manifest: (() => Promise<ManifestSummary>) | undefined,
  deployment: Deployment
): Promise<void> {
  const release = deployment.release;
  if (!release) throw new ReleaseError("missing");
  if (!manifest) throw new ReleaseError("manifest");
  let summary: ManifestSummary;
  try {
    summary = await manifest();
  } catch {
    throw new ReleaseError("manifest");
  }
  if (
    !summary ||
    typeof summary.manifestSha256 !== "string" ||
    summary.manifestSha256 !== release.manifestSha256 ||
    (deployment.setup !== undefined && summary.setup !== deployment.setup)
  ) {
    throw new ReleaseError("manifest");
  }
}

export class ReleaseError extends Error {
  constructor(readonly reason: ReleaseFailure) {
    super("Release identity check failed: " + reason);
    this.name = "ReleaseError";
  }
}

const toHex = (n: bigint) => "0x" + n.toString(16);
const HEX = /^0x([0-9a-fA-F]{2})*$/;

/**
 * FS-08 (round-4 peer review): `gate` carries the signal of the screen that
 * asked. It reaches EVERY read of this check (deployment block, head, runtime
 * codes, getters) through the RPC queue (rpc.ts SendGate), and the signal is
 * re-checked after every answer: once the screen is gone no further read is
 * started, a read still queued is withdrawn before the wire, and the check
 * rejects with ReleaseError("cancelled"). Reads already on the wire finish
 * (their own deadline applies); their answers are ignored.
 */
export async function verifyRelease(reader: TableReader, gate?: SendGate): Promise<void> {
  const d = reader.deployment;
  const release = d.release;
  if (!release) throw new ReleaseError("missing");
  const stopped = () => gate?.signal?.aborted === true;
  const checkStopped = () => {
    if (stopped()) throw new ReleaseError("cancelled");
  };
  const readFailure = (error: unknown) =>
    error instanceof ReleaseError ? error : new ReleaseError(stopped() || isCancelledBeforeSend(error) ? "cancelled" : "rpc");
  const send = (args: { method: string; params: readonly unknown[] }) => (gate ? reader.rpc.request(args, gate) : reader.rpc.request(args));
  checkStopped();
  let pinned: bigint;
  try {
    const block = (await send({ method: "eth_getBlockByNumber", params: [toHex(d.deploymentBlock), false] })) as
      | { hash?: unknown }
      | null;
    checkStopped();
    if (!block || typeof block.hash !== "string" || block.hash.toLowerCase() !== release.deploymentBlockHash) {
      throw new ReleaseError("block");
    }
    pinned = (await reader.head(gate)).number;
    checkStopped();
    if (pinned < d.deploymentBlock) throw new ReleaseError("block");
  } catch (error) {
    throw readFailure(error);
  }
  const identities = [
    { address: d.table, runtimeKeccak256: release.tableRuntimeKeccak256 },
    ...Object.values(release.dependencies)
  ];
  let codes: unknown[];
  try {
    codes = await Promise.all(
      identities.map(({ address }) => send({ method: "eth_getCode", params: [getAddress(address), toHex(pinned)] }))
    );
  } catch (error) {
    throw readFailure(error);
  }
  checkStopped();
  identities.forEach(({ runtimeKeccak256 }, i) => {
    const code = codes[i];
    if (typeof code !== "string" || !HEX.test(code) || code.length <= 2) throw new ReleaseError("code");
    if (keccak256(code as Hex) !== runtimeKeccak256) throw new ReleaseError("code");
  });
  const getters = release.dependencies.sessionRelay ? [...PROOF_ROLES, "sessionRelay"] : PROOF_ROLES;
  for (const role of getters) {
    checkStopped();
    let value: unknown;
    try {
      value = await reader.call(role, [], pinned, gate);
    } catch (error) {
      throw readFailure(error);
    }
    checkStopped();
    if (typeof value !== "string" || value.toLowerCase() !== release.dependencies[role].address) throw new ReleaseError("getter");
  }
}

export const RELEASE_MESSAGES: Record<ReleaseFailure, string> = {
  missing: "이 빌드에 배포 신원(release)이 고정되어 있지 않아 예치와 증명 제출을 막았습니다.",
  block: "배포 블록 해시가 빌드에 고정한 값과 달라 예치와 증명 제출을 막았습니다.",
  code: "테이블·verifier·Poseidon·라이브러리의 런타임 코드가 빌드에 고정한 해시와 달라 예치와 증명 제출을 막았습니다.",
  getter: "테이블이 가리키는 verifier·Poseidon 주소가 빌드에 고정한 주소와 달라 예치와 증명 제출을 막았습니다.",
  rpc: "배포 신원을 RPC에서 확인하지 못해 예치와 증명 제출을 막았습니다.",
  cancelled: "화면을 떠나 배포 신원 확인을 중단했습니다. 아무것도 전송하지 않았습니다.",
  manifest: "증명 Worker가 회로 매니페스트를 읽어 검증하지 못했거나 그 해시가 배포 신원과 달라 예치하지 않았습니다. 예치 후 증명을 만들 수 없으면 담보를 잃을 수 있습니다."
};
