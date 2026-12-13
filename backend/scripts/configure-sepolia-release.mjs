// Create a public configuration candidate from the owner's verified deployment
// record. Only public addresses/URLs are accepted; no secret keys or publishing.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../../circuits/lib/dev-evm-release.mjs";
import { sepoliaSetup } from "../../circuits/lib/public-release.mjs";
import { isDirectShowdownMode, makePublicDeployment, PLAYER_NODE_MODE } from "../src/sepolia-release.mjs";
const project = fileURLToPath(new URL("../../", import.meta.url));
const [releaseId, settingsPath, ...extra] = process.argv.slice(2);
assert.ok(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(releaseId ?? "") && settingsPath && extra.length === 0);
const dir = join(project, "release-work", releaseId);
const settings = JSON.parse(await readFile(resolve(settingsPath), "utf8"));
const expected = ["rpcUrl", "admissionUrl", "matchOrigin"];
if (settings.checkpointMode === PLAYER_NODE_MODE) expected.push("showdownRpcUrl");
if (!isDirectShowdownMode(settings.checkpointMode)) expected.push("checkpointSigner");
if (Object.hasOwn(settings, "checkpointMode")) expected.push("checkpointMode");
assert.deepEqual(Object.keys(settings).sort(), expected.sort());
const bytes = makePublicDeployment({ ...settings, contractRecordBytes: await readFile(join(dir, "sepolia-contract-release.json")),
  approvedReleaseSha256: process.env.MP_APPROVED_CONTRACT_RELEASE_SHA256, approvedManifestSha256: process.env.MP_APPROVED_MANIFEST_SHA256,
  setup: sepoliaSetup(process.env.MP_SEPOLIA_PROFILE), managedValidationRpc: process.env.MP_MANAGED_VALIDATION_RPC });
const destination = join(dir, "deployment.json");
await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
console.log("Review public deployment config and independently approve its SHA-256: " + sha256(bytes));
console.log(destination);
