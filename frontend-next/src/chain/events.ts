// Table logs decoded with the hand-written ABI and re-validated. Logs are
// ordered by (blockNumber, logIndex) as the backend's reconstruction rule
// requires (docs/backend/ARCHITECTURE.md "Worker와 공개 기록").
import { decodeEventLog, getAddress, type Address, type Hex } from "viem";
import { TABLE_ABI, eventTopic } from "./tableAbi";

export interface RawLog {
  address: string;
  topics: readonly string[];
  data: string;
  blockNumber: string | bigint | null;
  /** Checked against the snapshot block's hash for logs of that block (tableClient.snapshot). */
  blockHash?: string | null;
  logIndex: string | number | bigint | null;
  transactionHash: string | null;
  removed?: boolean;
}

interface Base {
  block: bigint;
  logIndex: number;
  tx: Hex;
}

export type TableEvent = Base &
  (
    | { name: "MatchFormed"; matchId: Hex; epoch: bigint; seats: Address[]; stakeWei: bigint }
    | { name: "MatchFunded"; wallet: Address; amount: bigint }
    | { name: "MatchCancelled"; reason: number }
    | { name: "KeyRegistered"; player: Address; seq: number; pk: [bigint, bigint] }
    | { name: "DeckAccepted"; handId: number; seq: number; shufflerSeat: number; prevRoot: bigint; nextRoot: bigint }
    | { name: "DeckPublished"; handId: number; seq: number; deck: bigint[] }
    | {
        name: "ProofAccepted";
        handId: number;
        seq: number;
        actor: Address;
        circuitId: number;
        publicSignals: bigint[];
        proof: Hex;
      }
    | { name: "SharesPosted"; handId: number; from: Address; seq: number; indices: number[]; shares: [bigint, bigint][] }
    | { name: "ActionTaken"; handId: number; player: Address; seq: number; kind: number; amount: bigint; potAfter: bigint }
    | { name: "CardOpened"; handId: number; seq: number; index: number; card: number }
    | {
        name: "PhaseAdvanced";
        handId: number;
        phase: number;
        seq: number;
        deadline: bigint;
        pendingMask: number;
        street: number;
        actorSeat: number;
      }
    | { name: "ProtocolAborted"; handId: number; reason: number; violators: Address[] }
    | { name: "ShowdownForfeited"; handId: number; player: Address; seq: number; reason: number }
    | { name: "ShowdownLocked"; checkpoint: Hex; recovered: boolean; deadline: bigint }
    | { name: "SettlementCredited"; to: Address; amount: bigint; kind: number }
  );

export class EventError extends Error {
  constructor(readonly detail: string) {
    super("Malformed table log: " + detail);
    this.name = "EventError";
  }
}

function big(v: unknown, bits = 256): bigint {
  const n = typeof v === "bigint" ? v : typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : undefined;
  if (n === undefined || n < 0n || n >= 1n << BigInt(bits)) throw new EventError("integer");
  return n;
}
const num = (v: unknown, bits: number) => Number(big(v, bits));
const addr = (v: unknown): Address => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new EventError("address");
  return getAddress(v);
};
const arr = (v: unknown): readonly unknown[] => {
  if (!Array.isArray(v)) throw new EventError("array");
  return v;
};
const pair = (v: unknown): [bigint, bigint] => {
  const a = arr(v);
  if (a.length !== 2) throw new EventError("pair");
  return [big(a[0]), big(a[1])];
};
const hex = (v: unknown): Hex => {
  if (typeof v !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(v)) throw new EventError("bytes");
  return v.toLowerCase() as Hex;
};

const MATCH_EVENTS = [
  "MatchFormed",
  "MatchFunded",
  "MatchCancelled",
  "KeyRegistered",
  "DeckAccepted",
  "DeckPublished",
  "ProofAccepted",
  "SharesPosted",
  "ActionTaken",
  "CardOpened",
  "PhaseAdvanced",
  "ProtocolAborted",
  "ShowdownForfeited",
  "ShowdownLocked",
  "SettlementCredited"
] as const;
const TOPICS = new Map<string, string>(MATCH_EVENTS.map((name) => [eventTopic(name).toLowerCase(), name]));

/**
 * Decodes one table log for `matchId`. Returns undefined for other events or
 * other matches; throws EventError for a log that claims a known topic but
 * does not decode, so a malformed log is reported instead of skipped.
 */
export function decodeTableLog(log: RawLog, table: string, matchId: string): TableEvent | undefined {
  if (log.removed) return undefined;
  if (typeof log.address !== "string" || log.address.toLowerCase() !== table.toLowerCase()) return undefined;
  const topic0 = log.topics[0]?.toLowerCase();
  if (!topic0 || !TOPICS.has(topic0)) return undefined;
  if (log.topics[1]?.toLowerCase() !== matchId.toLowerCase()) return undefined;
  if (log.blockNumber === null || log.logIndex === null || log.transactionHash === null) throw new EventError("pending log");

  let decoded: { eventName: string; args: Record<string, unknown> };
  try {
    decoded = decodeEventLog({
      abi: TABLE_ABI,
      data: log.data as Hex,
      topics: log.topics as [Hex, ...Hex[]],
      strict: true
    }) as unknown as { eventName: string; args: Record<string, unknown> };
  } catch {
    throw new EventError("decode " + TOPICS.get(topic0));
  }
  const a = decoded.args;
  const base: Base = {
    block: big(typeof log.blockNumber === "string" ? BigInt(log.blockNumber) : log.blockNumber, 64),
    logIndex: num(typeof log.logIndex === "string" ? BigInt(log.logIndex) : log.logIndex, 32),
    tx: hex(log.transactionHash)
  };
  switch (decoded.eventName) {
    case "MatchFormed":
      return { ...base, name: "MatchFormed", matchId: hex(a.matchId), epoch: big(a.epoch, 64), seats: arr(a.seats).map(addr), stakeWei: big(a.stakeWei) };
    case "MatchFunded":
      return { ...base, name: "MatchFunded", wallet: addr(a.wallet), amount: big(a.amount) };
    case "MatchCancelled":
      return { ...base, name: "MatchCancelled", reason: num(a.reason, 8) };
    case "KeyRegistered":
      return { ...base, name: "KeyRegistered", player: addr(a.player), seq: num(a.seq, 32), pk: [big(a.pkX), big(a.pkY)] };
    case "DeckAccepted":
      return {
        ...base,
        name: "DeckAccepted",
        handId: num(a.handId, 32),
        seq: num(a.seq, 32),
        shufflerSeat: num(a.shufflerSeat, 8),
        prevRoot: big(a.prevRoot),
        nextRoot: big(a.nextRoot)
      };
    case "DeckPublished": {
      const deck = arr(a.deck).map((v) => big(v));
      if (deck.length !== 208) throw new EventError("deck length");
      return { ...base, name: "DeckPublished", handId: num(a.handId, 32), seq: num(a.seq, 32), deck };
    }
    case "ProofAccepted":
      return {
        ...base,
        name: "ProofAccepted",
        handId: num(a.handId, 32),
        seq: num(a.seq, 32),
        actor: addr(a.actor),
        circuitId: num(a.circuitId, 8),
        publicSignals: arr(a.publicSignals).map((v) => big(v)),
        proof: hex(a.proof)
      };
    case "SharesPosted": {
      const indices = arr(a.indices).map((v) => num(v, 8));
      const shares = arr(a.shares).map(pair);
      if (indices.length !== shares.length) throw new EventError("shares length");
      return { ...base, name: "SharesPosted", handId: num(a.handId, 32), from: addr(a.from), seq: num(a.seq, 32), indices, shares };
    }
    case "ActionTaken":
      return {
        ...base,
        name: "ActionTaken",
        handId: num(a.handId, 32),
        player: addr(a.player),
        seq: num(a.seq, 32),
        kind: num(a.kind, 8),
        amount: big(a.amount),
        potAfter: big(a.potAfter)
      };
    case "CardOpened":
      return { ...base, name: "CardOpened", handId: num(a.handId, 32), seq: num(a.seq, 32), index: num(a.index, 8), card: num(a.card, 8) };
    case "PhaseAdvanced":
      return {
        ...base,
        name: "PhaseAdvanced",
        handId: num(a.handId, 32),
        phase: num(a.phase, 8),
        seq: num(a.seq, 32),
        deadline: big(a.deadline, 64),
        pendingMask: num(a.pendingMask, 16),
        street: num(a.street, 8),
        actorSeat: num(a.actorSeat, 8)
      };
    case "ProtocolAborted":
      return { ...base, name: "ProtocolAborted", handId: num(a.handId, 32), reason: num(a.reason, 8), violators: arr(a.violators).map(addr) };
    case "ShowdownForfeited":
      return {
        ...base,
        name: "ShowdownForfeited",
        handId: num(a.handId, 32),
        player: addr(a.player),
        seq: num(a.seq, 32),
        reason: num(a.reason, 8)
      };
    case "ShowdownLocked":
      if (typeof a.recovered !== "boolean") throw new EventError("showdown recovery");
      return { ...base, name: "ShowdownLocked", checkpoint: hex(a.checkpoint), recovered: a.recovered, deadline: big(a.deadline, 64) };
    case "SettlementCredited":
      return { ...base, name: "SettlementCredited", to: addr(a.to), amount: big(a.amount), kind: num(a.kind, 8) };
    default:
      return undefined;
  }
}

export function sortEvents<T extends { block: bigint; logIndex: number }>(events: T[]): T[] {
  return events.sort((x, y) => (x.block === y.block ? x.logIndex - y.logIndex : x.block < y.block ? -1 : 1));
}

/** QueueJoined(epoch indexed, wallet indexed, accountTag, maxWei) of this table. */
export function decodeQueueJoined(
  log: RawLog,
  table: string
): { epoch: bigint; wallet: Address; accountTag: Hex; maxWei: bigint; block: bigint; logIndex: number } | undefined {
  if (log.removed || typeof log.address !== "string" || log.address.toLowerCase() !== table.toLowerCase()) return undefined;
  if (log.topics[0]?.toLowerCase() !== eventTopic("QueueJoined").toLowerCase()) return undefined;
  if (log.blockNumber === null || log.logIndex === null) throw new EventError("pending log");
  let decoded: { args: Record<string, unknown> };
  try {
    decoded = decodeEventLog({ abi: TABLE_ABI, data: log.data as Hex, topics: log.topics as [Hex, ...Hex[]], strict: true }) as unknown as {
      args: Record<string, unknown>;
    };
  } catch {
    throw new EventError("decode QueueJoined");
  }
  const a = decoded.args;
  return {
    epoch: big(a.epoch, 64),
    wallet: addr(a.wallet),
    accountTag: hex(a.accountTag),
    maxWei: big(a.maxWei),
    block: big(typeof log.blockNumber === "string" ? BigInt(log.blockNumber) : log.blockNumber, 64),
    logIndex: num(typeof log.logIndex === "string" ? BigInt(log.logIndex) : log.logIndex, 32)
  };
}

/** MatchFormed lookup (topic1 = matchId is not known yet; filtered by seats). */
export function decodeMatchFormed(log: RawLog, table: string): Extract<TableEvent, { name: "MatchFormed" }> | undefined {
  const matchId = log.topics[1];
  if (!matchId || log.topics[0]?.toLowerCase() !== eventTopic("MatchFormed").toLowerCase()) return undefined;
  const event = decodeTableLog(log, table, matchId);
  return event?.name === "MatchFormed" ? event : undefined;
}
