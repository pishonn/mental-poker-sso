// frontend-next reuses the audited modules of ../frontend/src byte for byte.
// This check fails when a core file differs, so a security fix made in one
// tree cannot silently be missing from the other. New files of the redesign
// (app/*Controller, screens/, ui/h, ui/cards, game/handLabel, ...) are not core.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("../src/", import.meta.url));
const audited = fileURLToPath(new URL("../../frontend/src/", import.meta.url));
const CORE_DIRS = ["auth", "chain", "config", "crypto", "game", "prover", "secrets", "util", "types", "vendor"];
const CORE_FILES = ["app/holeCards.ts", "app/keyCleanup.ts", "app/originIsolation.ts", "app/outcome.ts", "app/route.ts", "app/services.ts", "ui/proofFlow.ts", "ui/dom.ts"];
const NEW_IN_CORE_DIRS = new Set(["game/handLabel.ts"]);
// Deliberate differences from ../frontend/src, each with its reason. Listed
// files are reported, not failed; any OTHER difference still fails.
const INTENTIONAL = new Map([
  ["app/route.ts", "wallet history and deployment-scoped public verification links"],
  ["app/keyCleanup.ts", "retain recovery keys until a showdown dispute or two-hand session has closed"],
  ["config/deployment.ts", "optional OIDC and explicit solo Sepolia demo deployment profile"],
  ["chain/checkpoint.ts", "solo managed-RPC checkpoint policy and its distinct signature domain"],
  ["chain/events.ts", "read jointly authorized showdown recovery events"],
  ["game/ledger.ts", "retain exact verified proof events for the public evidence view"],
  ["game/actions.ts", "prepare showdown proofs early and check confirmed series funding before sending private card shares"],
  ["prover/worker.ts", "opt-in shuffle proving through the local demo's in-memory RapidSNARK handler"],
  ["chain/release.ts", "verify the session relay getter in releases that pin its runtime"],
  ["chain/tableAbi.ts", "additional session table calls"],
  ["chain/tableClient.ts", "match-scoped signing and safe block reads for the series lobby"]
]);

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}
const sha = async (p) => createHash("sha256").update(await readFile(p)).digest("hex");

const files = new Set(CORE_FILES);
for (const d of CORE_DIRS) for (const f of await walk(join(audited, d))) files.add(relative(audited, f));
for (const d of CORE_DIRS) for (const f of await walk(join(here, d))) {
  const r = relative(here, f);
  if (!NEW_IN_CORE_DIRS.has(r)) files.add(r);
}
const problems = [];
for (const f of [...files].sort()) {
  const a = await sha(join(audited, f)).catch(() => null);
  const b = await sha(join(here, f)).catch(() => null);
  if (a === null) problems.push(`only in frontend-next: ${f}`);
  else if (b === null) problems.push(`missing in frontend-next: ${f}`);
  else if (a !== b && !INTENTIONAL.has(f)) problems.push(`differs: ${f}`);
  else if (a !== b) console.log(`core-parity: intentional difference ${f} — ${INTENTIONAL.get(f)}`);
}
if (problems.length) {
  console.error("core-parity: " + problems.join("\n  "));
  process.exit(1);
}
console.log(`core-parity: ${files.size - INTENTIONAL.size} audited files identical, ${INTENTIONAL.size} intentional difference(s)`);
