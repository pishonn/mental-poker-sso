import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import { finalizationAction, makeFinalizationScan, makeFinalizationSender } from "../src/table-finalizer.mjs";

const first = ethers.utils.id("earlier match");
const second = ethers.utils.id("later match");
const expiry = { status: 2, phase: 2, seq: 6, deadline: 100, pendingMask: 3 };

test("uses the table deadline and handles settle, cancel, fold and forfeiture separately", () => {
  assert.equal(finalizationAction(expiry, 99), undefined);
  assert.deepEqual(finalizationAction(expiry, 100), { kind: "abort", method: "claimTimeout", sequence: 6, deadline: 100, pendingMask: 3 });
  assert.equal(finalizationAction({ ...expiry, status: 1 }, 100).kind, "cancel-funding");
  assert.equal(finalizationAction({ ...expiry, phase: 3 }, 100).kind, "fold");
  assert.equal(finalizationAction({ ...expiry, phase: 6, deadline: 0 }, 100).method, "settle");
  assert.equal(finalizationAction({ ...expiry, status: 4 }, 101), undefined);
});

test("discovers overdue matches and rereads their list after the scanned block changes", async () => {
  let head = { number: 10, hash: ethers.utils.id("old head"), timestamp: 100 };
  let id = first;
  const ranges = [];
  const provider = { getBlock: async () => head };
  const table = {
    filters: { MatchFormed: () => ({}) },
    async queryFilter(filter, from, to) {
      ranges.push([from, to]);
      return [{ args: { matchId: id } }];
    },
    getMatch: async () => expiry
  };
  const scan = makeFinalizationScan({ table, provider, deploymentBlock: 3 });
  assert.equal((await scan()).due[0].matchId, first);
  await scan();
  assert.deepEqual(ranges, [[3, 10]]);
  head = { ...head, hash: ethers.utils.id("replacement head") };
  id = second;
  assert.deepEqual((await scan()).due.map((action) => action.matchId), [second]);
  assert.deepEqual(ranges, [[3, 10], [3, 10]]);
});

test("ignores a changed duty and retries the same signed transaction if the RPC reply is lost", async () => {
  const wallet = ethers.Wallet.createRandom();
  const tableAddress = "0x1111111111111111111111111111111111111111";
  const sent = [];
  let current = { ...expiry, seq: 7 };
  let receipt;
  const provider = {
    getBlock: async () => ({ number: 1, timestamp: 100, baseFeePerGas: ethers.BigNumber.from(100) }),
    estimateGas: async () => ethers.BigNumber.from(50000),
    getGasPrice: async () => ethers.BigNumber.from(101),
    getTransactionCount: async () => 0,
    getTransaction: async () => null,
    getTransactionReceipt: async () => receipt,
    async sendTransaction(raw) {
      sent.push(raw);
      if (sent.length === 1) throw new Error("lost response");
    }
  };
  const table = {
    address: tableAddress,
    interface: new ethers.utils.Interface(["function claimTimeout(bytes32)"]),
    getMatch: async () => current
  };
  const due = [{ matchId: first, ...finalizationAction(expiry, 100) }];
  const send = makeFinalizationSender({ table, provider, wallet, chainId: 31337, log: () => {} });
  await send(due);
  assert.equal(sent.length, 0);
  current = expiry;
  await send(due);
  await send(due);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  const tx = ethers.utils.parseTransaction(sent[0]);
  assert.equal(tx.from, wallet.address);
  assert.equal(tx.to, tableAddress);
  assert.equal(tx.nonce, 0);
  receipt = { status: 1 };
  await send([]);
  assert.equal(sent.length, 2);
});
