import assert from "node:assert/strict";
import test from "node:test";
import { readPlanConfig, sepoliaProvider, createSepoliaPlan } from "../src/sepolia-plan.mjs";
const config = { chainId: 421614, deployer: "0x" + "12".repeat(20), nonce: 0, issuer: "0x" + "34".repeat(20),
  seatCount: 3, maxEntries: 16, epochBlocks: "24", bandUpperBoundsWei: ["3000000000000000", "9000000000000000"],
  fundingSeconds: "180", actionSeconds: "900" };
test("unsigned plan requires explicit Sepolia, supported seats, bounded nonzero policies", () => {
  assert.equal(readPlanConfig(config).chainId, 421614);
  assert.equal(readPlanConfig({...config, seatCount: 4}).seatCount, 4);
  for (const wrong of [{chainId: 31337}, {chainId: 1}, {seatCount: 2}, {epochBlocks: "2"}, {nonce: -1},
    {bandUpperBoundsWei: []}, {bandUpperBoundsWei: ["1"]}, {bandUpperBoundsWei: ["3000000000000000", "1000000000000000"]},
    {fundingSeconds: "0"}, {actionSeconds: "900.5"}, {privateKey: "not-allowed"}]) assert.throws(() => readPlanConfig({...config, ...wrong}));
});
test("Sepolia RPC excludes plaintext, localhost and credential-containing endpoints", () => {
  for (const value of ["http://example.com", "https://localhost", "https://user:secret@example.com", "https://example.com/?key=x"]) assert.throws(() => sepoliaProvider(value));
  assert.ok(sepoliaProvider("https://example.com/rpc"));
});
test("offline plan rejects local-only manifests before reading artifact files", async () => {
  await assert.rejects(createSepoliaPlan({ config, manifest: {setup: "DEV ONLY"}, manifestSha256: "ab".repeat(32), contractsRoot: "/not-read", circuitsRoot: "/not-read" }));
});
