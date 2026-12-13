import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { assertLocalAnvil, loopbackAnvilProvider } from "./local-release.mjs";

const { Contract, utils } = createRequire(import.meta.url)("ethers");
export const maxStakeWei = (1n << 128n) - 1n;
export const localBandUpperBoundsWei = ["3000000000000000", "9000000000000000", "27000000000000000"];
const policyTypes = ["uint16", "uint8", "uint16", "uint256[]"];

export function isSupportedSeatCount(seats) {
  return seats === 3 || seats === 4;
}

export function decodeMatchPolicy(policyId, encoded, minimum) {
  const [rules, seats, capacity, upperBounds] = utils.defaultAbiCoder.decode(policyTypes, encoded);
  assert.ok(isSupportedSeatCount(seats), "Table seat count must be 3 or 4");
  assert.ok(rules === 1 && capacity >= seats && capacity <= 64);
  assert.ok((policyId === 1 && upperBounds.length === 0) ||
    (policyId === 2 && upperBounds.length > 0 && upperBounds.length <= 64));
  const minimumWei = BigInt(minimum);
  assert.ok(policyId === 1 ? minimumWei === 1n : minimumWei > 0n && minimumWei <= maxStakeWei);
  let upperWei = minimumWei - 1n;
  for (const bound of upperBounds) {
    const next = bound.toBigInt();
    assert.ok(next > upperWei && next <= maxStakeWei);
    upperWei = next;
  }
  return { minimumWei, maximumWei: upperBounds.length === 0 ? maxStakeWei : upperWei };
}

export async function loadLocalMatchPolicy(rpcUrl, table) {
  const provider = loopbackAnvilProvider(rpcUrl);
  await assertLocalAnvil(provider);
  const contract = new Contract(table, [
    "function matchPolicy(uint64) view returns (uint8, bytes)",
    "function minimumMaxWei() view returns (uint256)"
  ], provider);
  const blockTag = await provider.getBlockNumber();
  const [[policyId, encoded], minimum] = await Promise.all([
    contract.matchPolicy(0, { blockTag }), contract.minimumMaxWei({ blockTag })
  ]);
  return decodeMatchPolicy(policyId, encoded, minimum.toString());
}
