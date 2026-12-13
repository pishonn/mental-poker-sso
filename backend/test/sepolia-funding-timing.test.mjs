import assert from "node:assert/strict";
import { test } from "node:test";
import { createSepoliaFundingTiming } from "../src/sepolia-funding-timing.mjs";

const start = 1_790_000_000_000;
const canonical = new Map();
const provider = { async send(_, [tag]) {
  const block = canonical.get(Number(BigInt(tag)));
  return { ...block, number: tag, timestamp: `0x${block.timestamp.toString(16)}` };
} };
const block = (number, offset, version = 0) => {
  const sample = { number, hash: `0x${(number * 2 + version).toString(16).padStart(64, "0")}`, timestamp: (start + offset) / 1000 };
  canonical.set(number, sample);
  return sample;
};

test("collects one observation per canonical safe advance and retains it through a restart", async () => {
  const timing = createSepoliaFundingTiming(undefined, start);
  const first = block(100, -480_000);
  assert.deepEqual((await timing.observe(provider, first, start)).samples, []);
  assert.deepEqual((await timing.observe(provider, first, start + 12_000)).samples, []);
  const second = block(200, -410_000);
  const saved = await timing.observe(provider, second, start + 24_000);
  assert.equal(saved.samples.length, 1);
  assert.equal(saved.samples[0].duration, 434_000);
  const restarted = createSepoliaFundingTiming(saved, start + 36_000);
  assert.deepEqual((await restarted.observe(provider, second, start + 36_000)).samples, saved.samples);
  const next = block(300, -390_000);
  assert.equal((await restarted.observe(provider, next, start + 48_000)).samples.length, 2);
});

test("skips an advance across an observation gap and removes samples on a safe reorganization", async () => {
  const timing = createSepoliaFundingTiming(undefined, start);
  await timing.observe(provider, block(400, -400_000), start);
  const second = block(450, -300_000);
  assert.equal((await timing.observe(provider, second, start + 12_000)).samples.length, 1);
  timing.disconnected();
  const third = block(500, -200_000);
  assert.equal((await timing.observe(provider, third, start + 90_000)).samples.length, 1);
  block(500, -200_000, 1);
  assert.deepEqual((await timing.observe(provider, block(520, -180_000), start + 102_000)).samples, []);
});
