// Wallet-only admission identity (Keycloak removed 2026-12-01).
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { createAdmissionService } from "../src/admission.mjs";
import { createHandler } from "../src/http.mjs";
import { checkWalletSubject, verifyWalletClaim, walletAdmissionProfile, WALLET_IDENTITY } from "../src/wallet-identity.mjs";

const { Wallet, utils } = createRequire(import.meta.url)("ethers");
const table = "0x" + "11".repeat(20);
const origin = "http://localhost:5173";

function service() {
  return createAdmissionService({
    chainId: 31337, table, issuer: WALLET_IDENTITY, accountKey: Buffer.alloc(32, 7),
    issuerPrivateKey: Wallet.createRandom().privateKey
  });
}

async function call(handler, path, body, authorization) {
  const chunks = [Buffer.from(JSON.stringify(body))];
  const req = {
    url: path, method: "POST",
    headers: { origin, authorization, "content-type": "application/json" },
    iterator: () => chunks.values(), resume() {}
  };
  const res = { headers: {}, destroyed: false, setHeader(k, v) { this.headers[k] = v; }, end(text) { this.body = JSON.parse(text); } };
  await createHandler({ service: handler, verifyBearer: verifyWalletClaim, origins: [origin], checkSubject: checkWalletSubject })(req, res);
  return res;
}

test("verifyWalletClaim accepts only a Bearer wallet address", async () => {
  const w = Wallet.createRandom().address;
  assert.equal(await verifyWalletClaim("Bearer " + w.toLowerCase()), "wallet:" + w);
  for (const bad of [undefined, "", "Bearer", "Bearer 0x123", "Basic " + w, "Bearer " + w + " x", "Bearer 0x" + "0".repeat(40)]) {
    await assert.rejects(verifyWalletClaim(bad), { code: "unauthorized" });
  }
});

test("invalid mixed-case address input receives a client error", async () => {
  // Deliberately invalid checksum; this is not a real wallet or credential.
  const invalid = "0x" + "aB".repeat(20);
  assert.throws(() => utils.getAddress(invalid));
  await assert.rejects(verifyWalletClaim("Bearer " + invalid), { code: "unauthorized" });
  const svc = service();
  try {
    const me = Wallet.createRandom();
    const response = await call(svc, "/v1/wallet/challenge", {
      wallet: invalid, chainId: "31337", epoch: "3", maxWei: "1000000000000000"
    }, "Bearer " + me.address);
    assert.equal(response.statusCode, 400);
  } finally {
    svc.close();
  }
});

test("a wallet obtains an admission tagged with its own wallet and nobody else's", async () => {
  const svc = service();
  const me = Wallet.createRandom();
  const other = Wallet.createRandom();
  const body = { wallet: me.address, chainId: "31337", epoch: "3", maxWei: "1000000000000000" };

  // Claiming another wallet than the one challenged is refused before any challenge is stored.
  const forged = await call(svc, "/v1/wallet/challenge", body, "Bearer " + other.address);
  assert.equal(forged.statusCode, 400);

  const ch = await call(svc, "/v1/wallet/challenge", body, "Bearer " + me.address);
  assert.equal(ch.statusCode, 200);
  const { domain, types, message } = ch.body.typedData;
  const { EIP712Domain, ...rest } = types;
  const sig = await me._signTypedData({ ...domain, chainId: Number(domain.chainId) }, rest, message);

  // Another wallet cannot bind this challenge (different tag; and its signature would not match).
  const stolen = await call(svc, "/v1/wallet/bind", { challengeId: ch.body.challengeId, signature: sig }, "Bearer " + other.address);
  assert.equal(stolen.statusCode, 401);

  const ok = await call(svc, "/v1/wallet/bind", { challengeId: ch.body.challengeId, signature: sig }, "Bearer " + me.address);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.admission.wallet, me.address);
  assert.match(ok.body.admission.accountTag, /^0x[0-9a-f]{64}$/);
  // The issuer's signature covers the admission.
  const recovered = utils.verifyTypedData(
    { name: "MentalPokerAdmission", version: "1", chainId: 31337, verifyingContract: utils.getAddress(table) },
    { Admission: [
      { name: "wallet", type: "address" }, { name: "accountTag", type: "bytes32" }, { name: "epoch", type: "uint64" },
      { name: "maxWei", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "expiresAt", type: "uint64" }
    ] },
    ok.body.admission, ok.body.issuerSig
  );
  assert.equal(recovered, svc.issuerAddress);
  // A wallet signature of the wrong key is refused.
  const ch2 = await call(svc, "/v1/wallet/challenge", body, "Bearer " + me.address);
  const wrong = await other._signTypedData({ ...domain, chainId: 31337 }, rest, ch2.body.typedData.message);
  const refused = await call(svc, "/v1/wallet/bind", { challengeId: ch2.body.challengeId, signature: wrong }, "Bearer " + me.address);
  assert.equal(refused.statusCode, 401);
  svc.close();
});

test("the same wallet always gets the same account tag; different wallets differ", async () => {
  const svc = service();
  const tagOf = async (w) => {
    const body = { wallet: w.address, chainId: "31337", epoch: "1", maxWei: "1000000000000000" };
    const ch = await call(svc, "/v1/wallet/challenge", body, "Bearer " + w.address);
    const { domain, types, message } = ch.body.typedData;
    const { EIP712Domain, ...rest } = types;
    const sig = await w._signTypedData({ ...domain, chainId: Number(domain.chainId) }, rest, message);
    return (await call(svc, "/v1/wallet/bind", { challengeId: ch.body.challengeId, signature: sig }, "Bearer " + w.address)).body.admission.accountTag;
  };
  const a = Wallet.createRandom();
  const b = Wallet.createRandom();
  assert.equal(await tagOf(a), await tagOf(a));
  assert.notEqual(await tagOf(a), await tagOf(b));
  svc.close();
});

test("wallet-only admission runs on the local chain with loopback origins only", () => {
  assert.equal(walletAdmissionProfile({ MP_CHAIN_ID: "31337" }).issuer, WALLET_IDENTITY);
  assert.throws(() => walletAdmissionProfile({ MP_CHAIN_ID: "421614" }));
  assert.throws(() => walletAdmissionProfile({ MP_CHAIN_ID: "31337", MP_ORIGINS: "https://example.com" }));
});
