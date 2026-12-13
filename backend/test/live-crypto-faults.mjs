import assert from "node:assert/strict";

export async function checkWithdrawal(table, wallet, amount, submit) {
  const { provider } = table;
  const before = await provider.getBalance(wallet);
  const filter = table.filters.Withdrawn(wallet);
  const firstBlock = Number(await provider.send("eth_blockNumber", [])) + 1;
  await submit();
  const events = await table.queryFilter(filter, firstBlock);
  assert.equal(events.length, 1);
  assert.ok(events[0].args.amount.eq(amount));
  const receipt = await events[0].getTransactionReceipt();
  assert.equal(receipt.status, 1);
  assert.equal(receipt.from, wallet);
  const fee = receipt.gasUsed.mul(receipt.effectiveGasPrice);
  assert.ok((await provider.getBalance(wallet)).eq(before.add(amount).sub(fee)));
  assert.ok((await table.credits(wallet)).isZero());
}

export async function acceptedDutyArgs(table, match, functionName, event, from) {
  const events = await table.queryFilter(event, match.deploymentBlock);
  const accepted = events.filter(({ args }) => args.seq === from.seq && args[from.actorField] === from.wallet);
  assert.equal(accepted.length, 1);
  const tx = await accepted[0].getTransaction();
  assert.equal(table.interface.parseTransaction(tx).name, functionName);
  return table.interface.decodeFunctionData(functionName, tx.data);
}

export function rejectedShareBatch(accepted, expectedIndices) {
  // Preserve the entire ABI shape. Where possible the first assertion made
  // to the verifier uses an unchanged ciphertext and position from the log.
  const common = expectedIndices.filter((index) => accepted.some((share) => share.index === index));
  const remaining = expectedIndices.filter((index) => !common.includes(index));
  return [...common, ...remaining].map((index, i) => {
    const { ciphertext, share, proof } = accepted.find((entry) => entry.index === index) ?? accepted[i];
    return { index, ciphertext, share, proof };
  });
}

export async function checkCryptoFault(table, match, { seat, phase, reason, functionName, invalidArgs, payouts }) {
  const { provider } = table;
  const { matchId, seats, view } = match;
  const before = await view();
  assert.equal(before.phase, phase);
  assert.equal(before.status, 2);
  assert.ok(before.pendingMask & (1 << seat));
  const balance = await provider.getBalance(table.address);
  assert.ok(balance.eq(match.stakeWei.mul(seats.length)));
  assert.ok(before.stacks.reduce((sum, amount) => sum.add(amount), before.pot).eq(balance));
  assert.ok(before.committed.reduce((sum, amount) => sum.add(amount)).eq(before.pot));
  const canonical = await provider.getBlock("latest");
  const snapshot = await provider.send("evm_snapshot", []);
  try {
    const firstBlock = Number(await provider.send("eth_blockNumber", [])) + 1;
    let tx;
    if (reason === 1) {
      const actor = table.connect(provider.getSigner(seats[seat]));
      const overrides = { gasLimit: 15_000_000 };
      assert.equal(await actor.callStatic[functionName](...invalidArgs, overrides), false);
      assert.equal((await view()).status, 2);
      tx = await actor[functionName](...invalidArgs, overrides);
    } else {
      const deadline = before.deadline.toNumber();
      await provider.send("evm_setNextBlockTimestamp", [deadline - 1]);
      await provider.send("evm_mine", []);
      const claimant = table.connect(provider.getSigner(seats[(seat + 1) % seats.length]));
      await assert.rejects(claimant.callStatic.claimTimeout(matchId));
      assert.equal((await view()).pendingMask, 1 << seat);
      await provider.send("evm_setNextBlockTimestamp", [deadline]);
      tx = await claimant.claimTimeout(matchId, { gasLimit: 3_000_000 });
    }
    const receipt = await tx.wait();
    assert.equal(receipt.status, 1);
    if (reason === 2) assert.equal((await provider.getBlock(receipt.blockNumber)).timestamp, before.deadline.toNumber());
    const after = await view();
    assert.equal(after.status, 4);
    assert.equal(after.pendingMask, 0);
    assert.ok(after.deadline.isZero() && after.pot.isZero());
    assert.ok(after.committed.every((amount) => amount.isZero()));
    assert.ok(after.deckRoot.eq(before.deckRoot));
    assert.deepEqual(after.openedCards, before.openedCards);
    const events = await table.queryFilter(table.filters.ProtocolAborted(matchId), firstBlock);
    assert.equal(events.length, 1);
    assert.equal(events[0].transactionHash, tx.hash);
    assert.equal(events[0].args.reason, reason);
    assert.deepEqual(events[0].args.violators, [seats[seat]]);
    const credits = await Promise.all(seats.map((wallet) => table.credits(wallet)));
    assert.deepEqual(credits.map(String), payouts.map(String));
    assert.ok(credits.reduce((sum, amount) => sum.add(amount)).eq(balance));
    assert.ok((await table.unallocated()).isZero());
    assert.deepEqual(await Promise.all(seats.map((wallet) => table.reservedWallets(wallet))), [false, false, false]);
    await assert.rejects(table.callStatic.claimTimeout(matchId));
    for (const [i, wallet] of seats.entries()) {
      const user = table.connect(provider.getSigner(wallet));
      if (!credits[i].isZero()) await checkWithdrawal(table, wallet, credits[i], async () => (await user.withdraw()).wait());
      await assert.rejects(user.callStatic.withdraw());
    }
    assert.ok((await provider.getBalance(table.address)).isZero());
  } finally {
    assert.equal(await provider.send("evm_revert", [snapshot]), true);
    assert.equal((await provider.getBlock("latest")).hash, canonical.hash);
    const restored = await view();
    assert.equal(restored.status, before.status);
    assert.equal(restored.phase, before.phase);
    assert.equal(restored.seq, before.seq);
    assert.equal(restored.actorSeat, before.actorSeat);
    assert.equal(restored.pendingMask, before.pendingMask);
    assert.ok(restored.deadline.eq(before.deadline));
    assert.ok(restored.pot.eq(before.pot));
  }
}
