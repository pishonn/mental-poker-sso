// Prepares or verifies a single owner-signed table replacement. The original
// verified release supplies the existing library and proof verifier addresses.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../../circuits/lib/dev-evm-release.mjs";
import { approvedDigest, readApprovedPublicManifest, sepoliaSetup } from "../../circuits/lib/public-release.mjs";
import { assertReleaseAt } from "../src/local-release.mjs";
import { createSepoliaBudgetReplacement, createSepoliaEpochReplacement, createSepoliaMatchedReplacement, createSepoliaSessionReplacement, createSepoliaPlan, sepoliaProvider, verifySepoliaTransactions } from "../src/sepolia-plan.mjs";

const project = fileURLToPath(new URL("../../", import.meta.url));
const [action, originalId, replacementId, option, receiptFile, ...extra] = process.argv.slice(2);
const backendMatchmaking = option === "backend-matchmaking";
const sessionGame = option === "session-game";
const seriesLobby = option === "series-lobby";
const series = option === "series" || seriesLobby;
const singleHand = option === "single-hand";
const gasBudget = option === "gas-budget" || series || singleHand;
assert.ok(action === "plan" ? backendMatchmaking || sessionGame || gasBudget || /^[1-9]\d{0,19}$/.test(option ?? "")
  : action === "verify" && (backendMatchmaking || sessionGame || gasBudget || option === undefined));
assert.ok(extra.length === 0 && originalId !== replacementId && (action === "verify" || receiptFile === undefined));
for (const id of [originalId, replacementId]) assert.ok(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id ?? ""));
const originalDir = join(project, "release-work", originalId);
const replacementDir = join(project, "release-work", replacementId);
const readJson = async (dir, name) => JSON.parse(await readFile(join(dir, name), "utf8"));
const manifestSha256 = approvedDigest(process.env.MP_APPROVED_MANIFEST_SHA256, "MP_APPROVED_MANIFEST_SHA256");
const recordSha256 = approvedDigest(process.env.MP_APPROVED_CONTRACT_RELEASE_SHA256, "MP_APPROVED_CONTRACT_RELEASE_SHA256");
const setup = sepoliaSetup(process.env.MP_SEPOLIA_PROFILE);
const circuitsRoot = join(originalDir, "circuits/build");
const recordBytes = await readFile(join(originalDir, "sepolia-contract-release.json"));
assert.equal(sha256(recordBytes), recordSha256, "Original verified release has changed");
const manifest = readApprovedPublicManifest(await readFile(join(circuitsRoot, "manifest.json")), manifestSha256,
  await readFile(join(project, "circuits/build/manifest.json")), setup);
// Reconstruct the historical plan from the archived reviewed sources. Their
// deployed identity is checked against the approved record before use.
const archivedContracts = join(originalDir, "contracts");
const priorPlan = await readJson(originalDir, "unsigned-plan.json");
const original = gasBudget ? undefined : await createSepoliaPlan({ circuitsRoot, manifest, manifestSha256, setup, contractsRoot: archivedContracts,
  referenceContractsRoot: archivedContracts, config: await readJson(originalDir, "table-policy.json") });
if (original) assert.deepEqual(original.plan, priorPlan, "Original plan no longer matches the reviewed source");
else assert.equal(priorPlan.manifestSha256, manifestSha256);
const provider = sepoliaProvider(process.env.MP_SEPOLIA_RPC);
assert.equal(await provider.send("eth_chainId", []), "0x66eee");
const config = action === "plan" ? { ...priorPlan.config, ...(!backendMatchmaking && !sessionGame && !gasBudget && { epochBlocks: option }),
  nonce: await provider.getTransactionCount(priorPlan.config.deployer, "pending") } : await readJson(replacementDir, "table-policy.json");
const inputs = { original, record: JSON.parse(recordBytes), recordSha256, config };
const planned = gasBudget ? await createSepoliaBudgetReplacement({ ...inputs, priorPlan, series, singleHand, contractsRoot: join(project, "contracts") })
  : sessionGame ? await createSepoliaSessionReplacement({ ...inputs, contractsRoot: join(project, "contracts") })
  : backendMatchmaking ? await createSepoliaMatchedReplacement({ ...inputs, contractsRoot: join(project, "contracts") })
  : createSepoliaEpochReplacement(inputs);
if (seriesLobby) planned.plan.seriesLobby = true;
const planPath = join(replacementDir, "unsigned-plan.json");
const save = (path, object) => writeFile(path, JSON.stringify(object, null, 2) + "\n", { flag: "wx", mode: 0o600 });

if (action === "plan") {
  assert.equal(await provider.getTransactionCount(config.deployer, "latest"), config.nonce, "Wait for pending transactions before planning");
  const head = await provider.getBlock("latest");
  await assertReleaseAt(provider, planned.reusedRelease, head.number);
  assert.equal((await provider.getBlock(head.number))?.hash, head.hash, "Verification head changed");
  const { transaction } = planned.plan.stages[0];
  const [gas, price, balance] = await Promise.all([
    provider.estimateGas({ from: transaction.from, data: transaction.data, value: 0 }),
    provider.getGasPrice(), provider.getBalance(transaction.from)
  ]);
  assert.ok(balance.gte(gas.mul(price).mul(2)), "Not enough Arbitrum Sepolia ETH for the estimated fee cap");
  await save(join(replacementDir, "table-policy.json"), config);
  await save(planPath, planned.plan);
  console.log("Unsigned table replacement plan: " + planPath);
  console.log("Expected table: " + planned.addresses.table);
  console.log("Estimated gas for the first of " + planned.plan.stages.length + " stages: " + gas.toString());
} else {
  assert.deepEqual(planned.plan, await readJson(replacementDir, "unsigned-plan.json"));
  const transactionHashes = receiptFile ? JSON.parse(await readFile(receiptFile, "utf8")) : await readJson(replacementDir, "deployment-tx-hashes.json");
  const release = await verifySepoliaTransactions({ planned, provider, transactionHashes });
  const path = join(replacementDir, "sepolia-contract-release.json");
  try { await save(path, release); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), release, "Previously verified release differs");
  }
  console.log("Verified replacement table: " + path);
}
