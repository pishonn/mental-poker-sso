// Build only the reviewed, public release into an isolated directory. Does not
// copy the local dist, local proving keys, private node RPC, or any credentials.
import assert from "node:assert/strict";
import { cp, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { sha256 } from "../../circuits/lib/dev-evm-release.mjs";
import { sepoliaSetup, SOLO_SETUP } from "../../circuits/lib/public-release.mjs";
import { readPublicDeployment, makePublicDeployment } from "../src/sepolia-release.mjs";
const project = fileURLToPath(new URL("../../", import.meta.url));
const [releaseId, ...extra] = process.argv.slice(2);
assert.ok(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(releaseId ?? "") && extra.length === 0);
const dir = join(project, "release-work", releaseId), deploymentFile = join(dir, "deployment.json");
const setup = sepoliaSetup(process.env.MP_SEPOLIA_PROFILE);
const bytes = await readFile(deploymentFile);
const parsed = readPublicDeployment(bytes, process.env.MP_APPROVED_DEPLOYMENT_SHA256, process.env.MP_APPROVED_MANIFEST_SHA256, setup);
const configFromRecord = makePublicDeployment({ contractRecordBytes: await readFile(join(dir, "sepolia-contract-release.json")),
  approvedReleaseSha256: process.env.MP_APPROVED_CONTRACT_RELEASE_SHA256, approvedManifestSha256: process.env.MP_APPROVED_MANIFEST_SHA256,
  checkpointSigner: parsed.release.checkpointSigner, checkpointMode: parsed.release.checkpointMode, showdownRpcUrl: parsed.config.showdownRpcUrl,
  rpcUrl: parsed.rpcUrl, admissionUrl: parsed.admissionUrl, matchOrigin: parsed.matchOrigin, setup,
  managedValidationRpc: process.env.MP_MANAGED_VALIDATION_RPC });
assert.deepEqual(bytes, configFromRecord, "Deployment does not derive from reviewed contract record");
const destination = join(dir, "frontend-next");
async function ensureAbsent(path) {
  try { await lstat(path); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  throw new Error("Destination already exists: " + path);
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "Build step failed: " + args[0]);
}
await ensureAbsent(destination);
run(process.execPath, [join(project, "circuits/scripts/public-release.mjs"), "verify", releaseId]);
assert.equal(sha256(await readFile(deploymentFile)), process.env.MP_APPROVED_DEPLOYMENT_SHA256);
run(process.execPath, [join(project, "frontend-next/scripts/core-parity.mjs")]);
const temp = await mkdtemp(join(dir, ".frontend-"));
try {
  for (const path of ["src", "scripts", "index.html", "package.json", "package-lock.json", "vite.config.ts", "tsconfig.json"]) {
    await cp(join(project, "frontend-next", path), join(temp, path), { recursive: true });
  }
  await mkdir(join(dir, "circuits/lib"), { recursive: true });
  await copyFile(join(project, "circuits/lib/spec.mjs"), join(dir, "circuits/lib/spec.mjs"));
  // Reuse installed locked build tools without copying huge dependency trees.
  // The symlink is removed before the isolated build is handed to the owner.
  await symlink(join(project, "frontend-next/node_modules"), join(temp, "node_modules"), "dir");
  const buildEnv = { ...process.env, VITEST: "", MP_SETUP_PROFILE: setup === SOLO_SETUP ? "solo-demo" : "submission",
    MP_DEPLOYMENT_FILE: deploymentFile, MP_MATCH_ORIGIN: parsed.matchOrigin, MP_DIST_DIR: "dist" };
  delete buildEnv.MP_MANAGED_VALIDATION_RPC;
  run("npm", ["run", "build"], { cwd: temp, env: buildEnv });
  const d = JSON.parse(await readFile(join(temp, "dist/deployment.json"), "utf8"));
  assert.equal(d.chainId, 421614); assert.equal(d.devAccounts, false); assert.equal(d.setup, setup);
  assert.equal(d.tableAddress, parsed.release.table.toLowerCase());
  assert.equal(d.matchOrigin, parsed.matchOrigin);
  assert.equal(d.release.checkpointMode, parsed.release.checkpointMode);
  assert.equal(d.release.checkpointSigner, parsed.release.checkpointSigner?.toLowerCase());
  assert.equal(d.showdownRpcUrl, parsed.config.showdownRpcUrl);
  assert.equal(d.release.manifestSha256, parsed.release.manifestSha256);
  await rm(join(temp, "node_modules"));
  await ensureAbsent(destination);
  await rename(temp, destination);
  console.log("Isolated " + setup + " frontend build: " + join(destination, "dist"));
  console.log("Run live HTTPS/node, 3/4-seat gameplay/recovery and independent IPFS checks before publication.");
} finally { await rm(temp, { recursive: true, force: true }); }
