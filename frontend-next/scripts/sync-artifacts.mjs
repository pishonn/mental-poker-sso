// Copies the browser-facing DEV ONLY circuit artifacts (wasm, zkey, vkey) from
// circuits/build into public/circuits after checking every SHA-256 recorded
// in circuits/build/manifest.json, and pins the manifest digest into
// src/generated/circuit-pin.json so the bundle (and its IPFS CID) commits to it.
// It never builds circuits or runs a trusted setup itself.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setupProfileProblem } from "./setup-profile.mjs";

const frontend = fileURLToPath(new URL("../", import.meta.url));
const circuitsRoot = resolve(frontend, "../circuits");
const circuitsBuild = join(circuitsRoot, "build");
const target = join(frontend, "public", "circuits");
const pinPath = join(frontend, "src", "generated", "circuit-pin.json");
const BROWSER_ARTIFACTS = ["wasm", "zkey", "vkey"];
const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/;

function fail(message) {
  console.error("sync-artifacts: " + message);
  process.exit(1);
}

function sha256File(path) {
  return new Promise((resolveDigest, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolveDigest(hash.digest("hex")));
  });
}

async function digestOrNull(path) {
  try {
    return await sha256File(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function checkPath(path) {
  if (typeof path !== "string" || !path.split("/").every((s) => SAFE_SEGMENT.test(s) && s !== "." && s !== "..")) {
    fail("unsafe artifact path in manifest: " + JSON.stringify(path));
  }
}

// Independent of circuits/scripts/verification-key.mjs on purpose; the
// prover core repeats a fuller check (on-curve, encodings) at load time.
const BN254_P = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const G2_GENERATOR = [
  ["10857046999023057135944570762232829481370756359578518086990519993285655852781",
    "11559732032986387107991004021392285783925812861821192530917403151452391805634"],
  ["8495653923123431417604973247489272438418190587263600148770280649306958101930",
    "4082367875863433681332203403145435568316851327593401208105741076214120093531"],
  ["1", "0"]
];
function g2Key(point) {
  return JSON.stringify(point);
}
function g2Negated(point) {
  const neg = (c) => ((BN254_P - BigInt(c)) % BN254_P).toString();
  return JSON.stringify([point[0], [neg(point[1][0]), neg(point[1][1])], point[2]]);
}
function forgeableKeyDefect(vkey) {
  const gamma = vkey?.vk_gamma_2;
  const delta = vkey?.vk_delta_2;
  if (!Array.isArray(gamma) || !Array.isArray(delta)) return "missing gamma/delta";
  const d = g2Key(delta);
  if (d === g2Key(G2_GENERATOR) || d === g2Negated(G2_GENERATOR)) return "delta is the G2 generator";
  if (d === g2Key(gamma) || d === g2Negated(gamma)) return "delta equals ±gamma";
  return null;
}

async function walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else files.push(full);
  }
  return files;
}

let manifestBytes;
try {
  manifestBytes = await readFile(join(circuitsBuild, "manifest.json"));
} catch (error) {
  if (error.code === "ENOENT") {
    fail("circuits/build/manifest.json not found. Build the DEV ONLY circuits first: npm --prefix circuits run build");
  }
  throw error;
}

const manifest = JSON.parse(manifestBytes.toString("utf8"));
const { CIRCUITS } = await import(pathToFileURL(join(circuitsRoot, "lib", "spec.mjs")).href);

if (manifest.schemaVersion !== 1 || ![1, 2].includes(manifest.protocolVersion)) fail("unsupported manifest version");
// FS-29: local builds pin only DEV ONLY; submission builds never pin DEV ONLY
// and need the approved manifest digest (scripts/setup-profile.mjs).
const setupProblem = setupProfileProblem({
  profile: process.env.MP_SETUP_PROFILE || "local",
  manifestSetup: manifest.setup,
  manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
  approvedSha256: process.env.MP_APPROVED_MANIFEST_SHA256 || undefined
});
if (setupProblem) fail(setupProblem);
if (manifest.proofSystem !== "groth16" || manifest.pairingCurve !== "bn128") fail("unexpected proof system");

const expected = new Set(["manifest.json"]);
for (const [name, spec] of Object.entries(CIRCUITS)) {
  const entry = manifest.circuits?.[name];
  if (!entry) fail("manifest lacks circuit " + name);
  if (entry.id !== spec.id || JSON.stringify(entry.publicSignals) !== JSON.stringify(spec.publicSignals)) {
    fail("manifest circuit table differs from circuits/lib/spec.mjs for " + name);
  }
  for (const kind of BROWSER_ARTIFACTS) {
    const artifact = entry.artifacts?.[kind];
    if (!artifact || typeof artifact.sha256 !== "string") fail(`manifest lacks ${name}.${kind}`);
    checkPath(artifact.path);
    const source = join(circuitsBuild, ...artifact.path.split("/"));
    const actual = await digestOrNull(source);
    if (actual !== artifact.sha256) fail(`${name}.${kind} SHA-256 mismatch at ${relative(frontend, source)}`);
    if (kind === "vkey") {
      const defect = forgeableKeyDefect(JSON.parse(await readFile(source, "utf8")));
      if (defect) fail(`${name}.vkey is forgeable (${defect}); rebuild circuits with the DEV ONLY phase-2 contribution`);
    }
    const destination = join(target, ...artifact.path.split("/"));
    expected.add(artifact.path);
    if ((await digestOrNull(destination)) === artifact.sha256) continue;
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination + ".partial");
    if ((await sha256File(destination + ".partial")) !== artifact.sha256) fail(`copy of ${name}.${kind} is corrupt`);
    await rename(destination + ".partial", destination);
  }
}

await mkdir(target, { recursive: true });
await writeFile(join(target, "manifest.json"), manifestBytes);

for (const file of await walk(target)) {
  const rel = relative(target, file).split(sep).join("/");
  if (!expected.has(rel)) await rm(file, { force: true });
}

const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
const pin = {
  schemaVersion: 1,
  protocolVersion: manifest.protocolVersion,
  setup: manifest.setup,
  manifestSha256,
  sourceSha256: manifest.sourceSha256
};
const pinText = JSON.stringify(pin, null, 2) + "\n";
const previous = await readFile(pinPath, "utf8").catch(() => null);
if (previous !== pinText) {
  await mkdir(dirname(pinPath), { recursive: true });
  await writeFile(pinPath, pinText);
}
console.log(`sync-artifacts: pinned ${manifest.setup} manifest ${manifestSha256}`);
