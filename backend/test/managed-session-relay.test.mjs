import assert from "node:assert/strict";
import { test } from "node:test";
import { managedSessionRelay } from "../src/managed-session-relay.mjs";

const env = { MP_MANAGED_RELAY_URL: "https://signer.example.test", MP_MANAGED_RELAY_ID: "demo", MP_MANAGED_RELAY_TOKEN: "test-token" };
const from = "0x" + "11".repeat(20);
const to = "0x" + "22".repeat(20);
const hash = "0x" + "ab".repeat(32);
const data = "0xfeedbeef";
const route = "/api/v1/relayers/demo";
const offer = { to, data, gasLimit: 350_000, fee: 40_000_000, key: "match-opening" };
const profile = { network: "arbitrum-sepolia", network_type: "evm", address: from };
const json = (data) => Response.json({ success: true, data });

test("the managed signer uses HTTPS bearer auth, submits only the signed call and polls until a hash is available", async () => {
  const seen = [];
  const signer = await managedSessionRelay({ env, chainId: 421614, async fetchApi(url, init) {
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer test-token");
    const path = new URL(url).pathname;
    seen.push([init.method, path]);
    if (path === route) return json(profile);
    if (init.method === "POST") {
      assert.equal(init.headers["Idempotency-Key"], offer.key);
      assert.deepEqual(JSON.parse(init.body), { to, data, value: 0, gas_limit: 350_000, max_fee_per_gas: 40_000_000, max_priority_fee_per_gas: 0 });
      return json({ id: "tx-1", from, to, data, status: "pending", hash: null });
    }
    return json({ id: "tx-1", from, to, data, status: "sent", hash });
  } });
  assert.equal(signer.address, from);
  assert.equal(await signer.send(offer), hash);
  assert.deepEqual(seen, [["GET", route], ["POST", route + "/transactions"], ["GET", route + "/transactions/tx-1"]]);
});

test("wrong-chain relayers and substituted transaction data are rejected", async () => {
  await assert.rejects(managedSessionRelay({ env, chainId: 421614, fetchApi: async () => json({ ...profile, network: "arbitrum-one" }) }), /Arbitrum Sepolia/);
  const signer = await managedSessionRelay({ env, chainId: 421614, fetchApi: async (url) => (
    new URL(url).pathname === route ? json(profile) : json({ id: "tx-2", from, to, data: "0x0000", hash })
  ) });
  await assert.rejects(signer.send(offer), /different transaction/);
});

test("a lost submission response retries the same request body and idempotency key", async () => {
  let posted;
  const signer = await managedSessionRelay({ env, chainId: 421614, async fetchApi(url, init) {
    if (new URL(url).pathname === route) return json(profile);
    const request = { body: init.body, key: init.headers["Idempotency-Key"] };
    if (!posted) { posted = request; throw new Error("Lost acknowledgement"); }
    assert.deepEqual(request, posted);
    return json({ id: "tx-3", from, to, data, status: "sent", hash });
  } });
  await assert.rejects(signer.send(offer), /Lost acknowledgement/);
  assert.equal(await signer.send({ ...offer, fee: 41_000_000 }), hash);
});
