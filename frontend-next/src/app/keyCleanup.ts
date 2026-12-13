// FS-18 (round-2 review): erases this wallet's per-match keys for every match
// whose terminal status the node reports at its FINALIZED block, independent
// of the table screen. The table screen (table.ts eraseWhenFinal) erases only
// while it is open; a player who settles, goes back to the lobby and returns
// after finality used to keep the key until revisiting that match.
//
// Safety, as in eraseWhenFinal:
//   * only Settled / Aborted / Cancelled read AT the finalized block count
//     (a terminal status at `latest` could still be reorganised away while
//     duties, and the key, are needed); an active hand is never touched;
//   * the finalized block's hash is re-checked after the status reads;
//   * the vault is opened only when there is something to erase, with a
//     deadline (FS-09); erasing writes the shared tombstone, so no other tab
//     of this profile can create a new key for the scope afterwards.
import { getAddress, type Address, type Hex } from "viem";
import { STATUS } from "../chain/matchView";
import type { TableReader } from "../chain/tableClient";
import type { SecretVault } from "../secrets/vault";
import { scopeFor } from "../game/actions";
import { VAULT_DEADLINE_MS, withDeadline } from "../util/deadline";
import { SHOWDOWN_LIBRARY } from "../config/deployment";
import { SeriesClient } from "../channel/series";

/** Terminal statuses: no transition leaves them (PokerTable). */
export const TERMINAL_STATUSES: ReadonlySet<number> = new Set([STATUS.Settled, STATUS.Aborted, STATUS.Cancelled]);

export interface KeyCleanupInput {
  reader: TableReader;
  wallet: Address;
  /** Matches seating `wallet` (e.g. the lobby's matchesFor result); not re-read here. */
  matches: readonly { matchId: Hex }[];
  vault: () => Promise<SecretVault>;
  signal?: AbortSignal;
  /**
   * FS-08 (round-6 peer review): false once the caller's context (wallet,
   * screen) is gone. With `signal` it gates every read below: a late answer
   * starts no further read (TableReader refuses it, the RPC queue withdraws a
   * queued one), and nothing further is erased.
   */
  ready?: () => boolean;
  deadlineMs?: number;
}

export interface KeyCleanupResult {
  /** The node reported a finalized block (otherwise nothing was decided). */
  finalized: boolean;
  /** Matches whose key was erased by THIS call (already erased ones are not repeated). */
  erased: Hex[];
  /**
   * repair_stability round 3 (FS-18): some given match is not (yet) decided
   * terminal at a finalized block (no finalized block, still active there,
   * finalized hash replaced), so a later call may still erase its key. The
   * lobby retries at most every LOBBY_CLEANUP_MS while it stays open.
   */
  pending: boolean;
}

export async function eraseFinalizedKeys(input: KeyCleanupInput): Promise<KeyCleanupResult> {
  const { reader, signal } = input;
  const ms = input.deadlineMs ?? VAULT_DEADLINE_MS;
  const wallet = getAddress(input.wallet);
  const gone = () => {
    if (signal?.aborted) return true;
    try {
      return input.ready ? input.ready() !== true : false;
    } catch {
      return true;
    }
  };
  // Without signal/ready the reads are issued exactly as before (no gate argument).
  const gate = signal || input.ready ? { signal, ready: () => !gone() } : undefined;
  if (input.matches.length === 0 || gone()) return { finalized: false, erased: [], pending: false };
  const fin = await reader.finalizedBlock(gate);
  if (gone()) return { finalized: false, erased: [], pending: false };
  if (!fin) return { finalized: false, erased: [], pending: true };
  const finished: Hex[] = [];
  const release = reader.deployment.release;
  const relay = release?.dependencies.sessionRelay?.address;
  const lockEnabled = !!release?.dependencies[SHOWDOWN_LIBRARY];
  const seriesCandidate = relay && lockEnabled ? new SeriesClient(reader, relay, wallet) : undefined;
  const series = seriesCandidate && await seriesCandidate.handLimit(gate ?? {}) ? seriesCandidate : undefined;
  let pending = false;
  for (const { matchId } of input.matches) {
    if (gone()) return { finalized: true, erased: [], pending: false };
    const at = await reader.getMatch(matchId, fin.number, gate);
    if (!TERMINAL_STATUSES.has(at.status)) pending = true; // may still end later
    else if (at.seats.some((s) => getAddress(s) === wallet)) {
      if (series) {
        if (!(await series.state(matchId, gate ?? {}, fin.number))?.closed) { pending = true; continue; }
      } else if (lockEnabled) {
        const close = await reader.call("showdownState", [matchId], fin.number, gate);
        if (!Array.isArray(close) || close[1] !== 0n) { pending = true; continue; }
      }
      finished.push(matchId);
    }
  }
  if (finished.length === 0 || gone()) return { finalized: true, erased: [], pending: pending && !gone() };
  // The statuses must come from the block the node still calls finalized.
  if ((await reader.blockHash(fin.number, gate)) !== fin.hash || gone()) return { finalized: true, erased: [], pending: !gone() };
  const vault = await withDeadline(input.vault(), ms, signal);
  if (gone()) return { finalized: true, erased: [], pending: false };
  const erased: Hex[] = [];
  for (const matchId of finished) {
    if (gone()) break;
    const scope = scopeFor({ reader, matchId, me: wallet });
    if (await withDeadline(vault.isErased(scope), ms, signal)) continue;
    // FS-08 (round-8 peer review): the isErased answer may arrive after the
    // lobby was left or the wallet replaced (a wallet change does not abort
    // `signal`, and withDeadline cannot stop a started erase). Re-checked here,
    // so no erase starts for a context that is gone.
    if (gone()) break;
    await withDeadline(vault.erase(scope), ms, signal);
    erased.push(matchId);
  }
  // Every finished match was handled (erased now or already erased) unless aborted.
  return { finalized: true, erased, pending: pending && !gone() };
}
