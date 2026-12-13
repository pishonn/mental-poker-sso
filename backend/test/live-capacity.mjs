import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { admissionTypes } from "../src/admission.mjs";
import { deployLocal } from "../src/deploy-local.mjs";
import { contextField, createMentalPokerCrypto, randomPermutation, randomScalar } from "../../circuits/lib/protocol.mjs";
import { measureAnvilScenario, measureShuffleCalldata, waitForAnvilReceipt } from "./anvil-gas.mjs";
import { bestHoldemRank, holdemWinners } from "./holdem-oracle.mjs";
import { createCapacityProver } from "./live-capacity-prover.mjs";
import { checkWithdrawal } from "./live-crypto-faults.mjs";

const { Contract, Wallet, utils } = createRequire(import.meta.url)("ethers");
const seatCount = 4;
const allSeats = (1 << seatCount) - 1;
const boardStart = 2 * seatCount;
const positions = Array.from({ length: boardStart }, (_, i) => i);
const stake = utils.parseEther("0.001000000000000001");
const eip170Limit = 24_576;

const publicErrors = new Set([
  "DeadlinePassed", "StaleSequence", "InvalidPhase", "IneligibleActor",
  "InsufficientVerificationGas", "InvalidShareDuty", "InvalidShareBatchPositions",
  "ShareAlreadyRecorded", "ShareRoundMismatch", "MalformedProofLength", "NonCanonicalProofCoordinate"
]);

function errorKind(error, abi, signal, gasLimit) {
  if (signal.aborted) return "Interrupted";
  if (["AbortError", "TimeoutError"].includes(error?.name) || error?.code === "TIMEOUT") return "WaitTimeout";
  for (let cause = error, depth = 0; cause && depth < 4; cause = cause.error, depth++) {
    if (publicErrors.has(cause.errorName)) return cause.errorName;
    const data = cause.data?.data ?? cause.data;
    if (typeof data === "string" && /^0x[0-9a-f]{8}/i.test(data)) {
      const name = abi.errors && Object.values(abi.errors).find((fragment) =>
        abi.getSighash(fragment) === data.slice(0, 10).toLowerCase())?.name;
      if (publicErrors.has(name)) return name;
    }
    for (const description of [cause.reason, cause.message]) {
      if (typeof description === "string" && /\b(out of gas|OutOfGas)\b/i.test(description)) return "OutOfGas";
    }
  }
  if (error?.receipt?.status === 0 && error.receipt.gasUsed.eq(gasLimit)) return "GasLimitConsumed";
  if (error?.code === "ERR_ASSERTION") return "AssertionFailed";
  return "Unclassified";
}

async function logShareFailure({ error, operation, state, seat, table, view, signal, gasLimit, replay }) {
  const [latest, current] = await Promise.all([
    table.provider.getBlock("latest").catch(() => null),
    view().catch(() => null)
  ]);
  let kind = errorKind(error, table.interface, signal, gasLimit);
  if (kind === "Unclassified" && error?.receipt?.status === 0 && replay) {
    // A read at the failed receipt's block uses the timestamp that applied to the write.
    try {
      await replay(error.receipt.blockNumber);
    } catch (cause) {
      kind = errorKind(cause, table.interface, signal, gasLimit);
    }
  }
  process.stderr.write("ANVIL_CAPACITY_FAILURE " + JSON.stringify({
    operation, seat, kind, interrupted: signal.aborted,
    phase: state.phase, seq: state.seq, deadline: state.deadline.toNumber(),
    latestBlockTimestamp: latest?.timestamp ?? null,
    currentPhase: current?.phase ?? null, currentSeq: current?.seq ?? null,
    currentDeadline: current?.deadline.toNumber() ?? null, pendingMask: current?.pendingMask ?? null,
    failedBlock: error?.receipt?.blockNumber ?? null, gasUsed: error?.receipt?.gasUsed?.toNumber() ?? null
  }) + "\n");
}

async function admitSeats(table, issuer, submit, setStage) {
  const { provider } = table;
  const { epoch, seedBlock } = await table.currentEpoch();
  const { timestamp } = await provider.getBlock("latest");
  const domain = { name: "MentalPokerAdmission", version: "1", chainId: 31337, verifyingContract: table.address };
  const participants = new Map();
  for (let index = 0; index < seatCount; index++) {
    setStage(`4석 입장 ${index + 1}/${seatCount}`);
    const user = Wallet.createRandom().connect(provider);
    participants.set(user.address, { user, secret: randomScalar() });
    await provider.send("anvil_setBalance", [user.address, utils.hexValue(utils.parseEther("1"))]);
    const ticket = {
      wallet: user.address, accountTag: utils.id(`DEV seat ${index}`), epoch, maxWei: stake.add(index),
      nonce: utils.id(`DEV admission ${index}`), expiresAt: timestamp + 120
    };
    const signature = await issuer._signTypedData(domain, admissionTypes, ticket);
    await submit(() => table.connect(user).joinQueue(ticket, signature, { gasLimit: 400_000 }));
  }
  setStage("4석 매칭 블록 채굴과 좌석 결정");
  const height = Number(await provider.send("eth_blockNumber", []));
  await provider.send("anvil_mine", [utils.hexValue(seedBlock.toNumber() + 1 - height)]);
  const formation = await submit(() => table.connect(provider.getUncheckedSigner(0))
    .finalizeMatch(epoch, { gasLimit: 8_000_000 }));
  const formed = formation.events.filter(({ name }) => name === "MatchFormed");
  assert.equal(formed.length, 1);
  const { matchId, seats, stakeWei } = formed[0].args;
  assert.ok(stakeWei.eq(stake));
  assert.deepEqual(new Set(seats), new Set(participants.keys()));
  const view = () => table.getMatch(matchId);
  assert.equal((await view()).status, 1);
  assert.equal((await view()).pendingMask, allSeats);
  const players = seats.map((wallet) => {
    const participant = participants.get(wallet);
    return { ...participant, caller: table.connect(participant.user) };
  });
  for (const [seat, { caller }] of players.entries()) {
    setStage(`4석 예치 ${seat + 1}/${seatCount}`);
    await submit(() => caller.fundMatch(matchId, { value: stake, gasLimit: 500_000 }));
  }
  assert.equal((await view()).fundedMask, allSeats);
  assert.equal((await view()).status, 2);
  assert.ok((await provider.getBalance(table.address)).eq(stake.mul(seatCount)));
  return { matchId, players, view };
}

export async function checkRankDifferential(release, provider) {
  const scorer = release.dependencies["library:src/PokerHandRank.sol:PokerHandRank"];
  const rank = new Contract(scorer.address, ["function score(uint8[7]) pure returns (uint32)"], provider);
  const cases = [
    [48, 44, 40, 36, 32, 1, 7], [48, 49, 50, 51, 44, 45, 3], [48, 49, 50, 44, 45, 46, 3],
    [48, 44, 24, 8, 4, 5, 41], [48, 1, 6, 11, 12, 21, 39], [48, 1, 6, 11, 12, 17, 39],
    [48, 49, 50, 44, 40, 11, 1], [48, 49, 44, 45, 40, 41, 3], [48, 49, 44, 40, 32, 23, 1],
    [48, 45, 42, 32, 25, 19, 0]
  ];
  for (let seed = 0; seed < 128; seed++) {
    const bytes = utils.arrayify(utils.id(`DEV rank sample ${seed}`));
    const deck = Array.from({ length: 52 }, (_, i) => i);
    for (let i = 0; i < 7; i++) {
      const next = i + bytes[i] % (deck.length - i);
      [deck[i], deck[next]] = [deck[next], deck[i]];
    }
    cases.push(deck.slice(0, 7));
  }
  for (const cards of cases) {
    const tuple = bestHoldemRank(cards);
    const packed = [...tuple, ...Array(6 - tuple.length).fill(0)].reduce((score, nibble) => 16 * score + nibble, 0);
    assert.equal(await rank.score(cards), packed);
  }
  return cases.length;
}

export async function playCapacityHand({ rpcUrl, provider, abi, expectedRuntimeBytes, setStage, signal }) {
  setStage("4석 EIP-170 실제 CREATE");
  const issuer = Wallet.createRandom();
  const deployment = await deployLocal({ rpcUrl, issuer: issuer.address, seatCount });
  const table = new Contract(deployment.tableAddress, abi, provider);
  const code = await provider.getCode(table.address, deployment.deploymentBlock);
  const runtimeBytes = utils.hexDataLength(code);
  assert.ok(runtimeBytes > 0 && runtimeBytes <= eip170Limit);
  assert.equal(utils.keccak256(code), deployment.release.tableRuntimeKeccak256);
  assert.equal(await table.seatCount(), seatCount);
  assert.equal(runtimeBytes, expectedRuntimeBytes);
  process.stdout.write("ANVIL_CAPACITY_DEPLOYMENT " + JSON.stringify({
    seatCount, runtimeBytes, eip170Limit, tableAddress: table.address, deploymentBlock: deployment.deploymentBlock
  }) + "\n");

  const matchFormedTopic = table.interface.getEventTopic("MatchFormed");
  const proofAcceptedTopic = table.interface.getEventTopic("ProofAccepted");
  async function confirm(tx, expectedProofs) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const receipt = await waitForAnvilReceipt(provider, tx.hash, deadline);
    if (receipt.status !== 1) {
      throw Object.assign(new Error("Capacity transaction reverted"), { receipt });
    }
    assert.equal(receipt.to, table.address);
    const events = receipt.logs.filter(({ address, topics }) =>
      address === table.address && (topics[0] === matchFormedTopic || topics[0] === proofAcceptedTopic))
      .map((log) => table.interface.parseLog(log));
    assert.equal(events.filter(({ name }) => name === "ProofAccepted").length, expectedProofs);
    return { ...receipt, events };
  }

  async function submit(send, expectedProofs = 0) {
    signal.throwIfAborted();
    return confirm(await send(), expectedProofs);
  }

  setStage("4석 밴드 매칭과 예치");
  const { matchId, players, view } = await admitSeats(table, issuer, submit, setStage);
  setStage("4석 회로 매니페스트와 암호 라이브러리 준비");
  const math = await createMentalPokerCrypto();
  const { samples, withKeyAndShuffleProver, withShareProvers } =
    await createCapacityProver(deployment.release.manifestSha256, signal);
  const proofContext = (state, player) => contextField({
    chainId: 31337, table: table.address, matchId, handId: state.handId, phase: state.phase,
    seq: state.seq, actor: player.user.address
  });
  const limits = { key: { gasLimit: 4_000_000 }, shuffle: { gasLimit: 12_000_000 }, shares: { gasLimit: 16_000_000 } };

  const { deck, cards } = await withKeyAndShuffleProver(async (prove) => {
    const keys = await view();
    assert.equal(keys.phase, 0);
    for (const [seat, player] of players.entries()) {
      setStage(`4석 키 증명 생성 ${seat + 1}/${seatCount}`);
      const input = math.keyInput(proofContext(keys, player), player.secret);
      const proof = await prove("keyOwnership", input);
      setStage(`4석 키 등록 ${seat + 1}/${seatCount}`);
      await submit(() => player.caller.registerKey(matchId, keys.seq, [input.pkX, input.pkY], proof, limits.key), 1);
    }

    let deck = math.initialDeck();
    let cards = deck.map((_, index) => index);
    const { jointPk } = await view();
    for (const [seat, player] of players.entries()) {
      setStage(`4석 셔플 증명 생성 ${seat + 1}/${seatCount}`);
      const state = await view();
      assert.equal(state.phase, 1);
      assert.equal(state.actorSeat, seat);
      const permutation = randomPermutation();
      const randomizers = deck.map(() => randomScalar());
      const input = math.shuffleInput(proofContext(state, player), deck, jointPk.map(String), permutation, randomizers);
      assert.equal(input.prevRoot, state.deckRoot.toString());
      const proof = await prove("shuffle", input);
      setStage(`4석 셔플 제출 ${seat + 1}/${seatCount}`);
      await submit(() => player.caller.submitShuffle(matchId, state.seq, input.newDeck.flat(), proof, limits.shuffle), 1);
      deck = input.newDeck;
      cards = permutation.map((index) => cards[index]);
    }
    return { deck, cards };
  });

  const shareRounds = [];
  async function shareRound(provers, state, label, seatPositions, method = "postShares") {
    setStage(label + " 시작");
    const started = performance.now();
    const { timestamp: firstBlockTimestamp } = await provider.getBlock("latest");
    const deadline = state.deadline.toNumber();
    assert.ok(firstBlockTimestamp < deadline);
    const seats = [];
    let pending = allSeats;
    const report = (error, operation, seat, replay) => logShareFailure({
      error, operation, state, seat: seat + 1, table, view, signal, gasLimit: limits.shares.gasLimit, replay
    });
    for (let first = 0; first < seatCount; first += provers.length) {
      const end = Math.min(first + provers.length, seatCount);
      setStage(`${label} 증명 생성 ${first + 1}–${end}/${seatCount}`);
      let failureReport;
      const batches = await Promise.all(players.slice(first, end).map(async (player, offset) => {
        const seat = first + offset;
        try {
          const indices = seatPositions(seat);
          const result = await provers[offset]({ ctx: proofContext(state, player), deck, indices, secret: player.secret });
          assert.deepEqual(result.batch.map(({ index }) => index), indices);
          return result;
        } catch (error) {
          failureReport ??= report(error, "prove", seat);
          await failureReport;
          throw error;
        }
      }));
      for (const [offset, { batch, elapsedMs }] of batches.entries()) {
        const seat = first + offset;
        setStage(`${label} 배치 제출 ${seat + 1}/${seatCount}`);
        const caller = players[seat].caller;
        const args = [matchId, state.seq, batch];
        let operation = "submit";
        try {
          signal.throwIfAborted();
          const tx = await caller[method](...args, limits.shares);
          operation = "receipt";
          const receipt = await confirm(tx, batch.length);
          const { timestamp: minedAt } = await provider.getBlock(receipt.blockNumber);
          assert.ok(minedAt < deadline);
          pending &= ~(1 << seat);
          const current = await view();
          assert.equal(current.seq, pending === 0 ? state.seq + 1 : state.seq);
          if (pending !== 0) {
            assert.equal(current.phase, state.phase);
            assert.equal(current.pendingMask, pending);
            assert.ok(current.deadline.eq(state.deadline));
          }
          seats.push({ seat: seat + 1, batchElapsedMs: elapsedMs, minedAt });
        } catch (error) {
          await report(error, operation, seat,
            (blockTag) => caller.callStatic[method](...args, { ...limits.shares, blockTag }));
          throw error;
        }
      }
    }
    shareRounds.push({ phase: state.phase, street: state.street, seq: state.seq, deadline,
      firstBlockTimestamp, elapsedMs: Math.round(performance.now() - started), seats });
  }

  setStage("4석 조각 증명 작업 스레드 준비");
  let shareWorkerCount;
  const showdown = await withShareProvers(async (provers) => {
    shareWorkerCount = provers.length;
    const holes = await view();
    assert.equal(holes.phase, 2);
    assert.equal(holes.pendingMask, allSeats);
    await shareRound(provers, holes, "4석 홀카드 조각", (seat) =>
      positions.filter((index) => Math.floor(index / 2) !== seat));
    assert.ok((await view()).openedCards.every((card) => card === 255));

    setStage("4석 올인과 보드 공개");
    for (let turn = 1; turn <= seatCount; turn++) {
      const state = await view();
      assert.equal(state.phase, 3);
      assert.equal(state.actorSeat, turn % seatCount);
      const open = turn === 1;
      await submit(() => players[state.actorSeat].caller.act(matchId, state.seq, open ? 1 : 2, open ? stake : 0));
    }
    const boardRounds = [[boardStart, boardStart + 1, boardStart + 2], [boardStart + 3], [boardStart + 4]];
    for (const [index, indices] of boardRounds.entries()) {
      const state = await view();
      assert.equal(state.phase, 4);
      assert.equal(state.street, index + 1);
      assert.equal(state.pendingMask, allSeats);
      assert.ok(state.pot.eq(stake.mul(seatCount)));
      await shareRound(provers, state, `4석 보드 조각 스트리트 ${index + 1}`, () => indices);
    }
    const state = await view();
    assert.equal(state.phase, 5);
    assert.equal(state.pendingMask, allSeats);
    assert.deepEqual(state.openedCards.slice(0, boardStart), Array(boardStart).fill(255));
    assert.deepEqual(state.openedCards.slice(boardStart, boardStart + 5), cards.slice(boardStart, boardStart + 5));
    await shareRound(provers, state, "4석 쇼다운 공개", (seat) => [2 * seat, 2 * seat + 1], "reveal");
    return state;
  });

  setStage("4석 독립 족보·정산·인출");
  const finished = await view();
  assert.equal(finished.phase, 6);
  assert.ok(finished.pot.eq(showdown.pot));
  assert.deepEqual(finished.openedCards.slice(0, boardStart + 5), cards.slice(0, boardStart + 5));
  assert.ok(finished.openedCards.slice(boardStart + 5).every((card) => card === 255));
  const contenders = players.map((_, seat) => ({ seat, holes: cards.slice(2 * seat, 2 * seat + 2) }));
  const winners = holdemWinners(cards.slice(boardStart, boardStart + 5), contenders);
  await submit(() => table.connect(provider.getUncheckedSigner(0)).settle(matchId));
  assert.equal((await view()).status, 3);
  assert.ok((await view()).pot.isZero() && (await table.unallocated()).isZero());

  const each = finished.pot.div(winners.length);
  const remainder = finished.pot.mod(winners.length).toNumber();
  for (const [seat, { user, caller }] of players.entries()) {
    const rank = winners.indexOf(seat);
    const expected = rank < 0 ? utils.parseEther("0") : each.add(rank < remainder ? 1 : 0);
    assert.ok((await table.credits(user.address)).eq(expected));
    assert.equal(await table.reservedWallets(user.address), false);
    if (!expected.isZero()) await checkWithdrawal(table, user.address, expected, () => submit(() => caller.withdraw()));
    await assert.rejects(caller.callStatic.withdraw());
  }
  assert.ok((await provider.getBalance(table.address)).isZero());
  assert.equal(samples.keyOwnership.count, seatCount);
  assert.equal(samples.shuffle.count, seatCount);
  assert.equal(samples.decryptShare.count, seatCount * (boardStart - 2 + 5 + 2));

  setStage("4석 가스와 calldata 영수증");
  const lastBlock = Number(await provider.send("eth_blockNumber", []));
  const gasDeadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const gas = await measureAnvilScenario(table, deployment.deploymentBlock + 1, lastBlock,
    "capacityShowdown", winners.length, seatCount, gasDeadline);
  const highestGas = Math.max(...gas.transactions.map(({ gasUsed }) => gasUsed));
  const blockGasLimit = (await provider.getBlock(lastBlock)).gasLimit.toNumber();
  assert.ok(highestGas < blockGasLimit);
  const shuffles = await measureShuffleCalldata(provider, gas, gasDeadline);
  setStage("독립 5장 족보 오라클과 배포된 Solidity 점수 대조");
  const rankCases = await checkRankDifferential(deployment.release, provider);
  return { seatCount, runtimeBytes, deployment, gas, highestGas, blockGasLimit, shuffles,
    prover: samples, shareWorkerCount, shareRounds, rankCases };
}
