// Publish chain-wide, read-only timing observations beside the local demo bundle.
import assert from "node:assert/strict";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { managedValidationProvider, MANAGED_CHECKPOINT_MODE, readNodeHeads } from "../src/sepolia-release.mjs";
import { createSepoliaFundingTiming } from "../src/sepolia-funding-timing.mjs";

const [release, ...extra] = process.argv.slice(2);
assert.ok(/^solo-sepolia-[a-zA-Z0-9_-]+$/.test(release ?? "") && !extra.length, "Provide the local Sepolia demo release ID");
const directory = fileURLToPath(new URL(`../../release-work/${release}/`, import.meta.url));
const config = JSON.parse(await readFile(join(directory, "deployment.json"), "utf8"));
assert.equal(config.chainId, 421614);
const provider = managedValidationProvider(config.rpcUrl);
const filename = "sepolia-funding-timing.json";
const history = join(directory, "private", filename);
const published = join(directory, "frontend-next", "dist", filename);
const saved = await readFile(history, "utf8").then(JSON.parse).catch(() => undefined);
const collector = createSepoliaFundingTiming(saved);
const interval = 12_000;
let reported = false;

async function replace(path, bytes) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, bytes, { mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function poll() {
  try {
    const { safe } = await readNodeHeads(provider, Date.now, MANAGED_CHECKPOINT_MODE);
    const data = await collector.observe(provider, safe, Date.now());
    // Keep the sample history outside the build so a rebuild preserves it.
    await replace(history, JSON.stringify(data));
    await replace(published, JSON.stringify(data));
    if (!reported) process.stdout.write("Arbitrum Sepolia 안전 블록 관측 중\n");
    reported = true;
  } catch {
    collector.disconnected();
    if (reported) process.stderr.write("Arbitrum Sepolia 안전 블록 관측을 다시 확인하는 중\n");
    reported = false;
  } finally { setTimeout(poll, interval); }
}

await poll();
