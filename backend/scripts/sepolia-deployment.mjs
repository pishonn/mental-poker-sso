// Owner workflow: prepare unsigned CREATE transactions, then read back and
// verify the transactions the owner signed separately. Never broadcasts.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readApprovedPublicManifest, approvedDigest, hashRegularFile, sepoliaSetup } from "../../circuits/lib/public-release.mjs";
import { createSepoliaPlan, sepoliaProvider, verifySepoliaTransactions } from "../src/sepolia-plan.mjs";
const project = fileURLToPath(new URL("../../", import.meta.url));
const [action, releaseId, cfgPath, txPath, ...extra] = process.argv.slice(2);
assert.ok(action === "plan" || action === "verify", "Expected plan or verify");
assert.ok(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(releaseId ?? ""));
assert.ok(cfgPath && extra.length === 0 && (action === "verify" ? txPath : !txPath));
const releaseDir = join(project, "release-work", releaseId);
const circuitsRoot = join(releaseDir, "circuits/build"), contractsRoot = join(releaseDir, "contracts");
const setup = sepoliaSetup(process.env.MP_SEPOLIA_PROFILE);
const manifestSha256 = approvedDigest(process.env.MP_APPROVED_MANIFEST_SHA256, "MP_APPROVED_MANIFEST_SHA256");
const manifest = readApprovedPublicManifest(await readFile(join(circuitsRoot, "manifest.json")), manifestSha256,
  await readFile(join(project, "circuits/build/manifest.json")), setup);
// Repeat actual transcript/verification-key/source checks, not just a local
// marker or another process's report, before either a plan or release record.
const verify = spawnSync(process.execPath, [join(project, "circuits/scripts/public-release.mjs"), "verify", releaseId], { stdio: "inherit" });
if (verify.error) throw verify.error;
assert.equal(verify.status, 0, setup + " verification failed");
assert.equal(await hashRegularFile(join(circuitsRoot, "manifest.json")), manifestSha256);
const config = JSON.parse(await readFile(resolve(cfgPath), "utf8"));
const planned = await createSepoliaPlan({ contractsRoot, referenceContractsRoot: join(project, "contracts"), circuitsRoot, manifest, manifestSha256, config, setup });
const planPath = join(releaseDir, "unsigned-plan.json");
if (action === "plan") {
  await writeFile(planPath, JSON.stringify(planned.plan, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log("Unsigned deployment plan: " + planPath);
  console.log("Owner must verify the active network, account, nonce, costs, constructor policy and each receipt in the wallet before sending. No broadcast performed.");
} else {
  const previous = JSON.parse(await readFile(planPath, "utf8"));
  assert.deepEqual(previous, planned.plan, "Plan/config/artifacts changed");
  const provider = sepoliaProvider(process.env.MP_SEPOLIA_RPC);
  const transactionHashes = JSON.parse(await readFile(resolve(txPath), "utf8"));
  const release = await verifySepoliaTransactions({ planned, provider, transactionHashes });
  const resultPath = join(releaseDir, "sepolia-contract-release.json");
  await writeFile(resultPath, JSON.stringify(release, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log("RPC-observed contract release record (not proof of consensus/state; gameplay remains gated): " + resultPath);
}
