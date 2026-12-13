import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { measureAnvilScenario, measureDeploymentGas, normalHandBenchmark, waitForAnvilReceipt } from "./anvil-gas.mjs";

const { providers, utils } = createRequire(import.meta.url)("ethers");
const formatter = new providers.Formatter();

test("Anvil gas collection accepts checksummed RPC addresses for a lower-case deployment", async () => {
  const address = "0x52908400098527886e0f7030069857d2e4169ee7";
  const checksummed = utils.getAddress(address);
  const otherAddress = "0x0000000000000000000000000000000000000001";
  const abi = new utils.Interface([
    "function joinQueue((address,bytes32,uint64,uint256,bytes32,uint64),bytes)",
    "function finalizeMatch(uint64)",
    "function fundMatch(bytes32)",
    "function registerKey(bytes32,uint32,uint256[2],bytes)",
    "function withdraw()",
    "event ProtocolAborted(bytes32 indexed matchId,uint32 indexed handId,uint8 reason,address[] violators)"
  ]);
  const blockNumber = 2;
  const blockHash = utils.id("unit-test block");
  const matchId = utils.id("unit-test match");
  const aborted = abi.encodeEventLog(abi.getEvent("ProtocolAborted"), [matchId, 0, 1, [otherAddress]]);
  const calls = [
    "joinQueue", "joinQueue", "joinQueue", "finalizeMatch", "fundMatch", "fundMatch", "fundMatch",
    "registerKey", "registerKey", "withdraw", "withdraw"
  ];
  // These synthetic rows exercise receipt decoding only. They carry no proof inputs.
  const transactions = calls.map((name, index) => ({
    to: checksummed,
    from: otherAddress,
    hash: utils.id(`unit-test transaction ${index}`),
    input: abi.getSighash(name),
    blockHash,
    blockNumber,
    transactionIndex: index,
    nonce: index,
    gas: "0x5208",
    value: "0x0"
  }));
  const logsByCall = new Map([
    [7, [{ address: otherAddress, ...aborted }]],
    [8, [{ address: checksummed, ...aborted }]]
  ]);
  const receipts = new Map(transactions.map(({ hash }, index) => [hash, {
    status: 1,
    blockHash,
    blockNumber,
    from: otherAddress,
    to: checksummed,
    transactionHash: hash,
    transactionIndex: index,
    gasUsed: "0x5208",
    cumulativeGasUsed: utils.hexValue(21_000 * (index + 1)),
    logs: (logsByCall.get(index) ?? []).map((log, logIndex) => ({
      ...log, transactionHash: hash, transactionIndex: index, blockHash, blockNumber, logIndex
    }))
  }]));
  const table = {
    address,
    interface: abi,
    provider: {
      formatter,
      async send(method, [value, includeTransactions]) {
        if (method === "eth_getTransactionReceipt") return receipts.get(value);
        assert.equal(method, "eth_getBlockByNumber");
        assert.equal(includeTransactions, true);
        const height = Number(value);
        const rows = height === blockNumber
          ? [...transactions, { ...transactions[0], to: null }, { ...transactions[0], to: otherAddress }]
          : [];
        return {
          number: height, hash: blockHash, parentHash: utils.id("unit-test parent"), timestamp: 1,
          difficulty: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x38658", extraData: "0x", transactions: rows
        };
      }
    }
  };

  assert.notEqual(checksummed, address);
  const result = await measureAnvilScenario(table, 1, blockNumber, "invalidProof", 2);
  assert.equal(result.gasUsed, 231_000);
  assert.equal(result.calldataBytes, 44);
  assert.equal(result.transactions[7].operation, "registerKey");
  assert.equal(result.transactions[8].operation, "invalidKeyProof");
  assert.equal(result.transactions[8].from, otherAddress);
  assert.deepEqual(result.totals.withdraw, { count: 2, gasUsed: 42_000, calldataBytes: 8 });

  receipts.delete(transactions[0].hash);
  await assert.rejects(measureAnvilScenario(table, 1, blockNumber, "invalidProof", 2), /Missing Anvil scenario receipt/);
});

test("a missing Anvil receipt stops polling when the wait is aborted", async () => {
  const hash = utils.id("unit-test pending transaction");
  const controller = new AbortController();
  let polls = 0;
  const provider = {
    async send(method, params) {
      assert.equal(method, "eth_getTransactionReceipt");
      assert.deepEqual(params, [hash]);
      polls++;
      setImmediate(() => controller.abort());
      return null;
    }
  };
  await assert.rejects(waitForAnvilReceipt(provider, hash, controller.signal), { name: "AbortError" });
  assert.equal(polls, 1);
});

test("CREATE evidence binds each release role to its mined transaction and runtime identity", async () => {
  const address = (index) => utils.getAddress(utils.hexZeroPad(utils.hexlify(index), 20));
  const from = address(1);
  const dependency = address(2);
  const table = address(3);
  const blocks = [dependency, table].map((_, index) => ({
    number: index + 1,
    hash: utils.id(`unit-test deployment block ${index}`),
    transactions: [{ hash: utils.id(`unit-test CREATE ${index}`), from, to: null }]
  }));
  const [dependencyBlock, tableBlock] = blocks;
  const receipts = new Map(blocks.map(({ number, hash, transactions: [tx] }, index) => [tx.hash, {
    transactionHash: tx.hash, blockNumber: number, blockHash: hash, from, to: null, status: 1,
    contractAddress: [dependency, table][index], gasUsed: formatter.bigNumber(100_000 * number)
  }]));
  const provider = {
    getBlockWithTransactions: async (height) => blocks[height - 1],
    getTransactionReceipt: async (hash) => receipts.get(hash)
  };
  const release = {
    table, deploymentBlock: 2, deploymentBlockHash: tableBlock.hash, tableRuntimeKeccak256: utils.id("table runtime"),
    dependencies: { hash2: { address: dependency, runtimeKeccak256: utils.id("hash2 runtime") } }
  };
  const result = await measureDeploymentGas(provider, release);
  assert.deepEqual(result, {
    gasUsed: 300_000,
    transactions: [{
      role: "hash2", address: dependency, runtimeKeccak256: release.dependencies.hash2.runtimeKeccak256,
      hash: dependencyBlock.transactions[0].hash, blockNumber: 1, blockHash: dependencyBlock.hash, gasUsed: 100_000
    }, {
      role: "table", address: table, runtimeKeccak256: release.tableRuntimeKeccak256,
      hash: tableBlock.transactions[0].hash, blockNumber: 2, blockHash: tableBlock.hash, gasUsed: 200_000
    }]
  });

  const tableReceipt = receipts.get(tableBlock.transactions[0].hash);
  tableReceipt.from = address(4);
  await assert.rejects(measureDeploymentGas(provider, release), { code: "ERR_ASSERTION" });
  tableReceipt.from = from;
  tableReceipt.contractAddress = address(4);
  await assert.rejects(measureDeploymentGas(provider, release), /Missing CREATE receipts/);
});

test("benchmark uses actual sender identities, including distinct non-player senders", () => {
  const wallet = (index) => utils.getAddress(utils.hexZeroPad(utils.hexlify(index), 20));
  const seats = [wallet(1), wallet(2), wallet(3), wallet(4)];
  const spectator = wallet(5);
  const operations = [
    "joinQueue", "finalizeMatch", "fundMatch", "registerKey", "submitShuffle", "holeShares", "act",
    "flopShares", "turnShares", "riverShares", "reveal", "settle", "withdraw"
  ];
  const transactions = operations.map((operation, index) => ({
    operation, from: seats[index % seats.length], hash: utils.id(operation), gasUsed: 21_000, calldataBytes: 4
  }));
  transactions[1].from = wallet(6);
  transactions[11].from = spectator;
  const result = normalHandBenchmark({
    chainId: 31337, seats, spectator, gas: { transactions }, deployment: { gasUsed: 99_000 },
    runtimeBytes: 500, proofMs: 100, rss: { peakBytes: 10_000, method: "unit-test fixture" }
  });
  assert.equal(result.deploymentGas, 99_000);
  assert.equal(result.txs.length, transactions.length);
  assert.deepEqual(result.txs[1], {
    hash: utils.id("finalizeMatch"), phase: "match", payer: "other-0", gasUsed: 21_000, calldataBytes: 4
  });
  assert.equal(result.txs[3].payer, "seat-3");
  assert.equal(result.txs[11].payer, "spectator");
});
