// Prepare an unsigned replacement or verify the owner's completed receipts.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../../circuits/lib/dev-evm-release.mjs";
import { approvedDigest, hashRegularFile, readApprovedPublicManifest, SOLO_SETUP } from "../../circuits/lib/public-release.mjs";
import { assertReleaseAt } from "../src/local-release.mjs";
import { createSepoliaBudgetReplacement, createSepoliaKeyedShuffleReplacement, sepoliaProvider, verifySepoliaTransactions } from "../src/sepolia-plan.mjs";

const argv = process.argv.slice(2);
const prefunded = argv.includes("--prefunded");
const foldHandoff = argv.includes("--fold-handoff");
const batchKeys = foldHandoff || argv.includes("--batch-keys");
const certified = batchKeys || argv.includes("--certified");
const [action, priorId, releaseId, receiptFile, ...extra] = argv.filter((value) => !["--prefunded", "--certified", "--batch-keys", "--fold-handoff"].includes(value));
assert.ok(!(prefunded && certified));
assert.ok(action === "plan" ? !receiptFile : action === "verify" && receiptFile, "Use plan or verify with a receipt file");
assert.ok(!extra.length && priorId !== releaseId);
for (const id of [priorId, releaseId]) assert.match(id, /^[a-z0-9][a-z0-9_-]{0,63}$/i);

const project = fileURLToPath(new URL("../../", import.meta.url));
const previous = join(project, "release-work", priorId);
const release = join(project, "release-work", releaseId);
const circuitsRoot = join(release, "circuits/build");
const contractsRoot = join(release, "contracts");
const recordBytes = await readFile(join(previous, "sepolia-contract-release.json"));
const recordSha256 = approvedDigest((await readFile(join(previous, "verified-release.sha256"), "utf8")).trim(), "Previous release digest");
assert.equal(sha256(recordBytes), recordSha256);
const record = JSON.parse(recordBytes);
const priorPlan = JSON.parse(await readFile(join(previous, "unsigned-plan.json")));
const priorManifestBytes = await readFile(join(previous, "circuits/build/manifest.json"));
assert.equal(sha256(priorManifestBytes), record.release.manifestSha256);
const manifestSha256 = approvedDigest(process.env.MP_APPROVED_MANIFEST_SHA256, "MP_APPROVED_MANIFEST_SHA256");
const manifest = readApprovedPublicManifest(await readFile(join(circuitsRoot, "manifest.json")), manifestSha256,
  await readFile(join(project, "circuits/build/manifest.json")), SOLO_SETUP);
// The isolated contract staging step already verified the exact transcript.
// Pin all of its ceremony inputs and outputs before preparing a wallet request.
for (const { path, sha256: expected } of [manifest.ceremony.phase1, manifest.ceremony.record,
  ...Object.values(manifest.circuits).flatMap(({ artifacts }) => Object.values(artifacts))]) {
  assert.equal(await hashRegularFile(join(circuitsRoot, path)), expected, `Release artifact changed: ${path}`);
}

const provider = sepoliaProvider(process.env.MP_SEPOLIA_RPC);
assert.equal(await provider.send("eth_chainId", []), "0x66eee", "Wrong RPC chain");
const policyFile = join(release, "table-policy.json");
const isPlan = action === "plan";
const config = isPlan ? { ...priorPlan.config, nonce: await provider.getTransactionCount(priorPlan.config.deployer, "pending") }
  : JSON.parse(await readFile(policyFile));
if (prefunded || certified) {
  assert.equal(manifest.protocolVersion, 2);
  assert.equal(manifestSha256, record.release.manifestSha256, "Prefunding reuses the live circuit release");
}
const planned = prefunded || certified ? await createSepoliaBudgetReplacement({ priorPlan, record, recordSha256, config, contractsRoot,
  referenceContractsRoot: join(project, "contracts"), singleHand: true, prefunded, certified, batchKeys, foldHandoff })
  : await createSepoliaKeyedShuffleReplacement({ priorPlan, record, recordSha256, config, contractsRoot,
  referenceContractsRoot: join(project, "contracts"), circuitsRoot, manifest, manifestSha256,
  previousManifest: JSON.parse(priorManifestBytes) });

const save = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
const planFile = join(release, "unsigned-plan.json");
if (isPlan) {
  assert.equal(await provider.getTransactionCount(config.deployer, "latest"), config.nonce, "Wait for the deployer's pending transactions");
  const head = await provider.getBlock("latest");
  await assertReleaseAt(provider, planned.reusedRelease, head.number);
  assert.equal((await provider.getBlock(head.number))?.hash, head.hash, "Verification head changed");
  const { from, data } = planned.plan.stages[0].transaction;
  const [gas, price, balance] = await Promise.all([
    provider.estimateGas({ from, data }), provider.getGasPrice(), provider.getBalance(from)
  ]);
  assert.ok(balance.gte(gas.mul(price).mul(2)), "Insufficient Sepolia ETH for the initial deployment estimate");
  await save(policyFile, config);
  await save(planFile, planned.plan);
  console.log("Unsigned deployment plan " + planFile);
  console.log("Expected table " + planned.addresses.table);
} else {
  assert.deepEqual(planned.plan, JSON.parse(await readFile(planFile)), "Saved replacement plan changed");
  const hashes = JSON.parse(await readFile(resolve(receiptFile)));
  const result = await verifySepoliaTransactions({ planned, provider, transactionHashes: hashes });
  const destination = join(release, "sepolia-contract-release.json");
  try { await save(destination, result); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    assert.deepEqual(JSON.parse(await readFile(destination)), result, "Verified release record differs");
  }
  console.log("Verified table " + result.tableAddress);
}
