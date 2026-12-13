import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { configuredMatchmaking, createMatchmaking } from "../src/matchmaking.mjs";

const { Wallet, providers, utils } = createRequire(import.meta.url)("ethers");
const enrollment = { QueueEnrollment: [
  { name: "wallet", type: "address" }, { name: "maxWei", type: "uint256" },
  { name: "nonce", type: "bytes32" }, { name: "expiresAt", type: "uint64" }
] };
const proposal = { MatchProposal: [
  { name: "proposalId", type: "bytes32" }, { name: "roster", type: "bytes32" }, { name: "expiresAt", type: "uint64" }
] };

test("Sepolia enrollment requires the requested stake and gas budget in a canonical safe block", async (t) => {
  const issuer = Wallet.createRandom();
  const player = Wallet.createRandom();
  const table = Wallet.createRandom().address;
  const chainId = 421614;
  const provider = new providers.StaticJsonRpcProvider(undefined, chainId);
  const safeHash = utils.id("safe funding block");
  const safeNumber = "0x64";
  let safeCredits = 2;
  let canonicalHash = safeHash;
  const abi = new utils.Interface([
    "function backendMatchmaking() pure returns (bool)", "function reservedWallets(address) view returns (bool)",
    "function issuer() view returns (address)", "function currentEpoch() view returns (uint64,uint64,uint64)",
    "function fundingRetryEpoch(address) view returns (uint64)", "function minimumMaxWei() view returns (uint256)",
    "function matchPolicy(uint64) view returns (uint8,bytes)", "function credits(address) view returns (uint256)"
  ]);
  const results = { backendMatchmaking: [true], reservedWallets: [false], issuer: [issuer.address],
    currentEpoch: [1, 2, 3], fundingRetryEpoch: [0], minimumMaxWei: [1],
    matchPolicy: [2, utils.defaultAbiCoder.encode(["uint16", "uint8", "uint16", "uint256[]"], [1, 3, 16, [3, 9]])] };
  provider.send = async (method, [tx, tag]) => {
    if (method === "eth_getBlockByNumber") return { number: safeNumber, hash: tx === "safe" ? safeHash : canonicalHash };
    assert.equal(method, "eth_call");
    const { name } = abi.parseTransaction({ data: tx.data });
    return abi.encodeFunctionResult(name, name === "credits" ? [tag === safeNumber ? safeCredits : 4] : results[name]);
  };
  const api = await configuredMatchmaking({ provider, table, chainId, issuerPrivateKey: issuer.privateKey,
    sessionRelay: { preparation: {}, gasCap: 1n } });
  t.after(() => api.close());
  const domain = { name: "MentalPokerMatch", version: "1", chainId, verifyingContract: table };
  const types = { PrefundedEnrollment: [...enrollment.QueueEnrollment, { name: "gasCap", type: "uint128" }] };
  const message = { wallet: player.address, nonce: utils.id("pending deposit"), maxWei: "2", gasCap: 1,
    expiresAt: Math.floor(Date.now() / 1000) + 3600 };
  const payload = { ...message, signature: await player._signTypedData(domain, types, message) };
  await assert.rejects(api.request("enroll", payload), { code: "collateral_unconfirmed" });
  assert.deepEqual(await api.request("status", payload), { state: "idle" });

  safeCredits = 3;
  canonicalHash = utils.id("replacement block");
  await assert.rejects(api.request("enroll", payload), { code: "validation_node_unavailable" });

  canonicalHash = safeHash;
  assert.deepEqual(await api.request("enroll", payload), { state: "waiting", maxWei: "2" });
});

async function fixture(t, { pickIndex = () => 0, threeWalletDemo = false, preparation, certifiedFunding, openMatch } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mp-queue-test-"));
  const signer = Wallet.createRandom();
  const domain = { name: "MentalPokerMatch", version: "1", chainId: threeWalletDemo ? 421614 : 31337,
    verifyingContract: Wallet.createRandom().address };
  const players = Array.from({ length: 5 }, () => Wallet.createRandom());
  let now = 100_000;
  let used;
  let sequence = 0;
  const options = {
    filename: join(dir, "queue.sqlite"), chainId: domain.chainId, table: domain.verifyingContract, signer,
    policy: { seats: 3, minimumWei: 1n, maximumWei: 9n, bands: [3n, 9n] },
    beforeEnroll: certifiedFunding ? async (wallet, minimum, ticket) => {
      await certifiedFunding.checkTicket(wallet, ticket, minimum + 1n);
      return certifiedFunding.handoff?.(wallet);
    } : async () => {},
    proposalUsed: async (id) => used === id,
    now: () => now,
    threeWalletDemo,
    preparation,
    certifiedFunding,
    openMatch,
    ...((preparation || certifiedFunding) && { gasCap: 1n }),
    pickIndex
  };
  let api = createMatchmaking(options);
  t.after(async () => {
    api.close();
    await rm(dir, { recursive: true, force: true });
  });
  const data = [];
  async function enroll(index, maxWei = "2", serial = "1") {
    const player = players[index];
    const payload = { wallet: player.address, maxWei, nonce: utils.hexZeroPad(utils.hexlify(++sequence), 32),
      expiresAt: now + (preparation || certifiedFunding ? 7100 : 120), ...(certifiedFunding && { ticketNumber: serial }) };
    const types = [...enrollment.QueueEnrollment, { name: "gasCap", type: "uint128" }];
    const type = certifiedFunding ? { CertifiedEnrollment: [...types, { name: "ticketNumber", type: "uint64" }] }
      : preparation ? { PrefundedEnrollment: types } : enrollment;
    data[index] = { ...payload, signature: await player._signTypedData(domain, type,
      { ...payload, ...((preparation || certifiedFunding) && { gasCap: 1 }) }) };
    return api.request("enroll", data[index]);
  }
  function request(action, index, fields = {}) {
    const { wallet, nonce } = data[index];
    return api.request(action, { wallet, nonce, ...fields });
  }
  async function approve(index, offer, signingWallet = players[index]) {
    const { proposalId, expiresAt, wallets, maxWeis } = offer;
    const roster = utils.keccak256(utils.defaultAbiCoder.encode(["address[]", "uint256[]"], [wallets, maxWeis]));
    const message = { proposalId, expiresAt, roster };
    if (preparation || certifiedFunding) {
      const sessionKey = Wallet.createRandom().address;
      const type = { BudgetMatchConsent: [...proposal.MatchProposal, { name: "sessionKey", type: "address" },
        { name: "gasCap", type: "uint128" }] };
      const signature = await signingWallet._signTypedData(domain, type, { ...message, sessionKey, gasCap: 1 });
      return { status: await request("approve-session", index, { proposalId, signature, sessionKey }), message };
    }
    const signature = await signingWallet._signTypedData(domain, proposal, message);
    return { status: await request("approve", index, { proposalId, signature }), message };
  }
  return {
    advance: (time) => { now += time; },
    restart: () => { api.close(); api = createMatchmaking(options); },
    completeOnChain: (id) => { used = id; },
    players, signer, domain, enroll, request, approve,
    status: (index) => request("status", index)
  };
}

test("forms a random group from four same-band candidates after a draw window", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.enroll(0, "1"), { state: "waiting", maxWei: "1" });
  assert.deepEqual(await f.request("status", 0, { nonce: utils.hexZeroPad("0xff", 32) }), { state: "idle" });
  f.advance(2);
  f.restart();
  assert.deepEqual(await f.status(0), { state: "waiting", maxWei: "1" });
  await f.enroll(1, "4");
  await f.enroll(2, "3");
  await f.enroll(3);
  f.advance(4);
  assert.equal((await f.status(2)).state, "waiting");

  // Arrival at a passed cutoff is eligible at the next draw, even when the
  // draw was deferred until a browser polled.
  assert.equal((await f.enroll(4)).state, "waiting");
  f.advance(5);
  assert.equal((await f.status(4)).state, "waiting");
  f.advance(1);
  const offer = await f.status(4);
  assert.equal(offer.state, "offered");
  assert.deepEqual(offer.wallets, [2, 3, 4].map((index) => f.players[index].address));
  assert.equal((await f.status(0)).state, "waiting");
  assert.equal((await f.status(1)).state, "waiting");

  await assert.rejects(f.approve(2, offer, f.players[1]), { code: "invalid_signature" });
  assert.equal((await f.approve(2, offer)).status.state, "approved");
  assert.equal((await f.approve(3, offer)).status.issuerSignature, undefined);
  const { status: ready, message } = await f.approve(4, offer);
  assert.equal(ready.state, "ready");
  assert.equal(utils.verifyTypedData(f.domain, proposal, message, ready.issuerSignature), f.signer.address);
  assert.deepEqual(ready.approvals.map((sig) => utils.verifyTypedData(f.domain, proposal, message, sig)), ready.wallets);
  await assert.rejects(f.request("cancel", 2), { code: "match_already_approved" });
  const complete = { proposalId: offer.proposalId };
  await assert.rejects(f.request("complete", 2, complete), { code: "match_not_confirmed" });
  f.completeOnChain(offer.proposalId);
  assert.deepEqual(await f.request("complete", 2, complete), { state: "idle" });
  assert.equal((await f.status(0)).state, "waiting");
});

test("certifies each funded ticket once and reopens the same match after rollback and restart", async (t) => {
  let anchor = false;
  let active = false;
  let foldedWallet;
  const handoff = { previous: utils.id("previous match"), fold: "0x0102", signature: "0x0304" };
  const attempts = [];
  const f = await fixture(t, {
    threeWalletDemo: true,
    certifiedFunding: {
      async handoff(wallet) { return wallet === foldedWallet ? handoff : undefined; },
      async checkTicket(_wallet, number, minimum) {
        assert.ok(["1", "2"].includes(number));
        assert.equal(minimum, 3n);
        if (!anchor) throw Object.assign(new Error("unsafe deposit"), { code: "collateral_unconfirmed" });
      },
      async state() { return { active, safeActive: false, chainTime: 100_000 }; }
    },
    async openMatch(authorization) { attempts.push(authorization); active = true; }
  });
  await assert.rejects(f.enroll(0), { code: "collateral_unconfirmed" });
  anchor = true;
  foldedWallet = f.players[0].address;
  for (let index = 0; index < 3; index++) await f.enroll(index);
  f.advance(7);
  const offer = await f.status(0);
  assert.equal(offer.state, "offered");
  assert.deepEqual(offer.ticketNumbers, ["1", "1", "1"]);
  assert.equal(offer.handoffs, undefined);
  assert.equal(offer.proposalId, utils.keccak256(utils.defaultAbiCoder.encode(["bytes32", "uint64[3]"], [offer.salt, offer.ticketNumbers])));
  for (let index = 0; index < 2; index++) assert.equal((await f.approve(index, offer)).status.issuerSignature, undefined);
  assert.deepEqual(attempts, []);
  const { status: ready, message } = await f.approve(2, offer);
  assert.equal(ready.state, "ready");
  assert.deepEqual(ready.handoffs, ready.wallets.map((wallet) => wallet === foldedWallet ? handoff : null));
  assert.equal(utils.verifyTypedData(f.domain, proposal, message, ready.issuerSignature), f.signer.address);
  await f.request("open-session", 0, { proposalId: offer.proposalId });
  f.completeOnChain(offer.proposalId);
  assert.deepEqual(await f.request("complete", 0, { proposalId: offer.proposalId }), { state: "idle" });
  active = false;
  f.restart();
  for (let i = 0; i < 20 && attempts.length < 2; i++) await delay(50);
  assert.deepEqual(attempts, [ready, ready]);
  await assert.rejects(f.enroll(0), { code: "ticket_already_assigned" });
  assert.equal((await f.enroll(0, "2", "2")).state, "waiting");
});

test("offers only anchored funding and retains the same launch authorization after a rollback and restart", async (t) => {
  let reserved;
  let confirmed = false;
  let active = false;
  const opened = [];
  const f = await fixture(t, { threeWalletDemo: true, preparation: {
    async state() { return { reserved: Boolean(reserved) && !active, active, safeActive: false,
      safeRoster: confirmed ? reserved.roster : utils.hexZeroPad("0x", 32), chainTime: 100_000 }; },
    async reserve(offer) { reserved = offer; }
  }, async openMatch(authorization) { opened.push(authorization); active = true; } });
  const until = async (check) => {
    for (let i = 0; i < 80; ++i) {
      if (await check()) return;
      await delay(100);
    }
    assert.fail("matchmaking background task did not complete");
  };
  for (let seat = 0; seat < 3; ++seat) await f.enroll(seat);
  f.advance(7);
  assert.equal((await f.status(0)).state, "waiting");
  await until(() => reserved);
  assert.equal((await f.status(0)).state, "waiting");
  confirmed = true;
  let offer;
  await until(async () => (offer = await f.status(0)).state === "offered");
  assert.equal(offer.proposalId, reserved.proposalId);
  for (let seat = 0; seat < 3; ++seat) await f.approve(seat, offer);
  await until(() => opened.length === 1);
  f.completeOnChain(offer.proposalId);
  assert.equal((await f.request("complete", 0, { proposalId: offer.proposalId })).state, "idle");
  active = false;
  f.restart();
  await until(() => opened.length === 2);
  assert.deepEqual(opened[1], opened[0]);
});

test("the Sepolia demo needs three wallets in one band and all three approvals", async (t) => {
  const f = await fixture(t, { threeWalletDemo: true });
  await f.enroll(0);
  await f.enroll(1, "3");
  await f.enroll(2, "4");
  f.advance(6);
  assert.deepEqual(await f.status(0), { state: "waiting", maxWei: "2" });

  assert.equal((await f.enroll(3)).state, "waiting");
  f.advance(5);
  assert.equal((await f.status(3)).state, "waiting");
  f.advance(1);
  const offer = await f.status(0);
  assert.equal(offer.state, "offered");
  assert.deepEqual(new Set(offer.wallets), new Set([0, 1, 3].map((index) => f.players[index].address)));
  assert.equal((await f.status(2)).state, "waiting");
  assert.equal((await f.approve(0, offer)).status.state, "approved");
  assert.equal((await f.approve(1, offer)).status.state, "approved");
  assert.equal((await f.approve(3, offer)).status.state, "ready");
});

test("proposal cancellation and missed approval cool down only the responsible wallet", async (t) => {
  let firstDraw = true;
  const f = await fixture(t, { pickIndex: (limit) => limit === 5 || firstDraw ? limit - 1 : 0 });
  for (let seat = 0; seat < 4; seat++) await f.enroll(seat);
  f.advance(10);
  const first = await f.status(0);
  assert.equal(first.state, "offered");
  assert.equal((await f.approve(1, first)).status.state, "approved");
  assert.equal((await f.status(2)).state, "offered");
  assert.deepEqual(await f.request("cancel", 0), { state: "idle" });
  f.restart();
  await assert.rejects(f.enroll(0, "4"), { code: "offer_cooldown", retryAfter: 30 });
  for (const seat of [1, 2]) {
    const resumed = await f.status(seat);
    assert.equal(resumed.state, "waiting");
    assert.equal(resumed.cancelledProposalId, first.proposalId);
  }
  assert.deepEqual(await f.request("cancel", 2), { state: "idle" });
  assert.equal((await f.enroll(2)).state, "waiting");
  firstDraw = false;

  f.advance(30);
  assert.equal((await f.enroll(0)).state, "waiting");
  await f.status(0);
  f.advance(10);
  const second = await f.status(0);
  assert.equal(second.state, "offered");
  assert.notEqual(second.proposalId, first.proposalId);
  for (const wallet of second.wallets) {
    if (wallet !== f.players[0].address) {
      await f.approve(f.players.findIndex((player) => player.address === wallet), second);
    }
  }
  f.advance(60);
  assert.equal((await f.status(0)).state, "idle");
  await assert.rejects(f.enroll(0), { code: "offer_cooldown", retryAfter: 60 });
  const other = f.players.findIndex((player, index) => index !== 0 && second.wallets.includes(player.address));
  assert.equal((await f.status(other)).state, "waiting");
  await assert.rejects(f.approve(other, second), { code: "proposal_changed" });
});

test("normal cancellation allows immediate re-entry and inactive browsers leave the pool", async (t) => {
  const f = await fixture(t);
  await f.enroll(0);
  const cancelled = await f.request("cancel", 0);
  assert.deepEqual(cancelled, { state: "idle" });
  assert.equal((await f.enroll(0)).state, "waiting");
  f.advance(75);
  assert.equal((await f.status(0)).state, "idle");
  assert.equal((await f.enroll(0)).state, "waiting");
});

test("cancelling from a waiting screen before receiving the offer does not count as an offer cancellation", async (t) => {
  const f = await fixture(t, { pickIndex: (limit) => limit - 1 });
  for (let seat = 0; seat < 4; seat++) await f.enroll(seat);
  f.advance(10);
  assert.equal((await f.status(0)).state, "offered");
  assert.deepEqual(await f.request("cancel", 1), { state: "idle" });
  assert.equal((await f.enroll(1)).state, "waiting");
});
