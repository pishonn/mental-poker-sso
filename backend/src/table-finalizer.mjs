import { ethers } from "ethers";

const FUNDING = 1;
const ACTIVE = 2;
const BET = 3;
const HAND_DONE = 6;

export function finalizationAction(match, timestamp) {
  const status = Number(match.status);
  const phase = Number(match.phase);
  const deadline = Number(match.deadline);
  const sequence = Number(match.seq);
  if (status === ACTIVE && phase === HAND_DONE) return { kind: "settle", method: "settle", sequence, deadline };
  if ((status !== FUNDING && status !== ACTIVE) || deadline === 0 || timestamp < deadline) return undefined;
  const kind = status === FUNDING ? "cancel-funding" : phase === BET ? "fold" : "abort";
  return { kind, method: "claimTimeout", sequence, deadline, pendingMask: Number(match.pendingMask) };
}

function sameDuty(action, expected) {
  return action?.kind === expected.kind && action.sequence === expected.sequence && action.deadline === expected.deadline
    && action.pendingMask === expected.pendingMask;
}

function rangeRefused(error) {
  const cause = error.error ?? error;
  return cause.code === -32005 || /(?:block|query) range|too many results|returned more than|response size|(?:logs|results) (?:limit|exceed)/i.test(cause.message ?? "");
}

async function formedBetween(table, from, to) {
  try { return await table.queryFilter(table.filters.MatchFormed(), from, to); }
  catch (error) {
    if (from === to || !rangeRefused(error)) throw error;
    const middle = from + Math.floor((to - from) / 2);
    return (await formedBetween(table, from, middle)).concat(await formedBetween(table, middle + 1, to));
  }
}

/** Discover the table's matches from canonical logs without depending on an admission service or a browser. */
export function makeFinalizationScan({ table, provider, deploymentBlock, freshHead = () => true }) {
  let cursor;
  let matches = new Set();

  return async function scan() {
    const head = await provider.getBlock("latest");
    if (!head || head.number < deploymentBlock || !freshHead(head)) throw new Error("Table RPC head is unavailable or stale");
    if (cursor) {
      const previous = cursor.number === head.number ? head : await provider.getBlock(cursor.number);
      if (!previous || previous.hash !== cursor.hash || head.number < cursor.number) {
        cursor = undefined;
        matches = new Set();
      }
    }
    const from = cursor ? cursor.number + 1 : deploymentBlock;
    const ids = new Set(matches);
    if (from <= head.number) {
      for (const event of await formedBetween(table, from, head.number)) ids.add(event.args.matchId);
    }
    const due = [];
    for (const matchId of ids) {
      const view = await table.getMatch(matchId, { blockTag: head.number });
      const action = finalizationAction(view, head.timestamp);
      if (action) due.push({ matchId, ...action });
    }
    if ((await provider.getBlock(head.number))?.hash !== head.hash) throw new Error("Table block changed during the scan");
    cursor = head;
    matches = ids;
    return { head, due };
  };
}

/** Confirm the same duty immediately before submitting. The contract rechecks eligibility when mined. */
export async function prepareFinalization(table, provider, expected, address, chainId, freshHead = () => true) {
  const head = await provider.getBlock("latest");
  if (!head || !freshHead(head)) throw new Error("Table RPC head is unavailable or stale");
  const view = await table.getMatch(expected.matchId, { blockTag: head.number });
  const action = finalizationAction(view, head.timestamp);
  if (!sameDuty(action, expected)) return undefined;

  const tx = {
    from: address, to: table.address, value: 0,
    data: table.interface.encodeFunctionData(action.method, [expected.matchId])
  };
  const [gas, price, confirmed, pending] = await Promise.all([
    provider.estimateGas(tx), provider.getGasPrice(), provider.getTransactionCount(address, "latest"),
    provider.getTransactionCount(address, "pending")
  ]);
  if (confirmed !== pending) return undefined;
  const maxFeePerGas = (head.baseFeePerGas?.gt(price) ? head.baseFeePerGas : price).mul(2);
  return { ...tx, chainId, nonce: confirmed, gasLimit: gas.mul(125).div(100), maxFeePerGas, maxPriorityFeePerGas: 0, type: 2 };
}

export function makeFinalizationSender({ table, provider, wallet, chainId, freshHead, signal, log }) {
  let pending;

  async function broadcast() {
    if (signal?.aborted) return;
    try { await provider.sendTransaction(pending.raw); }
    catch {
      // The RPC may have accepted the transaction before the connection was lost.
      // Keep its nonce and only retry the same signed transaction.
      log(`전송 응답 확인 대기 ${pending.hash}`);
    }
  }

  return async function send(due) {
    if (signal?.aborted) return;
    if (pending) {
      const receipt = await provider.getTransactionReceipt(pending.hash);
      if (receipt) {
        log(`${receipt.status === 1 ? "처리 확인" : "거래 실패"} ${pending.hash}`);
        pending = undefined;
      } else if (await provider.getTransactionCount(wallet.address, "latest") > pending.nonce) {
        log(`거래 번호가 이미 사용됐습니다. 테이블 상태를 다시 확인합니다. ${pending.hash}`);
        pending = undefined;
      } else {
        if (await provider.getTransaction(pending.hash)) return;
        if (due.some((action) => action.matchId === pending.action.matchId && sameDuty(action, pending.action))) {
          await broadcast();
          return;
        }
        pending = undefined;
      }
    }
    for (const action of due) {
      let tx;
      try { tx = await prepareFinalization(table, provider, action, wallet.address, chainId, freshHead); }
      catch (error) {
        log(`종료 조건 재확인 필요 ${action.matchId} · ${error.code ?? error.message}`);
        continue;
      }
      if (!tx || signal?.aborted) continue;
      const raw = await wallet.signTransaction(tx);
      pending = { raw, hash: ethers.utils.keccak256(raw), nonce: tx.nonce, action };
      log(`종료 처리 제출 ${pending.hash}`);
      await broadcast();
      return;
    }
  };
}
