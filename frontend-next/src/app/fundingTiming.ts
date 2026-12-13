import { toHex, type Hex } from "viem";
import { gateAllows, type SendGate } from "../chain/rpc";
import type { BlockHead, TableReader } from "../chain/tableClient";
import type { SeriesClient } from "../channel/series";
import { openIndexedDbBackend } from "../secrets/indexedDb";
import { withDeadline } from "../util/deadline";

const SAMPLE_AGE_MS = 4 * 60 * 60_000;
const TIMING_MAX_AGE_MS = 45_000;
const MIN_SAMPLES = 5;
const STORAGE_READ_MS = 750;
const HASH = /^0x[0-9a-f]{64}$/i;

export interface FundingDeposit {
  hash: Hex;
  sentAt: number;
  firstTicket: bigint;
  lastTicket: bigint;
}

export type FundingProgress =
  | { phase: "depositing"; startedAt: number }
  | { phase: "waiting"; ticket: bigint; startedAt: number; fromBlock: boolean; samples: readonly number[] }
  | { phase: "confirmed" };

let database: ReturnType<typeof openIndexedDbBackend> | undefined;
function storage() {
  return database ??= openIndexedDbBackend("mental-poker-funding-progress").catch((error) => {
    database = undefined;
    throw error;
  });
}

export async function readFundingDeposit(scope: string, now: number): Promise<FundingDeposit | undefined> {
  const data = await withDeadline(storage().then((db) => db.get(scope)), STORAGE_READ_MS) as Partial<FundingDeposit> | undefined;
  if (data && typeof data.hash === "string" && HASH.test(data.hash) && typeof data.sentAt === "number" &&
      Number.isFinite(data.sentAt) && data.sentAt >= now - SAMPLE_AGE_MS && data.sentAt <= now &&
      typeof data.firstTicket === "bigint" && data.firstTicket > 0n &&
      typeof data.lastTicket === "bigint" && data.lastTicket >= data.firstTicket) return data as FundingDeposit;
  return undefined;
}

export async function keepFundingDeposit(scope: string, deposit: FundingDeposit): Promise<void> {
  await (await storage()).put(scope, deposit);
}

export async function clearFundingDeposit(scope: string, hash: Hex): Promise<void> {
  await (await storage()).update([scope], ([stored]) => ({ result: undefined,
    writes: (stored as Partial<FundingDeposit> | undefined)?.hash === hash ? [[scope, undefined]] : [] }));
}

export async function fundingInclusion(reader: TableReader, hash: Hex, gate: SendGate): Promise<number | "reverted" | undefined> {
  const receipt = await reader.rpc.request({ method: "eth_getTransactionReceipt", params: [hash] }, gate) as
    { status?: unknown; blockNumber?: unknown; blockHash?: unknown } | null;
  if (!receipt || typeof receipt.blockNumber !== "string" || !/^0x[0-9a-f]+$/i.test(receipt.blockNumber) ||
      typeof receipt.blockHash !== "string" || !HASH.test(receipt.blockHash)) return undefined;
  const block = await reader.rpc.request({ method: "eth_getBlockByNumber", params: [toHex(BigInt(receipt.blockNumber)), false] }, gate) as
    { hash?: unknown; timestamp?: unknown } | null;
  if (!block || typeof block.hash !== "string" || block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return undefined;
  if (receipt.status === "0x0") return "reverted";
  if (receipt.status !== "0x1" || typeof block.timestamp !== "string" || !/^0x[0-9a-f]+$/i.test(block.timestamp)) return undefined;
  const includedAt = Number(BigInt(block.timestamp)) * 1000;
  return Number.isSafeInteger(includedAt) && includedAt > 0 ? includedAt : undefined;
}

export async function readSharedFundingSamples(gate: SendGate): Promise<number[]> {
  if (!gateAllows(gate)) return [];
  const response = await fetch("./sepolia-funding-timing.json", {
    cache: "no-store", credentials: "omit", redirect: "error",
    signal: AbortSignal.timeout(2500)
  });
  if (!response.ok) return [];
  const data = await response.json() as { chainId?: number; updatedAt?: number;
    samples?: { observedAt: number; duration: number; block: number }[] } | null;
  const now = Date.now();
  if (!gateAllows(gate) || data?.chainId !== 421614 || data.updatedAt === undefined || !Number.isSafeInteger(data.updatedAt) ||
      data.updatedAt < now - TIMING_MAX_AGE_MS || data.updatedAt > now + 5000 || !Array.isArray(data.samples) || data.samples.length > 32) return [];
  const distinct = new Map<number, number>();
  for (const sample of data.samples) {
    if (sample && Number.isSafeInteger(sample.block) && sample.block >= 0 && Number.isSafeInteger(sample.duration) &&
        sample.duration >= 0 && sample.duration <= SAMPLE_AGE_MS && Number.isSafeInteger(sample.observedAt) &&
        sample.observedAt >= now - SAMPLE_AGE_MS && sample.observedAt <= data.updatedAt) {
      distinct.set(sample.block, sample.duration);
    }
  }
  return [...distinct.values()];
}

// Ticket numbers only increase. Search the canonical interval between safe
// and latest for the first block that had issued this number.
export async function findFundingTicketBlock(series: SeriesClient, ticket: bigint, head: BlockHead,
  safe: BlockHead, gate: SendGate): Promise<(BlockHead & { hash: Hex }) | undefined> {
  let low = safe.number, high = head.number;
  if (!safe.hash || !head.hash || low >= high || await series.lastFundingTicket(gate, low) >= ticket) return undefined;
  while (high - low > 1n) {
    const middle = (high + low) / 2n;
    if (await series.lastFundingTicket(gate, middle) >= ticket) high = middle;
    else low = middle;
  }
  const [block, safeHash, latestHash] = await Promise.all([
    series.reader.blockAt(high, gate), series.reader.blockHash(safe.number, gate), series.reader.blockHash(head.number, gate)
  ]);
  if (safeHash === safe.hash && latestHash === head.hash) return block;
  return undefined;
}

export function estimateFundingWait(samples: readonly number[], elapsed: number): readonly [number, number] | undefined {
  const remaining = samples.filter((sample) => sample > elapsed).map((sample) => sample - elapsed).sort((a, b) => a - b);
  if (remaining.length < MIN_SAMPLES) return undefined;
  const last = remaining.length - 1;
  return [Math.floor(remaining[Math.floor(last * .25)] / 60_000), Math.ceil(remaining[Math.ceil(last * .75)] / 60_000)];
}
