// Sepolia setup intake pins the exact approved artifacts separately from the
// local build. Digests identify the artifacts. Contributor independence and
// secret destruction are assumptions of the selected ceremony.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { CIRCUITS } from "./spec.mjs";
import { readDevelopmentManifest, sha256 } from "./dev-evm-release.mjs";

export const PUBLIC_SETUP = "PUBLIC CEREMONY";
export const SOLO_SETUP = "SOLO SEPOLIA DEMO";
export const PUBLIC_CHAIN = 421614;
export const SHA256 = /^[0-9a-f]{64}$/;
export const publicPaths = (name) => ({
  r1cs: `${name}.r1cs`, wasm: `${name}_js/${name}.wasm`,
  zkey: `${name}.public.zkey`, vkey: `${name}.vkey.json`, solidity: `${name}Verifier.sol`
});
export function approvedDigest(value, field) {
  assert.ok(typeof value === "string" && SHA256.test(value), `${field} must be an independently approved SHA-256`);
  return value;
}
export async function hashRegularFile(path) {
  const stat = await lstat(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), "Expected a regular artifact file");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
export function circuitInputDigest(reference, referenceSha256, phase1Sha256) {
  return sha256(JSON.stringify({ referenceSha256, phase1Sha256, inputs: Object.fromEntries(
    Object.keys(CIRCUITS).map((name) => [name, [reference.circuits[name].artifacts.r1cs.sha256, reference.circuits[name].artifacts.wasm.sha256]])
  ) }));
}

// Only raw snarkjs output is accepted, never a patched local verifier. Public
// verifiers have their own Sepolia-only guard; local source is untouched.
export function publicVerifierSource(name, raw) {
  assert.ok(Object.hasOwn(CIRCUITS, name), "Unknown circuit");
  const template = "\ncontract Groth16Verifier {";
  const verify = /^    function verifyProof\([^\n]*\) public view returns \(bool\) \{/m;
  assert.ok(typeof raw === "string" && raw.includes(template) && verify.test(raw), "Unexpected snarkjs verifier template");
  assert.ok(!raw.includes("block.chainid"), "Expected an unmodified verifier export");
  const guard = `require(block.chainid == ${PUBLIC_CHAIN});`;
  const contract = name[0].toUpperCase() + name.slice(1) + "Verifier";
  return raw.replace(template, `\ncontract ${contract} {\n    constructor() { ${guard} }\n`)
    .replace(verify, (signature) => signature + "\n        " + guard);
}

export function sepoliaSetup(profile = "public") {
  if (profile === "public") return PUBLIC_SETUP;
  if (profile === "solo-demo") return SOLO_SETUP;
  throw new Error("MP_SEPOLIA_PROFILE must be public or solo-demo");
}

export function readApprovedPublicManifest(bytes, approved, referenceBytes, setup = PUBLIC_SETUP) {
  const manifest = JSON.parse(bytes);
  assert.ok(setup === PUBLIC_SETUP || setup === SOLO_SETUP, "Unknown Sepolia setup profile");
  assert.equal(manifest.setup, setup, "Expected " + setup + " for the selected Sepolia profile, never DEV ONLY");
  assert.equal(sha256(bytes), approvedDigest(approved, "MP_APPROVED_MANIFEST_SHA256"), "Public manifest does not match approval");
  const ref = readDevelopmentManifest(referenceBytes);
  const refHash = sha256(referenceBytes);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.protocolVersion, ref.protocolVersion);
  assert.equal(manifest.proofSystem, "groth16");
  assert.equal(manifest.pairingCurve, "bn128");
  assert.equal(manifest.referenceManifestSha256, refHash, "Reference circuit manifest changed");
  assert.equal(manifest.developmentPowersOfTau, undefined, "Development setup metadata is forbidden");
  assert.equal(manifest.ceremony.phase1.path, "public-phase1.ptau");
  const ptau = approvedDigest(manifest.ceremony.phase1.sha256, "Phase 1 digest");
  assert.notEqual(ptau, ref.developmentPowersOfTau.sha256, "Development Phase 1 is forbidden");
  assert.equal(manifest.ceremony.minimumPower, ref.developmentPowersOfTau.minimumPower);
  assert.equal(manifest.ceremony.record.path, "ceremony-record.json");
  approvedDigest(manifest.ceremony.record.sha256, "Ceremony record digest");
  assert.equal(manifest.sourceSha256, circuitInputDigest(ref, refHash, ptau));
  assert.deepEqual(manifest.toolchain, ref.toolchain);
  assert.deepEqual(manifest.encoding, ref.encoding);
  assert.deepEqual(Object.keys(manifest.circuits).sort(), Object.keys(CIRCUITS).sort());
  for (const [name, spec] of Object.entries(CIRCUITS)) {
    const entry = manifest.circuits[name];
    assert.equal(entry.id, spec.id);
    assert.deepEqual(entry.publicSignals, spec.publicSignals);
    const expected = publicPaths(name);
    assert.deepEqual(Object.keys(entry.artifacts).sort(), Object.keys(expected).sort());
    for (const [kind, path] of Object.entries(expected)) {
      const artifact = entry.artifacts[kind];
      assert.equal(artifact.path, path, `Unexpected ${name}.${kind} path`);
      approvedDigest(artifact.sha256, `${name}.${kind} digest`);
      const old = ref.circuits[name].artifacts[kind].sha256;
      if (kind === "r1cs" || kind === "wasm") assert.equal(artifact.sha256, old, `${name}.${kind} must match reviewed circuit input`);
      else assert.notEqual(artifact.sha256, old, `${name}.${kind} must not reuse development artifacts`);
    }
  }
  return manifest;
}
