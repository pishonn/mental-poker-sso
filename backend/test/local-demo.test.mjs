import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { LocalDemo, saveGasEvidence } from "./local-demo.mjs";

test("manual service mode never starts managed services", async () => {
  const controller = new AbortController();
  controller.abort();
  const services = new LocalDemo(controller.signal);
  const stages = [];
  try {
    await services.start("external", (stage) => stages.push(stage));
    assert.deepEqual(stages, ["E2E_SERVICES_MODE"]);
    await assert.rejects(services.start("typo", (stage) => stages.push(stage)), { code: "ERR_ASSERTION" });
    assert.deepEqual(stages, ["E2E_SERVICES_MODE", "E2E_SERVICES_MODE"]);
  } finally {
    await services.close();
  }
});

test("gas evidence replaces the prior NDJSON only when complete", async () => {
  const demo = fileURLToPath(new URL("../.demo/", import.meta.url));
  await mkdir(demo, { recursive: true });
  const output = await mkdtemp(join(demo, "unit."));
  try {
    const rows = [{ scenario: "showdown" }, { scenario: "invalidProof" }, { scenario: "timeout" }];
    await saveGasEvidence(rows, output);
    const path = join(output, "anvil-gas.ndjson");
    const evidence = await readFile(path, "utf8");
    assert.ok(evidence.endsWith("\n"));
    assert.deepEqual(evidence.trimEnd().split("\n").map((line) => JSON.parse(line)), rows);

    await assert.rejects(saveGasEvidence([{ invalidJsonValue: 1n }], output), TypeError);
    assert.equal(await readFile(path, "utf8"), evidence);
    assert.deepEqual(await readdir(output), ["anvil-gas.ndjson"]);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
