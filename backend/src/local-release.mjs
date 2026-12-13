import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { providers, utils } = createRequire(import.meta.url)("ethers");
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const digest = /^0x[0-9a-f]{64}$/;
const identity = /^[0-9a-f]{64}$/;
const localReleaseDirectory = fileURLToPath(new URL("../.demo/local-release/", import.meta.url));

export const proofRoles = {
  hash2: null,
  hash5: null,
  keyVerifier: "keyOwnership",
  shuffleVerifier: "shuffle",
  shareVerifier: "decryptShare"
};
export const localLibraries = [
  "PokerBabyJub", "PokerBetting", "PokerEscrow", "PokerHandRank", "PokerShareRound", "PokerShuffleChain"
].map((name) => "library:src/" + name + ".sol:" + name);
export const showdownLibrary = "library:src/PokerShowdownLock.sol:PokerShowdownLock";

export function releaseRoles(dependencies) {
  const session = Object.hasOwn(dependencies, "sessionRelay");
  return [...Object.keys(proofRoles), ...localLibraries, ...(session ? ["sessionRelay"] : []),
    ...(session && Object.hasOwn(dependencies, showdownLibrary) ? [showdownLibrary] : [])];
}

export function loopbackAnvilProvider(rpcUrl) {
  const url = new URL(rpcUrl);
  if (url.protocol !== "http:" || !loopback.has(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("A loopback Anvil RPC is required");
  }
  return new providers.JsonRpcProvider({ url: url.href, timeout: 3_000, allowGzip: false });
}

export async function assertLocalAnvil(provider) {
  const [chain, client] = await Promise.all([
    provider.send("eth_chainId", []), provider.send("web3_clientVersion", [])
  ]);
  assert.equal(chain, "0x7a69", "Anvil chain 31337 is required");
  assert.match(client, /^anvil\//i, "Anvil client is required");
}

function address(value) {
  const normal = utils.getAddress(value);
  assert.notEqual(normal, "0x" + "0".repeat(40));
  return normal;
}

export function readLocalRelease(config) {
  assert.equal(config.chainId, 31337);
  assert.equal(config.setup, "DEV ONLY");
  const { deploymentBlock, tableAddress, release } = config;
  assert.ok(Number.isSafeInteger(deploymentBlock) && deploymentBlock > 0);
  assert.equal(release.schemaVersion, 1);
  assert.match(release.manifestSha256, identity);
  assert.match(release.deploymentBlockHash, digest);
  assert.match(release.tableRuntimeKeccak256, digest);
  const proof = Object.entries(proofRoles).map(([role]) => [
    role, address(config.proof[role])
  ]);
  const roles = releaseRoles(release.dependencies);
  assert.equal(Object.keys(release.dependencies).length, roles.length, "Incomplete release dependencies");
  const dependencies = Object.fromEntries(Object.entries(release.dependencies).map(([role, entry]) => {
    assert.ok(roles.includes(role), "Unexpected release dependency");
    assert.match(entry.runtimeKeccak256, digest);
    return [role, { address: address(entry.address), runtimeKeccak256: entry.runtimeKeccak256 }];
  }));
  for (const [role, target] of proof) assert.equal(dependencies[role]?.address, target);
  const table = address(tableAddress);
  const targets = [table, ...Object.values(dependencies).map((entry) => entry.address)];
  assert.equal(new Set(targets).size, targets.length, "Duplicate release address");
  return {
    chainId: config.chainId, table, deploymentBlock,
    schemaVersion: release.schemaVersion,
    manifestSha256: release.manifestSha256,
    deploymentBlockHash: release.deploymentBlockHash,
    tableRuntimeKeccak256: release.tableRuntimeKeccak256,
    checkpointSigner: address(release.checkpointSigner),
    dependencies
  };
}

export function localReleaseRecordPath(tableAddress, directory = localReleaseDirectory) {
  return join(directory, "31337-" + address(tableAddress).toLowerCase() + ".json");
}

export async function writeLocalReleaseRecord(config, directory = localReleaseDirectory) {
  const { chainId, table, deploymentBlock, ...release } = readLocalRelease(config);
  const output = JSON.stringify({
    chainId, tableAddress: table, issuerAddress: address(config.issuerAddress), deploymentBlock,
    proof: Object.fromEntries(Object.keys(proofRoles).map((role) => [role, release.dependencies[role].address])),
    setup: "DEV ONLY", release
  }, null, 2) + "\n";
  const target = localReleaseRecordPath(table, directory);
  await mkdir(directory, { recursive: true });
  const temporary = await mkdtemp(join(directory, ".release-"));
  try {
    const pending = join(temporary, "deployment.json");
    await writeFile(pending, output);
    await rename(pending, target);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return output;
}

export async function assertReleaseAt(provider, release, block) {
  const deployment = await provider.getBlock(release.deploymentBlock);
  assert.equal(deployment?.hash, release.deploymentBlockHash, "Deployment block mismatch");
  assert.ok(block >= release.deploymentBlock);
  const identities = [
    { address: release.table, runtimeKeccak256: release.tableRuntimeKeccak256 },
    ...Object.values(release.dependencies)
  ];
  await Promise.all(identities.map(async ({ address: target, runtimeKeccak256 }) => {
    const code = await provider.getCode(target, block);
    assert.notEqual(code, "0x", "Missing deployment code");
    assert.equal(utils.keccak256(code), runtimeKeccak256, "Deployment code mismatch");
  }));
}
