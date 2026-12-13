import { getAddress, type Address, type Hex } from "viem";
import { STATUS } from "../chain/matchView";
import { TableReader } from "../chain/tableClient";
import type { SendGate } from "../chain/rpc";
import { parseRelease } from "../config/deployment";
import type { AppServices } from "./services";
import archive from "./sepoliaArchive.json";

export interface HistoryTable {
  label: string;
  reader: TableReader;
}

export function historyTables(services: AppServices): HistoryTable[] {
  const tables = [{ label: "현재 테이블", reader: services.reader }];
  const current = services.deployment;
  if (current.chainId !== 421614) return tables;
  for (const record of archive) {
    const table = getAddress(record.tableAddress).toLowerCase() as Address;
    if (table === current.table.toLowerCase()) continue;
    // Archive records pin only public release identity. Reads always use the
    // RPC configured in this build and can never switch its playing table.
    const reader = new TableReader({
      ...current, table, deploymentBlock: BigInt(record.deploymentBlock),
      release: parseRelease(record.release, current.chainId, table), setup: record.setup,
      proof: undefined, devAccounts: false, showdownRpcUrl: undefined
    }, services.rpc);
    tables.push({ label: record.label, reader });
  }
  return tables;
}

export async function findVerificationTable(tables: HistoryTable[], matchId: Hex, gate: SendGate): Promise<HistoryTable | undefined> {
  const [current, ...archiveTables] = tables;
  let currentError: unknown;
  try {
    if ((await current.reader.getMatch(matchId, undefined, gate)).status !== STATUS.None) return current;
  } catch (error) {
    currentError = error;
  }
  if (gate.signal?.aborted) return undefined;
  const results = await Promise.allSettled(archiveTables.map(async (table) =>
    (await table.reader.getMatch(matchId, undefined, gate)).status !== STATUS.None ? table : undefined));
  const found = results.find((result) => result.status === "fulfilled" && result.value);
  if (found?.status === "fulfilled") return found.value;
  const readFailure = results.find((result) => result.status === "rejected");
  if (currentError) throw currentError;
  if (readFailure?.status === "rejected") throw readFailure.reason;
  return undefined;
}

export async function listWalletGames(reader: TableReader, wallet: Address, gate: SendGate) {
  const head = await reader.head(gate);
  const games = await reader.matchesFor(wallet, undefined, head.number, gate);
  if ((await reader.blockHash(head.number, gate)) !== head.hash) throw new Error("History snapshot changed");
  return games.reverse();
}
