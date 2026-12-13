import { decodeEventLog, decodeFunctionResult, encodeFunctionData, numberToHex, pad, parseAbi, toEventSelector, type Address, type Hex } from "viem";
import { decodeTableLog, type TableEvent } from "../chain/events";
import { gateAllows, RpcWithdrawn, type SendGate } from "../chain/rpc";
import { eventTopic } from "../chain/tableAbi";
import { SnapshotError, type TableReader } from "../chain/tableClient";

const GAS_EVENTS = parseAbi([
  "event GasBudgetReserved(address indexed table, bytes32 indexed matchId, uint256 perPlayer)",
  "event GasReimbursed(address indexed table, bytes32 indexed matchId, address indexed payer, uint256 amount)",
  "event GasBudgetReturned(address indexed table, bytes32 indexed matchId, uint256 amount)"
]);
const GAS_TOPICS = GAS_EVENTS.map((event) => toEventSelector(event));
const GAS_REMAINING = parseAbi(["function gasBudgetRemaining(address table, bytes32 id) view returns (uint256)"]);
const WORD = /^0x[0-9a-f]{64}$/i;

export type GasSettlement =
  | { status: "checking" | "pending" | "unavailable" | "none" }
  | { status: "settled"; costWei: bigint; refundWei: bigint };

export async function readGasSettlement(reader: TableReader, options: {
  relay: Address;
  wallet: Address;
  matchId: Hex;
  budgetId: Hex;
  events: readonly TableEvent[];
  head: { number: bigint; hash: Hex };
  gate: SendGate;
}): Promise<GasSettlement> {
  const { relay, wallet, matchId, budgetId, events, head, gate } = options;
  const formation = (budgetId === matchId
    ? events
    : (await reader.contractLogs(reader.table, [eventTopic("MatchFormed"), budgetId], reader.deployment.deploymentBlock, head.number, gate))
      .map((log) => decodeTableLog(log, reader.table, budgetId)))
    .find((event) => event?.name === "MatchFormed");
  if (formation?.name !== "MatchFormed" || formation.seats.length !== 3 || formation.block > head.number) {
    throw new Error("Missing gas budget roster");
  }
  const seat = formation.seats.findIndex((player) => player.toLowerCase() === wallet.toLowerCase());
  if (seat < 0) throw new Error("Wallet is not on the gas budget roster");

  const logs = await reader.contractLogs(relay, [GAS_TOPICS, pad(reader.table, { size: 32 }), budgetId],
    formation.block, head.number, gate);
  let reserved: bigint | undefined;
  let spent = 0n;
  let returned: bigint | undefined;
  for (const log of logs) {
    if (log.removed || log.blockNumber === null || log.address.toLowerCase() !== relay.toLowerCase()) throw new Error("Invalid gas budget log");
    const block = BigInt(log.blockNumber);
    if (block < formation.block || block > head.number ||
        (block === head.number && log.blockHash?.toLowerCase() !== head.hash)) throw new SnapshotError("reorg");
    const event = decodeEventLog({ abi: GAS_EVENTS, data: log.data as Hex, topics: log.topics as [Hex, ...Hex[]] });
    if (event.args.table.toLowerCase() !== reader.table.toLowerCase() || event.args.matchId.toLowerCase() !== budgetId.toLowerCase()) {
      throw new Error("Gas budget log belongs to another match");
    }
    switch (event.eventName) {
      case "GasBudgetReserved":
        if (reserved !== undefined || event.args.perPlayer === 0n || log.transactionHash?.toLowerCase() !== formation.tx) {
          throw new Error("Invalid gas budget reservation");
        }
        reserved = event.args.perPlayer;
        break;
      case "GasReimbursed":
        spent += event.args.amount;
        break;
      case "GasBudgetReturned":
        if (returned !== undefined || event.args.amount === 0n) throw new Error("Invalid gas budget refund");
        returned = event.args.amount;
        break;
    }
  }

  if (reserved === undefined) {
    if (logs.length) throw new Error("Missing gas budget reservation");
    if ((await reader.blockHash(head.number, gate)) !== head.hash) throw new SnapshotError("reorg");
    return { status: "none" };
  }

  if (!gateAllows(gate)) throw new RpcWithdrawn();
  const data = encodeFunctionData({ abi: GAS_REMAINING, functionName: "gasBudgetRemaining", args: [reader.table, budgetId] });
  const result = await reader.rpc.request({ method: "eth_call", params: [{ to: relay, data }, numberToHex(head.number)] }, gate);
  if (typeof result !== "string" || !WORD.test(result)) throw new Error("Invalid remaining gas budget");
  const remaining = decodeFunctionResult({ abi: GAS_REMAINING, data: result as Hex });
  if ((await reader.blockHash(head.number, gate)) !== head.hash) throw new SnapshotError("reorg");
  if (spent + (returned ?? 0n) + remaining !== reserved * 3n || (returned !== undefined && remaining > 0n)) {
    throw new Error("Gas budget records do not match contract balance");
  }
  if (remaining > 0n) return { status: "pending" };

  // PokerTableSession.returnGasBudget allocates any leftover wei by seat order.
  const refund = returned ?? 0n;
  const refundWei = refund / 3n + (BigInt(seat) < refund % 3n ? 1n : 0n);
  return { status: "settled", costWei: reserved - refundWei, refundWei };
}
