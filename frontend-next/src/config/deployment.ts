// Deployment configuration baked into a build (MP_DEPLOYMENT_FILE, see
// vite.config.ts). It names the one table this static bundle talks to and the
// endpoints the CSP `connect-src` is widened to. No secrets: every field is a
// public address or URL. A build without it shows the crypto self-test only.
//
// Validation is fail-closed and shared by the build (vite.config.ts) and the
// browser (main.ts), so a bundle cannot be produced for mainnet or with a
// plaintext non-loopback endpoint.
//
// Release identity (docs/backend/SECURITY_INTEROP_V1.md, docs/frontend/
// INTEGRATION.md "배포 신원"): `release` pins the circuit manifest digest, the
// deployment block hash and the runtime keccak of the table and of every
// verifier, Poseidon and linked library. It is optional for reads; deposits
// and proof writes are refused without it (chain/release.ts). Arbitrum Sepolia
// requires a non-DEV-ONLY `setup` and a `release` (FS-29); assertReleaseProfile
// additionally binds both to the circuit pin of the build.
import { isSupportedChain, type SupportedChainId } from "../chain/guard";

/** Address + runtime keccak256 of one deployed contract (both lower-case hex). */
export interface ReleaseIdentity {
  address: `0x${string}`;
  runtimeKeccak256: `0x${string}`;
}

export const PROOF_ROLES = ["hash2", "hash5", "keyVerifier", "shuffleVerifier", "shareVerifier"] as const;
export type ProofRole = (typeof PROOF_ROLES)[number];
export const LIBRARY_ROLES = ["PokerBabyJub", "PokerBetting", "PokerEscrow", "PokerHandRank", "PokerShareRound", "PokerShuffleChain"].map(
  (name) => `library:src/${name}.sol:${name}`
);
export const RELEASE_ROLES: readonly string[] = [...PROOF_ROLES, ...LIBRARY_ROLES];
export const SHOWDOWN_LIBRARY = "library:src/PokerShowdownLock.sol:PokerShowdownLock";
export const NITRO_CHECKPOINT_MODE = "sepolia-safe-v1";
export const MANAGED_CHECKPOINT_MODE = "sepolia-managed-safe-v1";
export const PLAYER_NODE_MODE = "sepolia-player-node-v1";
export const BROWSER_RPC_MODE = "sepolia-browser-rpc-v1";
export type SepoliaCheckpointMode = typeof NITRO_CHECKPOINT_MODE | typeof MANAGED_CHECKPOINT_MODE;

export function isSepoliaCheckpointMode(value: unknown): value is SepoliaCheckpointMode {
  return value === NITRO_CHECKPOINT_MODE || value === MANAGED_CHECKPOINT_MODE;
}

export interface Release {
  /** SHA-256 of the circuit manifest bytes (64 lower-case hex, no prefix). */
  manifestSha256: string;
  deploymentBlockHash: `0x${string}`;
  tableRuntimeKeccak256: `0x${string}`;
  /** Pinned checkpoint signer. Sepolia requires an explicit checkpoint mode. */
  checkpointSigner?: `0x${string}`;
  checkpointMode?: SepoliaCheckpointMode | typeof PLAYER_NODE_MODE | typeof BROWSER_RPC_MODE;
  /** Proof and library roles, plus the optional session relay on session deployments. */
  dependencies: Record<string, ReleaseIdentity>;
}

export interface Deployment {
  chainId: SupportedChainId;
  /** Lower-case table (PokerTable = matching + escrow) address. */
  table: `0x${string}`;
  /** First block to scan for logs. */
  deploymentBlock: bigint;
  /** JSON-RPC endpoint for reads (logs, getMatch, receipts, nonces). */
  rpcUrl: string;
  /** Direct connection to this player's own validating node. */
  showdownRpcUrl?: string;
  /**
   * frontend-next (2026-12-01): Keycloak removed; optional and unused by the
   * screens. Kept parseable so a Keycloak deployment file can still be read.
   */
  oidc?: { issuer: string; clientId: string };
  /** Admission issuer base URL (backend `/v1/wallet/*`), no trailing slash. */
  admissionUrl: string;
  /** Exact dedicated HTTPS root for a playable Sepolia release. */
  matchOrigin?: string;
  /**
   * Local demo only: use Anvil's unlocked test accounts through `rpcUrl`
   * instead of an injected wallet. Allowed only on chain 31337 with a
   * loopback RPC; no private key ever reaches the browser.
   */
  devAccounts: boolean;
  /** Trusted-setup label of the circuits this deployment's verifiers come from. */
  setup?: string;
  /** Proof dependency addresses (backend `proof`); present exactly when `release` is. */
  proof?: Record<ProofRole, `0x${string}`>;
  release?: Release;
}

const KEYS = new Set([
  "schemaVersion",
  "chainId",
  "tableAddress",
  "deploymentBlock",
  "rpcUrl",
  "showdownRpcUrl",
  "oidc",
  "admissionUrl",
  "matchOrigin",
  "devAccounts",
  // Accepted when merging backend/src/deploy-local.mjs output; issuerAddress is
  // ignored, `proof` is validated and kept only together with `release`.
  "issuerAddress",
  "proof",
  "setup",
  "release"
]);
const DEV_ONLY = "DEV ONLY";
export const SOLO_SETUP = "SOLO SEPOLIA DEMO";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DIGEST = /^0x[0-9a-f]{64}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class DeploymentError extends Error {
  constructor(readonly field: string) {
    super("Invalid deployment configuration: " + field);
    this.name = "DeploymentError";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isLoopbackUrl(value: string): boolean {
  try {
    return LOOPBACK.has(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * http only on loopback, otherwise https; no credentials, query or fragment.
 * Returns the normalised URL (origin + path without trailing slash, or the
 * bare origin when `path` is false). The input must already be in that form.
 */
function endpoint(value: unknown, field: string, path: boolean): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) throw new DeploymentError(field);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DeploymentError(field);
  }
  const loopback = LOOPBACK.has(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && loopback)) ||
    (!path && url.pathname !== "/")
  ) {
    throw new DeploymentError(field);
  }
  const normal = path ? url.origin + url.pathname.replace(/\/+$/, "") : url.origin;
  if (value !== normal && value !== normal + "/") throw new DeploymentError(field);
  return normal;
}

function address(value: unknown, field: string): `0x${string}` {
  if (typeof value !== "string" || !ADDRESS.test(value) || /^0x0{40}$/.test(value)) throw new DeploymentError(field);
  return value.toLowerCase() as `0x${string}`;
}

function digest(value: unknown, field: string): `0x${string}` {
  if (typeof value !== "string" || !DIGEST.test(value)) throw new DeploymentError(field);
  return value as `0x${string}`;
}

export function parseRelease(value: unknown, chainId: SupportedChainId, table: `0x${string}`): Release {
  if (!isRecord(value)) throw new DeploymentError("release");
  const allowed = ["schemaVersion", "manifestSha256", "deploymentBlockHash", "tableRuntimeKeccak256", "checkpointSigner", "checkpointMode", "dependencies"];
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new DeploymentError("release." + key);
  if (value.schemaVersion !== 1) throw new DeploymentError("release.schemaVersion");
  if (typeof value.manifestSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.manifestSha256)) {
    throw new DeploymentError("release.manifestSha256");
  }
  const release: Release = {
    manifestSha256: value.manifestSha256 as string,
    deploymentBlockHash: digest(value.deploymentBlockHash, "release.deploymentBlockHash"),
    tableRuntimeKeccak256: digest(value.tableRuntimeKeccak256, "release.tableRuntimeKeccak256"),
    dependencies: {}
  };
  // Sepolia play requires an explicit showdown mode pinned to the deployment.
  if (chainId === 31337) {
    if (value.checkpointMode !== undefined) throw new DeploymentError("release.checkpointMode");
    release.checkpointSigner = address(value.checkpointSigner, "release.checkpointSigner");
  } else if (value.checkpointMode === PLAYER_NODE_MODE || value.checkpointMode === BROWSER_RPC_MODE) {
    if (value.checkpointSigner !== undefined) throw new DeploymentError("release.checkpointSigner");
    release.checkpointMode = value.checkpointMode;
  } else if (value.checkpointMode !== undefined) {
    if (!isSepoliaCheckpointMode(value.checkpointMode)) throw new DeploymentError("release.checkpointMode");
    release.checkpointMode = value.checkpointMode;
    release.checkpointSigner = address(value.checkpointSigner, "release.checkpointSigner");
  } else if (value.checkpointSigner !== undefined) throw new DeploymentError("release.checkpointSigner");
  const deps = value.dependencies;
  if (!isRecord(deps)) throw new DeploymentError("release.dependencies");
  const roles = Object.hasOwn(deps, "sessionRelay")
    ? [...RELEASE_ROLES, "sessionRelay", ...(Object.hasOwn(deps, SHOWDOWN_LIBRARY) ? [SHOWDOWN_LIBRARY] : [])] : RELEASE_ROLES;
  if (Object.keys(deps).length !== roles.length) throw new DeploymentError("release.dependencies");
  const seen = new Set<string>([table]);
  for (const role of roles) {
    const entry = deps[role];
    if (!isRecord(entry) || Object.keys(entry).length !== 2) throw new DeploymentError("release.dependencies." + role);
    const identity: ReleaseIdentity = {
      address: address(entry.address, "release.dependencies." + role),
      runtimeKeccak256: digest(entry.runtimeKeccak256, "release.dependencies." + role)
    };
    if (seen.has(identity.address)) throw new DeploymentError("release.dependencies." + role);
    seen.add(identity.address);
    release.dependencies[role] = identity;
  }
  if (release.checkpointMode && release.checkpointSigner && seen.has(release.checkpointSigner)) throw new DeploymentError("release.checkpointSigner");
  return release;
}

export function parseDeployment(value: unknown): Deployment {
  if (!isRecord(value)) throw new DeploymentError("root");
  for (const key of Object.keys(value)) if (!KEYS.has(key)) throw new DeploymentError(key);
  if (value.schemaVersion !== undefined && value.schemaVersion !== 1) throw new DeploymentError("schemaVersion");

  const chainId = value.chainId;
  if (typeof chainId !== "number" || !isSupportedChain(chainId)) throw new DeploymentError("chainId");
  let setup: string | undefined;
  if (value.setup !== undefined) {
    if (typeof value.setup !== "string" || !/^[A-Za-z0-9 ._-]{1,64}$/.test(value.setup)) throw new DeploymentError("setup");
    setup = value.setup as string;
  }
  const table = value.tableAddress;
  if (typeof table !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(table) || /^0x0{40}$/.test(table)) {
    throw new DeploymentError("tableAddress");
  }
  const tableLower = table.toLowerCase() as `0x${string}`;
  const block = value.deploymentBlock;
  if (typeof block !== "number" || !Number.isSafeInteger(block) || block < 0) throw new DeploymentError("deploymentBlock");

  const rpcUrl = endpoint(value.rpcUrl, "rpcUrl", true);
  if (chainId === 31337 && !isLoopbackUrl(rpcUrl)) throw new DeploymentError("rpcUrl");

  // frontend-next: `oidc` is optional (Keycloak removed); validated as before when present.
  let oidcConfig: { issuer: string; clientId: string } | undefined;
  const oidc = value.oidc;
  if (oidc !== undefined) {
    if (!isRecord(oidc) || Object.keys(oidc).some((k) => k !== "issuer" && k !== "clientId")) throw new DeploymentError("oidc");
    if (typeof oidc.issuer !== "string" || oidc.issuer.endsWith("/")) throw new DeploymentError("oidc.issuer");
    const issuer = endpoint(oidc.issuer, "oidc.issuer", true);
    const clientId = oidc.clientId;
    if (typeof clientId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(clientId)) throw new DeploymentError("oidc.clientId");
    oidcConfig = { issuer, clientId };
  }

  const admissionUrl = endpoint(value.admissionUrl, "admissionUrl", true);

  const devAccounts = value.devAccounts ?? false;
  if (typeof devAccounts !== "boolean" || (devAccounts && chainId !== 31337)) throw new DeploymentError("devAccounts");

  // FS-29: Anvil accepts only the DEV ONLY setup (or none); any other chain
  // needs an explicit, non-DEV-ONLY setup label AND a release identity.
  // assertReleaseProfile then binds both to the circuit pin of the build.
  if (chainId === 31337 ? setup !== undefined && setup !== DEV_ONLY : setup === undefined || setup === DEV_ONLY) {
    throw new DeploymentError("setup");
  }
  if (value.release === undefined && chainId !== 31337) throw new DeploymentError("release");
  const release = value.release === undefined ? undefined : parseRelease(value.release, chainId, tableLower);
  const showdownRpcUrl = value.showdownRpcUrl === undefined ? undefined : endpoint(value.showdownRpcUrl, "showdownRpcUrl", false);
  if (showdownRpcUrl !== undefined) {
    const url = new URL(showdownRpcUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
        (chainId === 31337 ? !release || showdownRpcUrl !== rpcUrl : release?.checkpointMode !== PLAYER_NODE_MODE)) {
      throw new DeploymentError("showdownRpcUrl");
    }
  } else if (release?.checkpointMode === PLAYER_NODE_MODE) throw new DeploymentError("showdownRpcUrl");
  if (setup === SOLO_SETUP && !release?.checkpointMode) throw new DeploymentError("setup");
  if ((release?.checkpointMode === MANAGED_CHECKPOINT_MODE || release?.checkpointMode === BROWSER_RPC_MODE) &&
      setup !== SOLO_SETUP) throw new DeploymentError("release.checkpointMode");
  let matchOrigin: string | undefined;
  if (release?.checkpointMode) {
    if (setup !== "PUBLIC CEREMONY" && setup !== SOLO_SETUP) throw new DeploymentError("setup");
    if (new URL(rpcUrl).protocol !== "https:" || isLoopbackUrl(rpcUrl)) throw new DeploymentError("rpcUrl");
    if (new URL(admissionUrl).protocol !== "https:" || isLoopbackUrl(admissionUrl) || new URL(admissionUrl).origin !== admissionUrl) throw new DeploymentError("admissionUrl");
    matchOrigin = endpoint(value.matchOrigin, "matchOrigin", false);
    if (matchOrigin !== value.matchOrigin || new URL(matchOrigin).protocol !== "https:" || isLoopbackUrl(matchOrigin)) throw new DeploymentError("matchOrigin");
    if (new Set([new URL(rpcUrl).origin, admissionUrl, matchOrigin]).size !== 3) throw new DeploymentError("matchOrigin");
  } else if (value.matchOrigin !== undefined) throw new DeploymentError("matchOrigin");
  let proof: Record<ProofRole, `0x${string}`> | undefined;
  if (release) {
    const p = value.proof;
    if (!isRecord(p) || Object.keys(p).length !== PROOF_ROLES.length) throw new DeploymentError("proof");
    proof = {} as Record<ProofRole, `0x${string}`>;
    for (const role of PROOF_ROLES) {
      proof[role] = address(p[role], "proof." + role);
      if (proof[role] !== release.dependencies[role].address) throw new DeploymentError("proof." + role);
    }
  }

  const out: Deployment = {
    chainId,
    table: tableLower,
    deploymentBlock: BigInt(block),
    rpcUrl,
    ...(showdownRpcUrl ? { showdownRpcUrl } : {}),
    ...(oidcConfig ? { oidc: oidcConfig } : {}),
    admissionUrl,
    ...(matchOrigin ? { matchOrigin } : {}),
    devAccounts
  };
  if (setup !== undefined) out.setup = setup;
  if (release && proof) {
    out.proof = proof;
    out.release = release;
  }
  return out;
}

/**
 * Runner compatibility v1.1 (docs/frontend/INTEGRATION.md "로컬 릴리스 기록").
 * The unmodified external live runner hands the build only the legacy fields
 * (no `setup`, `proof`, `release`). On Anvil, and only when all three are
 * absent, the build adopts them from the public record that
 * backend/src/deploy-local.mjs left in the same workspace for THIS table.
 * Nothing is relaxed: the record must name the same chain, table and
 * deployment block, the merged object goes through parseDeployment and
 * assertReleaseProfile like any deployment, and the browser still checks the
 * block hash and every runtime against the chain before a deposit. Any other
 * field of the runner configuration (endpoints, OIDC, devAccounts) wins.
 */
export function adoptLocalRelease(config: unknown, record: unknown): unknown {
  if (!wantsLocalRelease(config) || record === undefined) return config;
  if (
    !isRecord(record) ||
    record.chainId !== 31337 ||
    typeof record.tableAddress !== "string" ||
    typeof config.tableAddress !== "string" ||
    record.tableAddress.toLowerCase() !== config.tableAddress.toLowerCase() ||
    record.deploymentBlock !== config.deploymentBlock ||
    record.release === undefined
  ) {
    throw new DeploymentError("localRelease");
  }
  return { ...config, setup: record.setup, proof: record.proof, release: record.release };
}

/**
 * Whether `config` is a v1.1 candidate: an Anvil object with none of setup,
 * proof, release. vite.config.ts checks this BEFORE touching the record file,
 * so an explicit-release or Sepolia build never reads (or fails on) a local
 * record, however damaged it is.
 */
export function wantsLocalRelease(config: unknown): config is Record<string, unknown> {
  return (
    isRecord(config) &&
    config.chainId === 31337 &&
    config.setup === undefined &&
    config.proof === undefined &&
    config.release === undefined
  );
}

/**
 * Parses the bytes of a local release record for a v1.1 candidate. Unreadable
 * JSON is refused as `localRelease` (fail closed with the documented field,
 * never silently ignored: the candidate would otherwise build without a
 * release and every deposit would be blocked at runtime with no diagnosis).
 */
export function parseLocalReleaseRecord(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DeploymentError("localRelease");
  }
}

/** File name of the local release record of an Anvil table, or undefined for a malformed address. */
export function localReleaseRecordName(tableAddress: unknown): string | undefined {
  if (typeof tableAddress !== "string" || !ADDRESS.test(tableAddress)) return undefined;
  return "31337-" + tableAddress.toLowerCase() + ".json";
}

/** The build's circuit pin (src/generated/circuit-pin.json), as far as the release profile needs it. */
export interface PinProfile {
  setup: string;
  manifestSha256: string;
}

/**
 * FS-29 release profile, enforced by vite.config.ts (build fails) and main.ts
 * (no table screens): the deployment's setup label and release manifest must
 * be the build's own circuit pin, and a non-Anvil deployment can never ship a
 * DEV ONLY pin, whatever its JSON claims.
 */
export function assertReleaseProfile(d: Deployment, pin: PinProfile): void {
  if (d.setup !== undefined && d.setup !== pin.setup) throw new DeploymentError("setup");
  if (d.release && d.release.manifestSha256 !== pin.manifestSha256) throw new DeploymentError("release.manifestSha256");
  if (d.chainId !== 31337) {
    if (pin.setup === DEV_ONLY || d.setup !== pin.setup) throw new DeploymentError("setup");
    if (!d.release) throw new DeploymentError("release");
  }
}

/**
 * FS-12 dedicated match origin (MP_MATCH_ORIGIN, docs/backend/
 * SECURITY_INTEROP_V1.md "전용 경기 origin"). The bundle pins it; login, the
 * key vault, the callback relay and every table write run only when the
 * document is at the ROOT of exactly this origin (app/originIsolation.ts).
 * Rules: a bare origin (no path, query, fragment, credentials or trailing
 * slash), https or loopback http, loopback for Anvil, and never the origin of
 * the RPC, Keycloak or the admission issuer. Any non-Anvil build must name it.
 *
 * `anvilDefault` is used only for an Anvil build without a value; the build
 * passes scripts/match-origin.mjs LOCAL_MATCH_ORIGIN (kept out of src/ so the
 * application sources carry no URL literal). It is validated like any value.
 */
export function resolveMatchOrigin(value: string | undefined, d: Deployment, anvilDefault?: string): string {
  if (d.matchOrigin !== undefined && value !== undefined && value !== d.matchOrigin) throw new DeploymentError("matchOrigin");
  const raw = d.matchOrigin ?? value ?? (d.chainId === 31337 ? anvilDefault : undefined);
  if (raw === undefined) throw new DeploymentError("matchOrigin");
  const origin = endpoint(raw, "matchOrigin", false);
  if (raw !== origin) throw new DeploymentError("matchOrigin");
  if (d.chainId === 31337 && !isLoopbackUrl(origin)) throw new DeploymentError("matchOrigin");
  if (connectOrigins(d).includes(origin)) throw new DeploymentError("matchOrigin");
  return origin;
}

/** Origins the bundle must reach besides 'self', sorted and de-duplicated. */
export function connectOrigins(d: Deployment): string[] {
  const urls = d.oidc ? [d.rpcUrl, d.oidc.issuer, d.admissionUrl] : [d.rpcUrl, d.admissionUrl];
  if (d.showdownRpcUrl) urls.push(d.showdownRpcUrl);
  return [...new Set(urls.map((u) => new URL(u).origin))].sort();
}

export const BASE_CONNECT_SRC = "connect-src 'self'";

/** Rewrites the CSP `connect-src 'self'` directive of index.html; exactly one occurrence. */
export function widenConnectSrc(html: string, origins: readonly string[]): string {
  const parts = html.split(BASE_CONNECT_SRC + ";");
  if (parts.length !== 2) throw new Error("index.html must contain exactly one `connect-src 'self';` directive");
  for (const origin of origins) {
    if (!/^https?:\/\/[A-Za-z0-9.[\]:-]+$/.test(origin)) throw new Error("Refusing to add a malformed CSP origin");
  }
  return parts.join([BASE_CONNECT_SRC, ...origins].join(" ") + ";");
}

/**
 * Stable JSON emitted as dist/deployment.json for anyone auditing a CID. The
 * setup label and the full release identity are preserved (FS-29), so the
 * published file is accepted by backend/src/local-release.mjs readLocalRelease.
 */
export function deploymentJson(d: Deployment): string {
  const out: Record<string, unknown> = {
    schemaVersion: 1,
    chainId: d.chainId,
    tableAddress: d.table,
    deploymentBlock: Number(d.deploymentBlock),
    rpcUrl: d.rpcUrl,
    ...(d.showdownRpcUrl ? { showdownRpcUrl: d.showdownRpcUrl } : {}),
    ...(d.oidc ? { oidc: d.oidc } : {}),
    admissionUrl: d.admissionUrl,
    ...(d.matchOrigin ? { matchOrigin: d.matchOrigin } : {}),
    devAccounts: d.devAccounts
  };
  if (d.setup !== undefined) out.setup = d.setup;
  if (d.release && d.proof) {
    out.proof = d.proof;
    const release: Record<string, unknown> = {
      schemaVersion: 1,
      manifestSha256: d.release.manifestSha256,
      deploymentBlockHash: d.release.deploymentBlockHash,
      tableRuntimeKeccak256: d.release.tableRuntimeKeccak256
    };
    if (d.release.checkpointSigner) release.checkpointSigner = d.release.checkpointSigner;
    if (d.release.checkpointMode) release.checkpointMode = d.release.checkpointMode;
    release.dependencies = d.release.dependencies;
    out.release = release;
  }
  return JSON.stringify(out, null, 2) + "\n";
}
