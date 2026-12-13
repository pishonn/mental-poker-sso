import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertReleaseAt, localLibraries, localReleaseRecordPath, loopbackAnvilProvider, proofRoles,
  readLocalRelease, writeLocalReleaseRecord
} from "../src/local-release.mjs";
import {
  configuredShowdownCheckpoint, createShowdownCheckpoint, SHOWDOWN_TYPES, showdownDomain
} from "../src/showdown-checkpoint.mjs";

const { BigNumber, Wallet, utils } = createRequire(import.meta.url)("ethers");
const signer = Wallet.createRandom();
const hex = (byte, length = 32) => "0x" + byte.repeat(length);
const release = { chainId: 31337, table: hex("01", 20), checkpointSigner: signer.address };
const actor = hex("02", 20);
const request = { matchId: hex("33"), actor, nonce: hex("aa") };
const block = { number: 31, hash: hex("ad"), timestamp: 900 };
const valid = {
  status: 2, phase: 5, street: 3, actorSeat: 255, handId: 1, seq: 17,
  seats: [actor, hex("03", 20), hex("04", 20)], seatCount: 3,
  deadline: BigNumber.from(930), deckRoot: BigNumber.from(9), pendingMask: 5, foldedMask: 2,
  openedCards: [255, 255, 255, 255, 255, 255, 0, 1, 2, 3, 4]
};

test("local checkpoint signs only a current canonical showdown and binds the fresh request", async () => {
  const sign = createShowdownCheckpoint({
    release, signer, now: () => 1_000_000,
    readCanonical: async (matchId) => {
      assert.equal(matchId, request.matchId);
      return { block, view: valid };
    }
  });
  const { checkpoint, signature } = await sign(request);
  const domain = showdownDomain(release);
  assert.deepEqual(checkpoint, {
    ...request, handId: 1, seq: 17, blockNumber: 31, blockHash: block.hash, blockTimestamp: 900,
    deadline: 930, deckRoot: "9", pendingMask: 5, foldedMask: 2, seat: 0, expiresAt: 1015
  });
  assert.equal(utils.verifyTypedData(domain, SHOWDOWN_TYPES, checkpoint, signature), signer.address);
  for (const [field, changed] of Object.entries({ nonce: hex("bb"), seq: 18, deckRoot: "10", blockHash: hex("ee") })) {
    assert.notEqual(utils.verifyTypedData(domain, SHOWDOWN_TYPES, { ...checkpoint, [field]: changed }, signature), signer.address);
  }
  assert.notEqual(utils.verifyTypedData({ ...domain, chainId: 421614 }, SHOWDOWN_TYPES, checkpoint, signature), signer.address);
});

test("local checkpoint withholds signatures before showdown and when canonical reads are unavailable", async () => {
  for (const changed of [
    { phase: 3 }, { street: 2 }, { pendingMask: 4 }, { foldedMask: 3 }, { status: 4 },
    { deadline: BigNumber.from(block.timestamp) }, { openedCards: [...valid.openedCards.slice(0, -1), 255] }
  ]) {
    const sign = createShowdownCheckpoint({
      release, signer, readCanonical: async () => ({ block, view: { ...valid, ...changed } })
    });
    await assert.rejects(sign(request), { status: 409, code: "showdown_unavailable" });
  }
  const sign = createShowdownCheckpoint({
    release, signer, readCanonical: async () => { throw new Error("canonical read failed"); }
  });
  await assert.rejects(sign(request), { message: "canonical read failed" });
  await assert.rejects(sign({ ...request, nonce: "0x01" }), { status: 400, code: "invalid_request" });
});

test("a forfeited seat cannot get a checkpoint while another unproven seat is still eligible", async () => {
  const sign = createShowdownCheckpoint({
    release, signer, now: () => 1_000_000,
    readCanonical: async () => ({ block, view: valid, forfeitedMask: 1 })
  });
  await assert.rejects(sign(request), { status: 409, code: "showdown_unavailable" });
  const { checkpoint } = await sign({ ...request, actor: valid.seats[2] });
  assert.equal(checkpoint.seat, 2);
  assert.equal(checkpoint.pendingMask, valid.pendingMask);
});

test("checkpoints accept four-seat showdown and reject unsupported tables", async () => {
  for (const seatCount of [2, 4, 5, 16]) {
    const view = {
      ...valid, seatCount,
      seats: Array.from({ length: seatCount }, (_, seat) => hex(String(2 + seat).padStart(2, "0"), 20)),
      openedCards: [...Array(2 * seatCount).fill(255), 0, 1, 2, 3, 4]
    };
    const sign = createShowdownCheckpoint({ release, signer, readCanonical: async () => ({ block, view }) });
    if (seatCount === 4) assert.equal((await sign(request)).checkpoint.seat, 0);
    else await assert.rejects(sign(request), { status: 409, code: "showdown_unavailable" });
  }
});

test("release identity rejects a verifier, linked library or deployment block mismatch", async () => {
  const a = hex("11", 20), b = hex("12", 20);
  const expectedCode = "0x60006000";
  const runtimeKeccak256 = utils.keccak256(expectedCode);
  const pin = {
    ...release, deploymentBlock: 2, deploymentBlockHash: block.hash, tableRuntimeKeccak256: runtimeKeccak256,
    dependencies: { keyVerifier: { address: a, runtimeKeccak256 }, "library:src/A.sol:A": { address: b, runtimeKeccak256 } }
  };
  let changed;
  const provider = {
    getBlock: async (height) => {
      assert.equal(height, 2);
      return { hash: changed === "anchor" ? hex("f0") : block.hash };
    },
    getCode: async (target, height) => {
      assert.equal(height, 3);
      return target === changed ? "0x60016000" : expectedCode;
    }
  };
  await assertReleaseAt(provider, pin, 3);
  for (changed of [a, b, release.table]) {
    await assert.rejects(assertReleaseAt(provider, pin, 3), /Deployment code mismatch/);
  }
  changed = "anchor";
  await assert.rejects(assertReleaseAt(provider, pin, 3), /Deployment block mismatch/);
});

test("DEV ONLY release rejects Arbitrum Sepolia and remote RPC configuration", () => {
  assert.throws(() => readLocalRelease({ chainId: 421614, setup: "DEV ONLY" }), /31337/);
  assert.throws(() => readLocalRelease({ chainId: 31337 }), /DEV ONLY/);
  assert.throws(() => loopbackAnvilProvider("https://example.invalid"), /loopback Anvil/);
});

async function recordDirectory(t) {
  const demo = fileURLToPath(new URL("../.demo/", import.meta.url));
  await mkdir(demo, { recursive: true });
  const directory = await mkdtemp(join(demo, "release-unit."));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function deploymentRecord(checkpointSigner = signer.address) {
  const proofNames = Object.keys(proofRoles);
  const dependencies = Object.fromEntries([...proofNames, ...localLibraries].map((role, i) => [
    role, { address: "0x" + String(i + 10).padStart(40, "0"), runtimeKeccak256: hex("aa") }
  ]));
  return {
    chainId: 31337, tableAddress: release.table, issuerAddress: signer.address, deploymentBlock: block.number,
    proof: Object.fromEntries(proofNames.map((role) => [role, dependencies[role].address])), setup: "DEV ONLY",
    release: {
      schemaVersion: 1, manifestSha256: "a".repeat(64), deploymentBlockHash: block.hash,
      checkpointSigner, tableRuntimeKeccak256: hex("bb"), dependencies
    }
  };
}

test("local deployment publishes and replaces only the public release record", async (t) => {
  const directory = await recordDirectory(t);
  const config = deploymentRecord();
  const path = localReleaseRecordPath(config.tableAddress, directory);
  assert.equal(path, join(directory, "31337-" + config.tableAddress.toLowerCase() + ".json"));
  assert.throws(() => localReleaseRecordPath("../allocation.json", directory));
  const initial = await writeLocalReleaseRecord({
    ...config, internal: "synthetic data",
    release: { ...config.release, internal: "synthetic data" }
  }, directory);
  assert.equal(await readFile(path, "utf8"), initial);
  assert.deepEqual(JSON.parse(initial), config);

  const next = { ...config, release: { ...config.release, deploymentBlockHash: hex("ac") } };
  const replacement = await writeLocalReleaseRecord(next, directory);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), next);
  await assert.rejects(writeLocalReleaseRecord({ ...next, chainId: 421614 }, directory), /31337/);
  assert.equal(await readFile(path, "utf8"), replacement);
  assert.deepEqual(await readdir(directory), ["31337-" + config.tableAddress.toLowerCase() + ".json"]);
});

test("local checkpoint requires a matching recorded table and signer in legacy mode", async (t) => {
  const directory = await recordDirectory(t);
  const local = { chainId: 31337, table: release.table };
  const env = { MP_ISSUER_PRIVATE_KEY: signer.privateKey, MP_ANVIL_RPC: "https://example.invalid" };
  const explicit = { ...env, MP_CHECKPOINT_PRIVATE_KEY: signer.privateKey };
  assert.equal(await configuredShowdownCheckpoint(env, local, directory), undefined);
  await assert.rejects(configuredShowdownCheckpoint(explicit, local, directory), { code: "ENOENT" });

  const otherSigner = Wallet.createRandom();
  await writeLocalReleaseRecord(deploymentRecord(otherSigner.address), directory);
  await assert.rejects(configuredShowdownCheckpoint(env, local, directory), /Checkpoint signer does not match/);
  await assert.rejects(configuredShowdownCheckpoint({
    ...env, MP_CHECKPOINT_PRIVATE_KEY: otherSigner.privateKey
  }, local, directory), /loopback Anvil/);

  await writeLocalReleaseRecord(deploymentRecord(), directory);
  // The matching key gets as far as the URL guard, which rejects before any RPC sends.
  await assert.rejects(configuredShowdownCheckpoint(env, local, directory), /loopback Anvil/);
  const otherTable = { ...local, table: actor };
  await writeFile(localReleaseRecordPath(otherTable.table, directory), JSON.stringify(deploymentRecord()));
  await assert.rejects(configuredShowdownCheckpoint(env, otherTable, directory), /Checkpoint table does not match/);
});

test("explicit checkpoint configuration ignores bad local records and Sepolia cannot adopt them", async (t) => {
  const directory = await recordDirectory(t);
  const configPath = join(directory, "explicit.json");
  await writeFile(configPath, JSON.stringify(deploymentRecord()));
  await writeFile(localReleaseRecordPath(release.table, directory), "{");
  const local = { chainId: 31337, table: release.table };
  const sepolia = { ...local, chainId: 421614 };
  const legacy = { MP_ISSUER_PRIVATE_KEY: signer.privateKey, MP_ANVIL_RPC: "https://example.invalid" };
  const env = { ...legacy, MP_LOCAL_RELEASE_FILE: configPath };
  const explicit = { ...env, MP_CHECKPOINT_PRIVATE_KEY: signer.privateKey };
  await assert.rejects(configuredShowdownCheckpoint(legacy, local, directory), SyntaxError);
  await assert.rejects(configuredShowdownCheckpoint(env, local, directory), /Incomplete local checkpoint/);
  await assert.rejects(configuredShowdownCheckpoint(explicit, local, directory), /loopback Anvil/);
  assert.equal(await configuredShowdownCheckpoint(legacy, sepolia, directory), undefined);
  await assert.rejects(configuredShowdownCheckpoint(explicit, sepolia, directory), /requires chain 31337/);
});
