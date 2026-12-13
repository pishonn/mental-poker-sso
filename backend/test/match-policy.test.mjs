import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { deployLocal } from "../src/deploy-local.mjs";
import { decodeMatchPolicy, maxStakeWei } from "../src/match-policy.mjs";

const { utils } = createRequire(import.meta.url)("ethers");
const encode = (seats, capacity) => utils.defaultAbiCoder.encode(
  ["uint16", "uint8", "uint16", "uint256[]"], [1, seats, capacity, []]
);

test("admission policy supports exactly three or four seats and keeps competing candidates", () => {
  for (let seats = 0; seats <= 255; seats++) {
    if (seats === 3 || seats === 4) {
      for (const capacity of [5, 16, 64]) {
        assert.deepEqual(decodeMatchPolicy(1, encode(seats, capacity), "1"),
          { minimumWei: 1n, maximumWei: maxStakeWei });
      }
    } else {
      assert.throws(() => decodeMatchPolicy(1, encode(seats, 64), "1"), /Table seat count must be 3 or 4/);
    }
  }
});

test("local deploy rejects unsupported input before accessing artifacts or RPC", async () => {
  for (const seatCount of [0, 1, 2, 5, 16, 255, 4.5, "3", null]) {
    await assert.rejects(deployLocal({ seatCount }), /Table seat count must be 3 or 4/);
  }
});
