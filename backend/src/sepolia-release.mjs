// Sepolia checkpoint signers attest to the chain state returned by their
// configured provider. The solo demo can explicitly trust a managed provider.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { sha256 } from "../../circuits/lib/dev-evm-release.mjs";
import { approvedDigest, PUBLIC_CHAIN, PUBLIC_SETUP, SOLO_SETUP, sepoliaSetup } from "../../circuits/lib/public-release.mjs";
import { assertReleaseAt, proofRoles, releaseRoles } from "./local-release.mjs";
import { decodeMatchPolicy } from "./match-policy.mjs";
import { WALLET_IDENTITY } from "./wallet-identity.mjs";
const { utils, providers, Contract } = createRequire(import.meta.url)("ethers");
export const CHECKPOINT_MODE = "sepolia-safe-v1";
export const MANAGED_CHECKPOINT_MODE = "sepolia-managed-safe-v1";
export const PLAYER_NODE_MODE = "sepolia-player-node-v1";
export const BROWSER_RPC_MODE = "sepolia-browser-rpc-v1";
export const isDirectShowdownMode = (mode) => mode === PLAYER_NODE_MODE || mode === BROWSER_RPC_MODE;
const OFFICIAL_PUBLIC_RPC = "https://sepolia-rollup.arbitrum.io/rpc";
export const MAX_HEAD_AGE = 120;
export const MAX_SAFE_AGE = 1800;
export const CLOCK_SKEW = 30;
export const SHOWDOWN_MARGIN = 45;
const digest = /^0x[0-9a-f]{64}$/;
const address = (v) => { const a = utils.getAddress(v); assert.notEqual(a, "0x" + "0".repeat(40)); return a; };
const keys = (o, expected) => { assert.ok(o && typeof o === "object" && !Array.isArray(o)); assert.deepEqual(Object.keys(o).sort(), [...expected].sort()); };
function dnsHostname(host) {
  return !isIP(host.replace(/^\[|\]$/g, "")) && !host.endsWith(".") && host.split(".").length >= 2 &&
    host.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) &&
    !host.endsWith(".localhost") && !host.endsWith(".invalid");
}
export function httpsEndpoint(value, originOnly = false) {
  assert.ok(typeof value === "string" && value.length <= 512);
  const url = new URL(value), host = url.hostname;
  assert.ok(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash);
  assert.ok(dnsHostname(host));
  const normal = originOnly ? url.origin : url.origin + url.pathname.replace(/\/+$/, "");
  assert.equal(value, normal, "Expected an exact HTTPS endpoint");
  if (originOnly) assert.equal(url.pathname, "/");
  return normal;
}
function readCore(config, withCheckpoint, setup) {
  assert.equal(config.chainId, PUBLIC_CHAIN);
  assert.ok(setup === PUBLIC_SETUP || setup === SOLO_SETUP, "Unknown Sepolia setup profile");
  assert.equal(config.setup, setup, "Setup label must match the selected Sepolia profile");
  assert.ok(Number.isSafeInteger(config.deploymentBlock) && config.deploymentBlock > 0);
  const table = address(config.tableAddress), issuer = address(config.issuerAddress), r = config.release;
  const directShowdown = withCheckpoint && isDirectShowdownMode(r?.checkpointMode);
  keys(r, ["schemaVersion", "manifestSha256", "deploymentBlockHash", "tableRuntimeKeccak256", "dependencies",
    ...(withCheckpoint ? directShowdown ? ["checkpointMode"] : ["checkpointSigner", "checkpointMode"] : [])]);
  assert.equal(r.schemaVersion, 1);
  approvedDigest(r.manifestSha256, "manifestSha256");
  assert.match(r.deploymentBlockHash, digest); assert.match(r.tableRuntimeKeccak256, digest);
  const usesSessionRelay = Object.hasOwn(r.dependencies, "sessionRelay");
  assert.ok(!usesSessionRelay || setup === SOLO_SETUP, "Session game is available only for the solo Sepolia demo");
  const activeRoles = releaseRoles(r.dependencies);
  keys(r.dependencies, activeRoles); keys(config.proof, Object.keys(proofRoles));
  const dependencies = Object.fromEntries(activeRoles.map((role) => {
    const item = r.dependencies[role]; keys(item, ["address", "runtimeKeccak256"]); assert.match(item.runtimeKeccak256, digest);
    return [role, { address: address(item.address), runtimeKeccak256: item.runtimeKeccak256 }];
  }));
  const targets = [table, ...Object.values(dependencies).map((x) => x.address)];
  assert.equal(new Set(targets).size, targets.length, "Duplicate release address");
  for (const role of Object.keys(proofRoles)) assert.equal(address(config.proof[role]), dependencies[role].address);
  const release = { chainId: PUBLIC_CHAIN, table, issuer, deploymentBlock: config.deploymentBlock,
    manifestSha256: r.manifestSha256, deploymentBlockHash: r.deploymentBlockHash, tableRuntimeKeccak256: r.tableRuntimeKeccak256, dependencies };
  if (directShowdown) {
    assert.ok(r.checkpointMode !== BROWSER_RPC_MODE || setup === SOLO_SETUP, "Browser RPC showdown requires the solo demo profile");
    release.checkpointMode = r.checkpointMode;
  } else if (withCheckpoint) {
    assert.ok(r.checkpointMode === CHECKPOINT_MODE || (setup === SOLO_SETUP && r.checkpointMode === MANAGED_CHECKPOINT_MODE),
      "Managed RPC is available only for the solo Sepolia demo");
    release.checkpointMode = r.checkpointMode; release.checkpointSigner = address(r.checkpointSigner);
    assert.notEqual(release.checkpointSigner, issuer, "Checkpoint and admission issuer must be distinct signers");
    assert.ok(!targets.includes(release.checkpointSigner));
  }
  return release;
}
export function makePublicDeployment({ contractRecordBytes, approvedReleaseSha256, approvedManifestSha256, checkpointSigner, rpcUrl, admissionUrl, matchOrigin, showdownRpcUrl,
  setup = PUBLIC_SETUP, checkpointMode = CHECKPOINT_MODE, managedValidationRpc }) {
  assert.equal(sha256(contractRecordBytes), approvedDigest(approvedReleaseSha256, "MP_APPROVED_CONTRACT_RELEASE_SHA256"));
  const record = JSON.parse(contractRecordBytes);
  keys(record, ["chainId", "tableAddress", "issuerAddress", "deploymentBlock", "proof", "setup", "release"]);
  const release = readCore(record, false, setup);
  assert.equal(release.manifestSha256, approvedDigest(approvedManifestSha256, "MP_APPROVED_MANIFEST_SHA256"));
  const publicRpcUrl = httpsEndpoint(rpcUrl);
  const playerNode = checkpointMode === PLAYER_NODE_MODE;
  const directShowdown = isDirectShowdownMode(checkpointMode);
  if ((checkpointMode === MANAGED_CHECKPOINT_MODE || (directShowdown && setup === SOLO_SETUP)) && managedValidationRpc !== undefined)
    validateManagedRpcUrl(managedValidationRpc, publicRpcUrl, checkpointMode);
  if (directShowdown) assert.equal(checkpointSigner, undefined, "Direct showdown uses no operator showdown key");
  if (!playerNode) assert.equal(showdownRpcUrl, undefined, "Only player-node releases can specify a separate showdown RPC");
  const config = { schemaVersion: 1, ...record, rpcUrl: publicRpcUrl, admissionUrl: httpsEndpoint(admissionUrl, true),
    matchOrigin: httpsEndpoint(matchOrigin, true), devAccounts: false,
    ...(playerNode && { showdownRpcUrl }),
    release: { ...record.release, ...(!directShowdown && { checkpointSigner: address(checkpointSigner) }), checkpointMode } };
  const bytes = Buffer.from(JSON.stringify(config, null, 2) + "\n");
  readPublicDeployment(bytes, sha256(bytes), approvedManifestSha256, setup);
  return bytes;
}
export function readPublicDeployment(bytes, approved, approvedManifest, setup = PUBLIC_SETUP) {
  assert.equal(sha256(bytes), approvedDigest(approved, "MP_APPROVED_DEPLOYMENT_SHA256"), "Deployment differs from independently approved config");
  const config = JSON.parse(bytes);
  const playerNode = config?.release?.checkpointMode === PLAYER_NODE_MODE;
  keys(config, ["schemaVersion", "chainId", "tableAddress", "issuerAddress", "deploymentBlock", "proof", "setup", "release", "rpcUrl", "admissionUrl", "matchOrigin", "devAccounts",
    ...(playerNode ? ["showdownRpcUrl"] : [])]);
  assert.equal(config.schemaVersion, 1); assert.equal(config.devAccounts, false);
  const release = readCore(config, true, setup);
  assert.equal(release.manifestSha256, approvedDigest(approvedManifest, "MP_APPROVED_MANIFEST_SHA256"));
  const rpcUrl = httpsEndpoint(config.rpcUrl), admissionUrl = httpsEndpoint(config.admissionUrl, true), matchOrigin = httpsEndpoint(config.matchOrigin, true);
  if (playerNode) {
    const node = new URL(config.showdownRpcUrl);
    assert.ok(node.protocol === "http:" && node.hostname === "127.0.0.1" && node.port && node.origin === config.showdownRpcUrl,
      "Showdown requires the player's numeric loopback Nitro RPC");
  }
  assert.equal(new Set([new URL(rpcUrl).origin, admissionUrl, matchOrigin]).size, 3, "Use three distinct origins");
  return { release, config, matchOrigin, rpcUrl, admissionUrl };
}
export async function publicAdmissionProfile(env) {
  assert.equal(env.MP_CHAIN_ID, String(PUBLIC_CHAIN));
  assert.ok(isAbsolute(env.MP_DEPLOYMENT_FILE ?? ""));
  const parsed = readPublicDeployment(await readFile(env.MP_DEPLOYMENT_FILE), env.MP_APPROVED_DEPLOYMENT_SHA256, env.MP_APPROVED_MANIFEST_SHA256,
    sepoliaSetup(env.MP_SEPOLIA_PROFILE));
  assert.equal(env.MP_ORIGINS, parsed.matchOrigin, "Public CORS origin must match pinned game origin");
  assert.ok(isAbsolute(env.MP_ADMISSION_DB ?? ""), "Separate persistent admission DB is required");
  if (env.MP_TABLE_ADDRESS !== undefined) assert.equal(address(env.MP_TABLE_ADDRESS), parsed.release.table);
  return { ...parsed, chainId: PUBLIC_CHAIN, issuer: WALLET_IDENTITY, origins: [parsed.matchOrigin], storePath: env.MP_ADMISSION_DB };
}

export function threeWalletDemoEnabled(env, profile) {
  if (env.MP_SEPOLIA_DEMO_THREE_WALLETS !== "1") return false;
  assert.ok(profile.chainId === PUBLIC_CHAIN && profile.config?.setup === SOLO_SETUP &&
    profile.matchOrigin === "https://play.mental-poker.test:9543" &&
    profile.admissionUrl === "https://api.mental-poker.test:9544",
    "Three-wallet matchmaking requires the local solo Sepolia demo");
  return true;
}

export function validationNodeProvider(rpcUrl) {
  const url = new URL(rpcUrl);
  assert.ok(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname) && url.pathname === "/" &&
    !url.username && !url.password && !url.search && !url.hash, "Use only your private loopback Nitro RPC");
  return new providers.JsonRpcProvider({ url: url.href, timeout: 5_000, allowGzip: false });
}
function validateManagedRpcUrl(rpcUrl, browserRpcUrl, checkpointMode) {
  assert.ok(typeof rpcUrl === "string" && rpcUrl.length <= 2048 && !/\s/.test(rpcUrl), "Invalid managed RPC endpoint");
  let url;
  try { url = new URL(rpcUrl); }
  catch { throw new Error("Invalid managed RPC endpoint"); }
  assert.ok(url.protocol === "https:" && dnsHostname(url.hostname) && !url.username && !url.password && !url.hash,
    "Managed validation requires a private HTTPS RPC endpoint");
  if (browserRpcUrl !== undefined) {
    const browser = new URL(browserRpcUrl);
    const sharedPublicRpc = checkpointMode === BROWSER_RPC_MODE &&
      url.href === OFFICIAL_PUBLIC_RPC && browser.href === OFFICIAL_PUBLIC_RPC;
    assert.ok(sharedPublicRpc || url.origin !== browser.origin || url.pathname !== browser.pathname,
      "Use a distinct public browser RPC endpoint");
  }
  return url.href;
}
export function managedValidationProvider(rpcUrl, browserRpcUrl, checkpointMode) {
  return new providers.JsonRpcProvider({ url: validateManagedRpcUrl(rpcUrl, browserRpcUrl, checkpointMode), timeout: 5_000, throttleLimit: 1, allowGzip: false });
}
export function admissionValidationMode(env, release) {
  if (release.checkpointMode === BROWSER_RPC_MODE) return MANAGED_CHECKPOINT_MODE;
  if (release.checkpointMode === PLAYER_NODE_MODE) {
    return env.MP_MANAGED_VALIDATION_RPC && sepoliaSetup(env.MP_SEPOLIA_PROFILE) === SOLO_SETUP
      ? MANAGED_CHECKPOINT_MODE : CHECKPOINT_MODE;
  }
  return release.checkpointMode;
}
export function validationProviderForRelease(env, release, browserRpcUrl) {
  const mode = admissionValidationMode(env, release);
  if (mode === MANAGED_CHECKPOINT_MODE) {
    assert.equal(sepoliaSetup(env.MP_SEPOLIA_PROFILE), SOLO_SETUP, "Managed RPC requires the solo demo profile");
    return managedValidationProvider(env.MP_MANAGED_VALIDATION_RPC, browserRpcUrl, release.checkpointMode);
  }
  assert.equal(mode, CHECKPOINT_MODE);
  return validationNodeProvider(env.MP_VALIDATION_RPC);
}
function uintHex(value) {
  assert.ok(typeof value === "string" && /^0x[0-9a-f]+$/i.test(value));
  const n = Number(BigInt(value)); assert.ok(Number.isSafeInteger(n) && n >= 0); return n;
}
export async function readBlock(provider, tag) {
  const b = await provider.send("eth_getBlockByNumber", [typeof tag === "number" ? "0x" + tag.toString(16) : tag, false]);
  assert.ok(b && typeof b.hash === "string" && digest.test(b.hash.toLowerCase()), "Missing block identity");
  const result = { number: uintHex(b.number), hash: b.hash.toLowerCase(), timestamp: uintHex(b.timestamp) };
  if (typeof tag === "number") assert.equal(result.number, tag);
  return result;
}
export async function assertPinned(provider, ...blocks) {
  await Promise.all(blocks.map(async (expected) => assert.deepEqual(await readBlock(provider, expected.number), expected, "Canonical block changed")));
}
async function assertNitroReady(provider) {
  const [version, syncing] = await Promise.all([provider.send("web3_clientVersion", []), provider.send("eth_syncing", [])]);
  assert.match(version, /nitro|arbitrum/i, "Expected an operator-managed Nitro node");
  assert.equal(syncing, false, "Node is syncing");
}
export async function readNodeHeads(provider, now = () => Date.now(), mode = CHECKPOINT_MODE) {
  assert.ok(mode === CHECKPOINT_MODE || mode === MANAGED_CHECKPOINT_MODE, "Unknown Sepolia checkpoint mode");
  const [chain, safe, latest] = await Promise.all([
    provider.send("eth_chainId", []), readBlock(provider, "safe"), readBlock(provider, "latest"),
    mode === CHECKPOINT_MODE ? assertNitroReady(provider) : undefined
  ]);
  assert.equal(chain, "0x66eee", "Wrong Sepolia chain");
  const time = Math.floor(now() / 1000);
  assert.ok(safe.number <= latest.number && safe.timestamp <= latest.timestamp);
  assert.ok(latest.timestamp <= time + CLOCK_SKEW && latest.timestamp >= time - MAX_HEAD_AGE, "Stale or future latest head");
  assert.ok(safe.timestamp >= time - MAX_SAFE_AGE, "Safe head is too old");
  await assertPinned(provider, safe, latest);
  return { safe, latest };
}
const metadataAbi = ["function issuer() view returns (address)", "function actionSeconds() view returns (uint64)",
  "function matchPolicy(uint64) view returns (uint8, bytes)", "function minimumMaxWei() view returns (uint256)", "function sessionRelay() view returns (address)",
  ...Object.keys(proofRoles).map((role) => `function ${role}() view returns (address)` )];
export async function verifyPublicNode({ provider, release, now, mode = release.checkpointMode }) {
  const heads = await readNodeHeads(provider, now, mode);
  assert.ok(heads.safe.number >= release.deploymentBlock, "Deployment not yet safe");
  await assertReleaseAt(provider, release, heads.safe.number);
  await assertReleaseAt(provider, release, heads.latest.number);
  const table = new Contract(release.table, metadataAbi, provider);
  const blockTag = heads.safe.number;
  const [issuer, [policyId, encoded], minimum, action, verifiers] = await Promise.all([
    table.issuer({ blockTag }), table.matchPolicy(0, { blockTag }), table.minimumMaxWei({ blockTag }), table.actionSeconds({ blockTag }),
    Promise.all(Object.keys(proofRoles).map(async (role) => [role, await table[role]({ blockTag })]))
  ]);
  assert.equal(address(issuer), release.issuer, "Admission issuer mismatch");
  for (const [role, verifier] of verifiers) assert.equal(address(verifier), release.dependencies[role].address);
  if (release.dependencies.sessionRelay) {
    for (const head of [heads.safe, heads.latest]) {
      assert.equal(address(await table.sessionRelay({ blockTag: head.number })), release.dependencies.sessionRelay.address);
    }
  }
  assert.equal(policyId, 2, "Public demo requires bounded match policy");
  assert.ok(action.toBigInt() > BigInt(heads.latest.timestamp - heads.safe.timestamp + 120), "Action window too short for observed safe lag");
  const stakePolicy = decodeMatchPolicy(policyId, encoded, minimum.toString());
  await assertPinned(provider, heads.safe, heads.latest);
  return { ...heads, stakePolicy };
}
