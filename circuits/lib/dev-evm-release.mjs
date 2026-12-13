import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CIRCUITS } from "./spec.mjs";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function readDevelopmentManifest(bytes) {
  const manifest = JSON.parse(bytes);
  assert.equal(manifest.setup, "DEV ONLY");
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(manifest.protocolVersion === 1 || manifest.protocolVersion === 2, "Unknown circuit protocol");
  assert.equal(manifest.proofSystem, "groth16");
  assert.equal(manifest.pairingCurve, "bn128");
  for (const [name, spec] of Object.entries(CIRCUITS)) {
    assert.equal(manifest.circuits[name].id, spec.id);
    assert.deepEqual(manifest.circuits[name].publicSignals, spec.publicSignals);
  }
  return manifest;
}

const localChain = "require(block.chainid == 31337);";
const constructorGuard = "\n    constructor() { " + localChain + " }\n";
const verificationGuard = "\n        " + localChain;
const verify = /^    function verifyProof\([^\n]*\) public view returns \(bool\) \{/m;
const contractStart = (name) => "contract " + name[0].toUpperCase() + name.slice(1) + "Verifier {";

export function guardDevelopmentVerifier(name, exported) {
  const template = "\ncontract Groth16Verifier {";
  assert.ok(exported.includes(template) && verify.test(exported), name + ": unexpected verifier template");
  return exported.replace(template, "\n" + contractStart(name) + constructorGuard)
    .replace(verify, (signature) => signature + verificationGuard);
}

export function checkedDevelopmentVerifier(manifest, name, bytes) {
  const entry = manifest.circuits[name].artifacts.solidity;
  assert.equal(entry.path, name + "Verifier.sol");
  assert.equal(sha256(bytes), entry.sha256, name + ": Solidity digest mismatch");
  const source = bytes.toString("utf8");
  const signature = verify.exec(source)?.[0];
  assert.ok(source.includes("\n" + contractStart(name) + constructorGuard) &&
    signature && source.includes(signature + verificationGuard), name + ": DEV ONLY chain guards missing");
  return bytes;
}
