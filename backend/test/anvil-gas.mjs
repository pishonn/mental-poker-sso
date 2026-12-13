import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { brotliCompressSync, constants } from "node:zlib";

const sharedCounts = { joinQueue: 3, finalizeMatch: 1, fundMatch: 3 };
const scenarioCounts = {
  showdown: {
    ...sharedCounts, registerKey: 3, submitShuffle: 3, holeShares: 3,
    act: 3, flopShares: 3, turnShares: 3, riverShares: 3, reveal: 2, settle: 1
  },
  invalidProof: { ...sharedCounts, registerKey: 1, invalidKeyProof: 1 },
  timeout: { ...sharedCounts, registerKey: 2, claimTimeout: 1 }
};

function operation(abi, tableAddress, tx, receipt, seatCount) {
  const { name } = abi.getFunction(tx.data.slice(0, 10));
  const findLog = (event) => {
    const topic = abi.getEventTopic(event);
    return receipt.logs.find((log) => log.address.toLowerCase() === tableAddress && log.topics[0] === topic);
  };

  if (name === "registerKey" && findLog("ProtocolAborted")) return "invalidKeyProof";
  if (name !== "postShares") return name;
  const shares = findLog("SharesPosted");
  assert.ok(shares);
  const { indices } = abi.parseLog(shares).args;
  const boardStart = 2 * seatCount;
  if (indices.length === boardStart - 2 && indices.every((index) => index < boardStart)) return "holeShares";
  if (indices.length === 3) {
    assert.deepEqual([...indices].sort((a, b) => a - b), [boardStart, boardStart + 1, boardStart + 2]);
    return "flopShares";
  }
  assert.equal(indices.length, 1);
  assert.ok(indices[0] === boardStart + 3 || indices[0] === boardStart + 4);
  return indices[0] === boardStart + 3 ? "turnShares" : "riverShares";
}

async function readAnvilReceipt(provider, hash) {
  const raw = await provider.send("eth_getTransactionReceipt", [hash]);
  if (!raw?.blockHash) return null;
  const receipt = provider.formatter.receipt(raw);
  assert.equal(receipt.transactionHash, hash);
  return receipt;
}

export async function waitForAnvilReceipt(provider, hash, signal) {
  // Ethers v5 contract wait() drops the timeout and can keep polling on a missing receipt.
  for (;;) {
    signal.throwIfAborted();
    const receipt = await readAnvilReceipt(provider, hash);
    signal.throwIfAborted();
    if (receipt) return receipt;
    await delay(200, undefined, { signal });
  }
}

export async function measureAnvilScenario(table, firstBlock, lastBlock, scenario, withdrawals, seatCount = 3, signal) {
  const { provider } = table;
  // Vite emits lower-case addresses, while ethers returns checksummed RPC addresses.
  const tableAddress = table.address.toLowerCase();
  const txs = [];
  for (let height = firstBlock; height <= lastBlock; height++) {
    signal?.throwIfAborted();
    // This range has already been mined. Fail on missing history instead of polling it.
    const raw = await provider.send("eth_getBlockByNumber", ["0x" + height.toString(16), true]);
    assert.ok(raw, "Missing Anvil scenario block");
    const block = provider.formatter.blockWithTransactions(raw);
    assert.equal(block.number, height);
    for (const tx of block.transactions.filter((tx) => tx.to?.toLowerCase() === tableAddress)) {
      assert.equal(tx.blockNumber, height);
      assert.equal(tx.blockHash, block.hash);
      txs.push(tx);
    }
  }

  const totals = {};
  signal?.throwIfAborted();
  const transactions = await Promise.all(txs.map(async (tx) => {
    const receipt = await readAnvilReceipt(provider, tx.hash);
    assert.ok(receipt, "Missing Anvil scenario receipt");
    assert.equal(receipt.status, 1);
    assert.equal(receipt.blockHash, tx.blockHash);
    assert.equal(receipt.transactionHash, tx.hash);
    assert.equal(receipt.from.toLowerCase(), tx.from.toLowerCase());
    assert.equal(receipt.to.toLowerCase(), tableAddress);
    assert.equal(receipt.blockNumber, tx.blockNumber);
    assert.match(tx.data, /^0x(?:[0-9a-f]{2}){4,}$/i);
    assert.ok(receipt.gasUsed.gt(0));
    return {
      operation: operation(table.interface, tableAddress, tx, receipt, seatCount),
      hash: receipt.transactionHash,
      from: tx.from,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed.toNumber(),
      calldataBytes: (tx.data.length - 2) / 2
    };
  }));
  signal?.throwIfAborted();
  for (const row of transactions) {
    const total = totals[row.operation] ??= { count: 0, gasUsed: 0, calldataBytes: 0 };
    total.count++;
    total.gasUsed += row.gasUsed;
    total.calldataBytes += row.calldataBytes;
  }
  const counts = Object.fromEntries(Object.entries(totals).map(([name, row]) => [name, row.count]));
  const expected = scenario === "capacityShowdown"
    ? { joinQueue: seatCount, finalizeMatch: 1, fundMatch: seatCount, registerKey: seatCount, submitShuffle: seatCount,
      holeShares: seatCount, act: seatCount, flopShares: seatCount, turnShares: seatCount,
      riverShares: seatCount, reveal: seatCount, settle: 1 }
    : scenarioCounts[scenario];
  assert.ok(expected);
  assert.deepEqual(counts, { ...expected, withdraw: withdrawals });
  return {
    scenario, firstBlock, lastBlock,
    gasUsed: transactions.reduce((sum, row) => sum + row.gasUsed, 0),
    calldataBytes: transactions.reduce((sum, row) => sum + row.calldataBytes, 0),
    totals, transactions
  };
}

export async function measureDeploymentGas(provider, release) {
  const identities = {
    table: { address: release.table, runtimeKeccak256: release.tableRuntimeKeccak256 },
    ...release.dependencies
  };
  const targets = new Map(Object.entries(identities).map(([role, identity]) => [
    identity.address.toLowerCase(), { role, runtimeKeccak256: identity.runtimeKeccak256 }
  ]));
  const transactions = [];
  for (let height = 1; height <= release.deploymentBlock; height++) {
    const block = await provider.getBlockWithTransactions(height);
    assert.equal(block.number, height);
    for (const tx of block.transactions) {
      if (tx.to !== null) continue;
      const receipt = await provider.getTransactionReceipt(tx.hash);
      const address = receipt.contractAddress?.toLowerCase();
      const identity = targets.get(address);
      if (!identity) continue;
      assert.equal(receipt.status, 1);
      assert.equal(receipt.blockHash, block.hash);
      assert.equal(receipt.blockNumber, height);
      assert.equal(receipt.transactionHash, tx.hash);
      assert.equal(receipt.to, null);
      assert.equal(receipt.from.toLowerCase(), tx.from.toLowerCase());
      assert.ok(receipt.gasUsed.gt(0));
      if (identity.role === "table") {
        assert.equal(height, release.deploymentBlock);
        assert.equal(block.hash, release.deploymentBlockHash);
      }
      targets.delete(address);
      transactions.push({
        ...identity, address, hash: receipt.transactionHash, blockNumber: height,
        blockHash: receipt.blockHash, gasUsed: receipt.gasUsed.toNumber()
      });
    }
  }
  assert.equal(targets.size, 0, "Missing CREATE receipts");
  return { gasUsed: transactions.reduce((sum, tx) => sum + tx.gasUsed, 0), transactions };
}

const scenarioSpecs = {
  3: {
    description: "Three seats play one 52-card hand through river, showdown, public settlement and all credited withdrawals.",
    bettingPlan: "Preflop seat 1 folds, seat 2 opens all-in for C and seat 0 calls. All seats provide all board shares. Seats 0 and 2 show."
  },
  4: {
    description: "Four seats play one 52-card hand through river, showdown, public settlement and all credited withdrawals.",
    bettingPlan: "Preflop seat 1 opens all-in for C, then seats 2, 3 and 0 call in order. All seats provide all board shares and show."
  }
};
const phases = {
  joinQueue: "match", finalizeMatch: "match", fundMatch: "deposit", registerKey: "key",
  submitShuffle: "shuffle", holeShares: "hole", act: "bet", flopShares: "flop",
  turnShares: "turn", riverShares: "river", reveal: "showdown", settle: "settle", withdraw: "withdraw"
};

export function normalHandBenchmark({ chainId, seats, spectator, gas, deployment, runtimeBytes, proofMs, rss }) {
  assert.equal(chainId, 31337);
  const scenarioSpec = scenarioSpecs[seats.length];
  assert.ok(scenarioSpec && Number.isSafeInteger(proofMs) && proofMs > 0 && rss.peakBytes > 0);
  const payers = new Map(seats.map((wallet, seat) => [wallet.toLowerCase(), "seat-" + seat]));
  assert.ok(!payers.has(spectator.toLowerCase()));
  payers.set(spectator.toLowerCase(), "spectator");
  let nonPlayer = 0;
  const txs = gas.transactions.map(({ operation, from, hash, gasUsed, calldataBytes }) => {
    const phase = phases[operation];
    assert.ok(phase, "Unexpected normal hand operation");
    const sender = from.toLowerCase();
    if (!payers.has(sender)) payers.set(sender, "other-" + nonPlayer++);
    return { hash, phase, payer: payers.get(sender), gasUsed, calldataBytes };
  });
  assert.equal(new Set(txs.map(({ hash }) => hash)).size, txs.length);
  assert.deepEqual(new Set(txs.map(({ phase }) => phase)), new Set(Object.values(phases)));
  return {
    chainId, seats: seats.length, scenario: "normal-showdown-v1", scenarioSpec,
    deploymentGas: deployment.gasUsed, runtimeBytes, proofMs,
    browserPeakRssBytes: rss.peakBytes, browserRssMethod: rss.method, txs
  };
}

export async function measureShuffleCalldata(provider, gas, signal) {
  const rows = gas.transactions.filter(({ operation }) => operation === "submitShuffle");
  signal?.throwIfAborted();
  const measurements = await Promise.all(rows.map(async ({ hash, blockNumber, gasUsed, calldataBytes }) => {
    const tx = await provider.send("eth_getTransactionByHash", [hash]);
    assert.equal(tx?.hash, hash);
    assert.equal(Number(tx.blockNumber), blockNumber);
    const input = provider.formatter.data(tx.input, true);
    const bytes = Buffer.from(input.slice(2), "hex");
    assert.equal(bytes.length, calldataBytes);
    // A reproducible per-transaction compression proxy. Nitro prices batch data.
    const compressed = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 0 } });
    return { gasUsed, calldataBytes, brotliQuality0Bytes: compressed.length };
  }));
  signal?.throwIfAborted();
  return measurements;
}
