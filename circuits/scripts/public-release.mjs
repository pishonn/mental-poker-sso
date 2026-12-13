// User-run preparation only: no key generation, signing, RPC or broadcast.
// See docs/deployment/SEPOLIA_RELEASE_WORKFLOW.md. Local build/ is read-only.
import assert from "node:assert/strict";
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile, lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { zKey } from "snarkjs";
import { CIRCUITS } from "../lib/spec.mjs";
import { readDevelopmentManifest, sha256 } from "../lib/dev-evm-release.mjs";
import { PUBLIC_SETUP, SOLO_SETUP, approvedDigest, circuitInputDigest, hashRegularFile, publicPaths, publicVerifierSource, readApprovedPublicManifest, sepoliaSetup } from "../lib/public-release.mjs";
import { isDevelopmentVerificationKey } from "./verification-key.mjs";
import { run, snark } from "./toolchain.mjs";

const project = fileURLToPath(new URL("../../", import.meta.url));
const referenceDir = join(project, "circuits/build");
const releaseParent = join(project, "release-work");
const [command, releaseId, ...args] = process.argv.slice(2);
assert.ok(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(releaseId ?? ""), "Provide a release ID (letters, numbers, dash, underscore)");
const releaseDir = join(releaseParent, releaseId);
const referenceBytes = await readFile(join(referenceDir, "manifest.json"));
const reference = readDevelopmentManifest(referenceBytes);
const referenceHash = sha256(referenceBytes);
const setup = sepoliaSetup(process.env.MP_SEPOLIA_PROFILE);
const solo = setup === SOLO_SETUP;
const phasePath = "public-phase1.ptau";
const recordPath = "ceremony-record.json";
async function ensureAbsent(path) {
  try { await lstat(path); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  throw new Error("Destination already exists: " + path);
}
async function verifyHash(path, digest) { assert.equal(await hashRegularFile(path), digest, "Artifact SHA-256 mismatch: " + path); }
async function copyChecked(from, to, digest) {
  await verifyHash(from, digest);
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
  await verifyHash(to, digest);
}
function runSnark(args) { snark(args); }
function verifyPhase1(dir) {
  const result = snark(["powersoftau", "verify", join(dir, phasePath)], true);
  assert.equal(result.status, 0, "Phase 1 transcript verification failed");
  console.log("Verified the public Phase 1 transcript");
}
async function verifyContributions(dir, name, zkey, entries) {
  const contributions = [];
  const logger = {
    debug() {},
    warn() {},
    error(message) { console.error(message); },
    info(message) {
      if (!message.startsWith("contribution #")) return;
      const [title, ...lines] = message.split("\n");
      const index = /^contribution #(\d+) /.exec(title);
      const hash = lines.slice(-4).join("").replace(/\s/g, "");
      assert.ok(index && /^[a-f0-9]{128}$/.test(hash), "Unexpected snarkjs transcript entry");
      contributions.push([Number(index[1]), hash]);
    }
  };
  try {
    assert.equal(await zKey.verifyFromR1cs(join(dir, publicPaths(name).r1cs), join(dir, phasePath), zkey, logger), true,
      name + ": zkey transcript verification failed");
  } finally {
    await globalThis.curve_bn128?.terminate();
  }
  if (solo) {
    const evidence = /^[a-zA-Z0-9_-]+ input=[a-f0-9]{64} output=([a-f0-9]{64}) contribution=([a-f0-9]{128})$/.exec(entries[0]);
    assert.ok(evidence, name + ": use the solo handoff record command");
    assert.deepEqual(contributions, [[1, evidence[2]]], name + ": expected exactly one verified contribution matching its receipt");
    await verifyHash(zkey, evidence[1]);
  } else {
    assert.ok(contributions.length >= 2, name + ": the public profile requires at least two verified contributions");
  }
}
async function verifyR1csAndExport(dir, name, exportDir, record) {
  const p = publicPaths(name);
  const zkey = join(dir, p.zkey);
  await verifyContributions(dir, name, zkey, record.circuits[name].contributions);
  const vkeyPath = join(exportDir, p.vkey), solidityPath = join(exportDir, p.solidity);
  runSnark(["zkey", "export", "verificationkey", zkey, vkeyPath]);
  const vkey = JSON.parse(await readFile(vkeyPath, "utf8"));
  assert.equal(await isDevelopmentVerificationKey(vkey, CIRCUITS[name].publicSignals.length), true, "Verification-key point/encoding check failed");
  runSnark(["zkey", "export", "solidityverifier", zkey, solidityPath]);
  await writeFile(solidityPath, publicVerifierSource(name, await readFile(solidityPath, "utf8")), { mode: 0o600 });
}
async function assertCeremonyRecord(dir, digest) {
  await verifyHash(join(dir, recordPath), digest);
  const record = JSON.parse(await readFile(join(dir, recordPath), "utf8"));
  // The record is documentary evidence, not a proof of contributor independence.
  // Its exact digest is covered by the approval pin. Do not place secrets here.
  assert.ok(record && typeof record === "object" && !Array.isArray(record), "Expected public ceremony evidence JSON");
  assert.equal(record.setup ?? PUBLIC_SETUP, setup, "Contribution record belongs to a different Sepolia profile");
  assert.ok(typeof record.phase1 === "string" && record.phase1.length > 0, "Missing public Phase 1 provenance");
  for (const name of Object.keys(CIRCUITS)) {
    const entries = record.circuits?.[name]?.contributions;
    assert.ok(Array.isArray(entries) && (solo ? entries.length === 1 : entries.length >= 2) &&
      entries.every((x) => typeof x === "string" && x.length > 0), name + ": incorrect contribution evidence for " + setup);
    assert.ok(new Set(entries).size === entries.length, "Duplicate contribution evidence for " + name);
  }
  return record;
}
async function verifyApproved(dir) {
  const bytes = await readFile(join(dir, "manifest.json"));
  const manifest = readApprovedPublicManifest(bytes, process.env.MP_APPROVED_MANIFEST_SHA256, referenceBytes, setup);
  const phaseSha = approvedDigest(process.env.MP_APPROVED_PTAU_SHA256, "MP_APPROVED_PTAU_SHA256");
  assert.equal(manifest.ceremony.phase1.sha256, phaseSha, "Public Phase 1 does not match independent approval");
  await verifyHash(join(dir, phasePath), phaseSha);
  const record = await assertCeremonyRecord(dir, manifest.ceremony.record.sha256);
  for (const [name, entry] of Object.entries(manifest.circuits)) {
    for (const a of Object.values(entry.artifacts)) await verifyHash(join(dir, a.path), a.sha256);
    assert.equal(await hashRegularFile(join(referenceDir, reference.circuits[name].artifacts.r1cs.path)), entry.artifacts.r1cs.sha256);
    assert.equal(await hashRegularFile(join(referenceDir, reference.circuits[name].artifacts.wasm.path)), entry.artifacts.wasm.sha256);
  }
  verifyPhase1(dir);
  const temporary = await mkdtemp(join(releaseParent, ".export-"));
  try {
    for (const [name, entry] of Object.entries(manifest.circuits)) {
      await verifyR1csAndExport(dir, name, temporary, record);
      for (const kind of ["vkey", "solidity"]) await verifyHash(join(temporary, entry.artifacts[kind].path), entry.artifacts[kind].sha256);
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
  // Recheck after invoking external verification commands.
  await verifyHash(join(dir, "manifest.json"), sha256(bytes));
  await verifyHash(join(dir, phasePath), phaseSha);
  for (const entry of Object.values(manifest.circuits)) for (const a of Object.values(entry.artifacts)) await verifyHash(join(dir, a.path), a.sha256);
  return { bytes, manifest, digest: sha256(bytes) };
}

async function stageContracts(parent, circuitsDir, manifest, digest) {
  assert.equal(manifest.protocolVersion, 2, "The current table requires the version 2 shuffle verifier");
  const destination = join(parent, "contracts");
  await ensureAbsent(destination);
  const temporary = await mkdtemp(join(parent, ".contracts-"));
  try {
    await cp(join(project, "contracts/src"), join(temporary, "src"), { recursive: true,
      filter: (source) => source !== join(project, "contracts/src/generated") });
    await mkdir(join(temporary, "src/generated"));
    for (const [name, entry] of Object.entries(manifest.circuits)) {
      const { path, sha256: expected } = entry.artifacts.solidity;
      await copyChecked(join(circuitsDir, path), join(temporary, "src/generated", path), expected);
    }
    await copyFile(join(project, "contracts/foundry.toml"), join(temporary, "foundry.toml"));
    run("forge", ["build", "--root", temporary, "--offline"]);
    await writeFile(join(temporary, "ceremony-manifest-sha256.txt"), digest + "\n", { mode: 0o600 });
    await ensureAbsent(destination);
    await rename(temporary, destination);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

if (command === "candidate" || command === "candidate-and-stage") {
  assert.equal(args.length, 3, `${command} RELEASE_ID PUBLIC_PTAU FINAL_ZKEY_DIRECTORY CEREMONY_RECORD_JSON`);
  const [ptau, keys, record] = args.map((value) => resolve(value));
  const phaseSha = approvedDigest(process.env.MP_APPROVED_PTAU_SHA256, "MP_APPROVED_PTAU_SHA256");
  assert.notEqual(phaseSha, reference.developmentPowersOfTau.sha256, "Development Phase 1 is forbidden");
  // Check cheap fail-closed conditions before creating a directory or running expensive verification.
  await verifyHash(ptau, phaseSha);
  const recordSha = await hashRegularFile(record);
  for (const name of Object.keys(CIRCUITS)) {
    const digest = await hashRegularFile(join(keys, `${name}.zkey`));
    assert.notEqual(digest, reference.circuits[name].artifacts.zkey.sha256, `${name}: development zkey forbidden`);
  }
  await mkdir(releaseParent, { recursive: true, mode: 0o700 });
  await ensureAbsent(releaseDir);
  const temporary = await mkdtemp(join(releaseParent, ".candidate-"));
  try {
    const dir = join(temporary, "circuits/build");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await copyChecked(ptau, join(dir, phasePath), phaseSha);
    await copyChecked(record, join(dir, recordPath), recordSha);
    const evidence = await assertCeremonyRecord(dir, recordSha);
    verifyPhase1(dir);
    const circuits = {};
    for (const [name, spec] of Object.entries(CIRCUITS)) {
      const paths = publicPaths(name);
      for (const kind of ["r1cs", "wasm"]) {
        const old = reference.circuits[name].artifacts[kind];
        await copyChecked(join(referenceDir, old.path), join(dir, paths[kind]), old.sha256);
      }
      const zkey = join(keys, `${name}.zkey`);
      const zkeyDigest = await hashRegularFile(zkey);
      assert.notEqual(zkeyDigest, reference.circuits[name].artifacts.zkey.sha256, "Development zkey forbidden");
      await copyChecked(zkey, join(dir, paths.zkey), zkeyDigest);
      await verifyR1csAndExport(dir, name, dir, evidence);
      const artifacts = {};
      for (const [kind, path] of Object.entries(paths)) artifacts[kind] = { path, sha256: await hashRegularFile(join(dir, path)) };
      circuits[name] = { ...spec, artifacts };
    }
    const manifest = {
      schemaVersion: 1, protocolVersion: reference.protocolVersion, setup, proofSystem: "groth16", pairingCurve: "bn128",
      sourceSha256: circuitInputDigest(reference, referenceHash, phaseSha), referenceManifestSha256: referenceHash,
      ceremony: { phase1: { path: phasePath, sha256: phaseSha }, minimumPower: reference.developmentPowersOfTau.minimumPower,
        record: { path: recordPath, sha256: recordSha } }, toolchain: reference.toolchain, encoding: reference.encoding, circuits
    };
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
    // Structural consistency only. The digest printed here is a candidate for
    // independent human review, NOT an automatically approved digest.
    readApprovedPublicManifest(bytes, sha256(bytes), referenceBytes, setup);
    await writeFile(join(dir, "manifest.json"), bytes, { mode: 0o600 });
    if (command === "candidate-and-stage") await stageContracts(temporary, dir, manifest, sha256(bytes));
    await ensureAbsent(releaseDir);
    await rename(temporary, releaseDir);
    console.log(setup + " candidate SHA-256 (review before approving): " + sha256(bytes));
  } finally { await rm(temporary, { recursive: true, force: true }); }
} else if (command === "verify" || command === "stage-contracts") {
  assert.equal(args.length, 0, `${command} RELEASE_ID`);
  if (command === "stage-contracts") {
    assert.equal(reference.protocolVersion, 2, "The current table requires the version 2 shuffle verifier");
  }
  const dir = join(releaseDir, "circuits/build");
  const verified = await verifyApproved(dir);
  if (command === "stage-contracts") {
    await stageContracts(releaseDir, dir, verified.manifest, verified.digest);
    console.log("Compiled isolated " + setup + " contracts: " + join(releaseDir, "contracts"));
  }
  console.log("Verified " + setup + " bytes and transcripts: " + verified.digest);
} else throw new Error("Expected candidate, candidate-and-stage, verify, or stage-contracts");
