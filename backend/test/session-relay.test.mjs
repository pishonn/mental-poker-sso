import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { configuredSessionRelay } from "../src/session-relay.mjs";

const { Wallet, providers, utils } = createRequire(import.meta.url)("ethers");
const chainId = 421614;
const table = "0x0000000000000000000000000000000000000010";
const relay = "0x0000000000000000000000000000000000000020";
const issuer = "0x0000000000000000000000000000000000000030";
const signer = Wallet.createRandom();
const runtime = "0x6000";
const gasCap = utils.parseEther("0.001");
const hash = utils.id("offline Sepolia test transaction");
const abi = new utils.Interface([
  "function sessionRelay() view returns (address)",
  "function issuer() view returns (address)",
  "function gasBudgetPerPlayer() view returns (uint128)",
  "function openBudgetMatch(address table,bytes32 proposalId,address[] players,uint256[] maxWeis,uint64 expiresAt,uint128 gasCap,address[] keys,bytes[] consents,bytes issuerSignature) returns (bytes32)"
]);
const matchId = utils.id("local budget match");

class OfflineSepolia extends providers.StaticJsonRpcProvider {
  constructor(balance = "0x1000000000000000") {
    super(undefined, chainId);
    this.balance = balance;
  }

  async send(method, params) {
    switch (method) {
      case "eth_chainId": return utils.hexValue(chainId);
      case "eth_getCode":
        assert.equal(params[0], relay);
        return runtime;
      case "eth_getBalance":
        assert.equal(params[0].toLowerCase(), signer.address.toLowerCase());
        return this.balance;
      case "eth_gasPrice": return "0x1312d00";
      case "eth_getTransactionCount": return "0x0";
      case "eth_estimateGas": return "0x493e0";
      case "eth_call": {
        const tx = params[0];
        const fn = abi.getFunction(tx.data.slice(0, 10)).name;
        const values = { sessionRelay: relay, issuer, gasBudgetPerPlayer: gasCap, openBudgetMatch: matchId };
        assert.equal(tx.to.toLowerCase(), fn === "sessionRelay" || fn === "issuer" ? table : relay);
        return abi.encodeFunctionResult(fn, [values[fn]]);
      }
      default: throw new Error("Unexpected offline RPC: " + method);
    }
  }

  async sendTransaction(serialized) {
    this.sent = utils.parseTransaction(serialized);
    return { hash, wait: () => this.waitForTransaction() };
  }

  async waitForTransaction() {
    return { status: 1 };
  }
}

const offlineSession = (provider) => configuredSessionRelay({
  provider, chainId, table, expected: { address: relay, runtimeKeccak256: utils.keccak256(runtime) },
  env: { MP_SESSION_RELAY_PRIVATE_KEY: signer.privateKey }
});

test("a gas-budget Sepolia table opens a match with the local relay and no managed service", async () => {
  const provider = new OfflineSepolia();
  const session = await offlineSession(provider);
  assert.equal(session.gasCap, gasCap.toBigInt());
  const proposalId = utils.id("three local players");
  const wallets = [1, 2, 3].map(n => utils.getAddress(utils.hexZeroPad(utils.hexlify(n), 20)));
  assert.equal(await session.openMatch({
    proposalId, wallets, maxWeis: wallets.map(() => gasCap.toString()), expiresAt: 1_800_000_000,
    gasCap: gasCap.toString(), sessionKeys: wallets, approvals: wallets.map(() => "0x"), issuerSignature: "0x"
  }), hash);
  assert.equal(provider.sent.chainId, chainId);
  assert.equal(provider.sent.from, signer.address);
  assert.equal(provider.sent.to, relay);
  const call = abi.parseTransaction(provider.sent);
  assert.equal(call.name, "openBudgetMatch");
  assert.equal(call.args.table, table);
  assert.equal(call.args.proposalId, proposalId);
  assert.ok(call.args.gasCap.eq(gasCap));
});

test("a local Sepolia relay reports an unfunded test wallet during startup", async () => {
  await assert.rejects(offlineSession(new OfflineSepolia("0x0")), { code: "local_relayer_unfunded" });
});

test("a cached relay submission is retried when the block it was mined in no longer exists", async () => {
  class ReorganizedSepolia extends OfflineSepolia {
    sends = 0;
    async send(method, params) {
      if (method === "eth_getBlockByNumber") {
        assert.deepEqual(params, ["0x65", false]);
        return null;
      }
      return super.send(method, params);
    }
    async sendTransaction(serialized) {
      await super.sendTransaction(serialized);
      return { hash: utils.id("branch " + ++this.sends), wait: () => this.waitForTransaction() };
    }
    async waitForTransaction() {
      return { status: 1, blockNumber: 101, blockHash: utils.id("discarded block") };
    }
  }
  const provider = new ReorganizedSepolia();
  const session = await offlineSession(provider);
  const wallets = [1, 2, 3].map(index => utils.getAddress(utils.hexZeroPad(utils.hexlify(index), 20)));
  const args = { proposalId: utils.id("reorg replay"), wallets, maxWeis: wallets.map(() => gasCap.toString()),
    expiresAt: 1_800_000_000, gasCap: gasCap.toString(), sessionKeys: wallets,
    approvals: wallets.map(() => "0x"), issuerSignature: "0x" };
  const first = await session.openMatch(args);
  const second = await session.openMatch(args);
  assert.notEqual(first, second);
  assert.equal(provider.sends, 2);
});

test("the third showdown vote starts registration and the server retries without a browser request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const wallets = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()];
  const roster = wallets.map(wallet => wallet.address);
  const checkpoint = "0x" + "12".repeat(960);
  const digest = utils.keccak256(checkpoint);
  const zero = utils.hexZeroPad("0x00", 32);
  const blockHash = utils.id("canonical block");
  const showdownAbi = new utils.Interface([
    "function showdownLockVersion() view returns (uint8)",
    "function seriesVersion() view returns (uint8)",
    "function getMatch(bytes32) view returns (tuple(uint8 status,uint16 rulesId,uint8 policyId,uint8 seatCount,uint64 epoch,uint256 stakeWei,address[] seats,uint16 fundedMask,uint32 handId,uint8 phase,uint32 seq,uint64 deadline,uint16 pendingMask,uint16 foldedMask))",
    "function sessionKey(address,bytes32,address) view returns (address)",
    "function showdownState(bytes32) view returns (bytes32 checkpoint,uint64 availableAt)",
    "function certifyShowdown(address,bytes32,bytes,bytes[3])"
  ]);

  class ShowdownSepolia extends OfflineSepolia {
    attempts = 0;
    available = false;
    transaction = undefined;
    receipt = null;
    registered = false;
    safe = false;

    async send(method, params) {
      if (method === "eth_getTransactionReceipt") return this.receipt;
      if (method === "eth_getTransactionByHash") return this.transaction ?? null;
      if (method === "eth_getBlockByNumber") return { number: "0x65", hash: blockHash };
      if (method === "eth_call") {
        const [tx, block] = params;
        const fragment = Object.values(showdownAbi.functions).find(fn => showdownAbi.getSighash(fn) === tx.data.slice(0, 10));
        if (fragment) {
          if (fragment.name === "sessionKey") {
            const [, , player] = showdownAbi.decodeFunctionData(fragment, tx.data);
            return showdownAbi.encodeFunctionResult(fragment, [player]);
          }
          const values = {
            showdownLockVersion: [1], seriesVersion: [0],
            getMatch: [[2, 1, 2, 3, 4, gasCap, roster, 7, 1, 5, 2, 2_000_000_000, 7, 0]],
            showdownState: [this.registered && (block === "latest" || this.safe) ? digest : zero, 0],
            certifyShowdown: []
          };
          return showdownAbi.encodeFunctionResult(fragment, values[fragment.name]);
        }
      }
      return super.send(method, params);
    }

    async sendTransaction(serialized) {
      ++this.attempts;
      if (!this.available) throw new Error("RPC unavailable");
      const tx = utils.parseTransaction(serialized);
      const call = showdownAbi.parseTransaction(tx);
      assert.equal(call.name, "certifyShowdown");
      assert.equal(call.args[1], matchId);
      assert.equal(call.args[2], checkpoint);
      this.transaction = { hash: utils.id("showdown attempt " + this.attempts), blockHash: null };
      return { ...this.transaction, wait: () => this.waitForTransaction() };
    }

    async waitForTransaction() { return null; }
  }

  const provider = new ShowdownSepolia();
  const session = await offlineSession(provider);
  t.after(() => session.close());
  const domain = { name: "MentalPokerSession", version: "1", chainId, verifyingContract: relay };
  const types = { LockShowdown: [{ name: "table", type: "address" }, { name: "matchId", type: "bytes32" }, { name: "checkpoint", type: "bytes32" }] };
  const votes = await Promise.all(wallets.map(async wallet => ({
    matchId, checkpoint, player: wallet.address, signature: await wallet._signTypedData(domain, types, { table, matchId, checkpoint: digest })
  })));
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const tick = async ms => { t.mock.timers.tick(ms); await flush(); };
  for (const vote of votes.slice(0, 2)) assert.deepEqual(await session.voteShowdown(vote), { signatures: null });
  assert.equal(provider.attempts, 0);
  assert.deepEqual(await session.voteShowdown(votes[2]), { signatures: votes.map(vote => vote.signature) });
  await flush();
  assert.equal(provider.attempts, 1, "first automatic attempt failed before a transaction was sent");

  provider.available = true;
  await tick(4_000);
  assert.equal(provider.attempts, 2);
  await tick(100_000);
  assert.equal(provider.attempts, 2, "a transaction still in the mempool must not be duplicated");

  provider.transaction = undefined;
  await tick(4_000);
  assert.equal(provider.attempts, 3, "a dropped transaction must be retried automatically");

  provider.registered = true;
  await tick(4_000);
  assert.equal(provider.attempts, 3);
  provider.registered = false;
  provider.receipt = { status: "0x1", blockNumber: "0x64", blockHash: utils.id("discarded block") };
  await tick(12_000);
  assert.equal(provider.attempts, 4, "a registration lost to a rollback must be submitted again");

  provider.registered = provider.safe = true;
  await tick(4_000);
  provider.registered = false;
  await tick(12_000);
  assert.equal(provider.attempts, 4, "the retry loop should stop after safe confirmation");
});
