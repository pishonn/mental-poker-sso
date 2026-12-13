// Advisory read of one epoch's queue (QueueJoined logs of this table) for the
// waiting screen: how many candidates joined and how many fall into the same
// matching band. Purely informational: the contract draws the seats; nothing
// here decides a write. Failures are reported as "unknown", never as zero.
import { pad, toHex, type Address } from "viem";
import { decodeQueueJoined, type RawLog } from "../chain/events";
import type { SendGate } from "../chain/rpc";
import { eventTopic } from "../chain/tableAbi";
import type { TableReader } from "../chain/tableClient";
import { checkMaxWei, type MatchPolicy } from "../game/matchPolicy";

export interface QueueEntry {
  wallet: Address;
  maxWei: bigint;
  band?: number;
}

export interface QueueSnapshot {
  epoch: bigint;
  entries: QueueEntry[];
}

/** QueueJoined logs for `epoch` up to `toBlock` (bounded; one request). */
export async function readQueue(
  reader: TableReader,
  epoch: bigint,
  toBlock: bigint,
  policy: MatchPolicy | undefined,
  gate?: SendGate
): Promise<QueueSnapshot> {
  const raw = (await reader.rpc.request(
    {
      method: "eth_getLogs",
      params: [
        {
          address: reader.table,
          fromBlock: toHex(reader.deployment.deploymentBlock),
          toBlock: toHex(toBlock),
          topics: [eventTopic("QueueJoined"), pad(toHex(epoch), { size: 32 })]
        }
      ]
    },
    gate
  )) as RawLog[];
  if (!Array.isArray(raw)) throw new Error("eth_getLogs: not an array");
  const entries: QueueEntry[] = [];
  for (const log of raw) {
    const e = decodeQueueJoined(log, reader.table);
    if (!e || e.epoch !== epoch || e.block > toBlock) continue;
    const verdict = policy ? checkMaxWei(policy, e.maxWei) : undefined;
    entries.push({ wallet: e.wallet, maxWei: e.maxWei, ...(verdict?.ok ? { band: verdict.band } : {}) });
  }
  return { epoch, entries };
}
