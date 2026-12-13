// Table logic without DOM (#/match/<chain>/<id>, read-only at #/verify/...).
//
// Ported from the audited frontend/src/app/table.ts with the same
// refresh pipeline and guards:
//   one canonical block -> getMatch + every log (tableClient.snapshot) ->
//   buildLedger (the Worker re-verifies every proof, deck chain, share
//   positions and openings) -> deriveDuty. Writes are blocked while the
//   ledger reports any problem. Own hole cards are decrypted locally and never
//   published before an eligible showdown.
//   FS-08 stop() aborts every preparation; writeTable's current() turns false.
//   FS-09 the vault opens lazily with a deadline; decryption never delays betting.
//   FS-10 one refresh in flight; a wallet switch supersedes it; bettingState and
//         credits are re-pinned to the snapshot hash.
//   FS-11 a hung Worker is not evidence: unverifiedLedger keeps public claims.
//   FS-16 incremental logs, one full re-read on a suspect disagreement.
//   FS-18 the match key is erased only after a terminal status at the node's
//         finalized block.
//
// New: the protocol autopilot. The duties that need no human decision
// (deposit of the common stake C, key registration, shuffle, hole/board
// shares, the eligible showdown reveal, settlement, and public timeout claims
// once a deadline has passed) are prepared and submitted by this controller,
// exactly through the same request builders and gates the manual buttons
// used. Betting stays a human decision. Rules (docs/frontend-next/AUTOMATION.md):
//   * at most one tab per (table, match, wallet) automates (Web Locks);
//   * one task at a time; a task is keyed by (status, phase, hand, seq, kind)
//     and tried at most AUTO_ATTEMPTS times; after that it waits for "다시 시도";
//   * nothing runs while the ledger has a problem, the wallet changed, the
//     screen is read-only or stopped;
//   * a fatal prover verdict (manifest/artifact integrity/unsound setup) stops
//     the autopilot for this screen;
//   * a wallet's own approval (injected wallets) is never bypassed: the request
//     goes to the wallet like a manual click would.
import { getAddress, numberToHex, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { eraseGameSession, readGameRecovery, submitGameSession, submitRelay, type GameRecoveryState,
  type GameRecoveryStatus, type RecoveryStage } from "../channel/gameSession";
import { readGasSettlement, type GasSettlement } from "../channel/gasSettlement";
import { ShowdownLockClient } from "../channel/showdownLock";
import { nextSeriesId, SeriesClient, type SeriesState } from "../channel/series";
import { SHOWDOWN_LIBRARY } from "../config/deployment";
import { decryptOwnHole } from "../crypto/opening";
import { holePositions } from "../crypto/positions";
import { ProverError, type ProverErrorKind } from "../prover/errors";
import { ERROR_TEXT, initialFlow, reduceFlow, type FlowEvent, type FlowState } from "../ui/proofFlow";
import { PHASE, STATUS, type BettingState, type MatchView } from "../chain/matchView";
import { LogCache, resolveUnconfirmed, SnapshotError, writeTable, type WriteOutcome, type WriteRequest } from "../chain/tableClient";
import type { TableEvent } from "../chain/events";
import { gateAllows, RpcError, type SendGate } from "../chain/rpc";
import { verifyRelease } from "../chain/release";
import { MATCH_KEY_MESSAGES, prepareMatchKey } from "../secrets/matchKey";
import type { SecretVault } from "../secrets/vault";
import { HoleCards, type Ticket } from "./holeCards";
import { buildLedger, otherShares, type Ledger, type Problem } from "../game/ledger";
import circuitPin from "../generated/circuit-pin.json";
import { betOptions, checkBet, deriveDuty, type BetOptions, type DutyView } from "../game/duty";
import {
  ActionError,
  actionMessage,
  actRequest,
  fundRequest,
  prepareShowdownShares,
  registerKeyRequest,
  scopeFor,
  settleRequest,
  shareRequest,
  shuffleRequest,
  timeoutRequest,
  withdrawRequest,
  type ActionContext,
  type PreparedShowdown
} from "../game/actions";
import type { AuditResult } from "../prover/messages";
import { describeOutcome } from "./outcome";
import { handResult } from "../screens/tableResult";
import { TERMINAL_STATUSES } from "./keyCleanup";
import type { AppServices, ProverPort, Session } from "./services";
import { VAULT_DEADLINE_MS, withDeadline } from "../util/deadline";
import {
  KEY_KEPT_NOTE,
  RETRIEVAL_SUSPECT,
  RETRIEVAL_TEXT,
  VAULT_UNAVAILABLE_NOTE,
  errorText,
  same,
  unverifiedLedger,
  type Tone
} from "./helpers";
import { acquireTabLock, type TabLock } from "./tabLock";

export const REFRESH_MS = 2500;
export const FINALITY_POLL_MS = 15_000;
export const SUSPECT_REREAD_MS = 15_000;
/** Automatic attempts per task before it waits for the user's "다시 시도". */
export const AUTO_ATTEMPTS = 2;
/** Pause between automatic attempts of the same task. */
export const AUTO_BACKOFF_MS = 4_000;
/** Public duties anyone may run (settle, timeout claims) are staggered by seat. */
export const PUBLIC_STAGGER_MS = 1_500;
/** A deadline must be this far behind the chain clock before a claim is automated. */
export const CLAIM_GRACE_SECONDS = 2n;

const FATAL: ReadonlySet<ProverErrorKind> = new Set(["configuration", "manifest", "artifact-integrity", "unsound-setup"]);

export type TaskKind = "fund" | "register" | "shuffle" | "shares" | "reveal" | "settle" | "timeout" | "bet" | "withdraw";
export type TaskPhase = "preparing" | "proving" | "wallet" | "confirming" | "done" | "failed";

export interface TaskState {
  kind: TaskKind;
  label: string;
  phase: TaskPhase;
  automatic: boolean;
  text?: string;
  tone?: Tone;
  at: number;
}

interface PendingBet {
  handId: number;
  seq: number;
  label: string;
  stage: "sending" | "recorded" | "checking";
  recheck?: () => ReturnType<typeof resolveUnconfirmed>;
}

export interface VerifyState {
  status: "pending" | "ok" | "retrieval" | "failed";
  text: string;
  problems: Problem[];
}

export interface TableSnapshot {
  view: MatchView;
  ledger: Ledger;
  duty: DutyView;
  chainNow: bigint;
  /** Local time (ms) the state was read; used to count a deadline down between refreshes. */
  readAt: number;
  betting?: BettingState;
  credits: bigint;
  closeAvailableAt?: bigint;
  series?: SeriesState;
  waitingForSafeFunding?: boolean;
  nextHand?: { requested: boolean; ready: boolean; eligible: boolean };
  canRecoverShowdown?: boolean;
  events: readonly TableEvent[];
  head: { number: bigint; hash: Hex };
}

export interface TableRecovery {
  state: Exclude<GameRecoveryState, "idle">;
  reason?: GameRecoveryStatus["reason"];
  snapshot?: TableSnapshot;
  revision?: string;
  stage?: RecoveryStage;
  completed?: number;
  total?: number;
}

export interface TableState {
  matchId: Hex;
  readOnly: boolean;
  me?: Address;
  walletKind?: "injected" | "anvil-dev";
  snapshot?: TableSnapshot;
  /** Own hole cards decrypted in this browser (deck index -> card). */
  ownCards: ReadonlyMap<number, number>;
  verify: VerifyState;
  keyNote?: string;
  flow: FlowState;
  task?: TaskState;
  resultElapsedMs?: number;
  gasSettlement?: GasSettlement;
  recoveryTracked?: boolean;
  recovery?: TableRecovery;
  busy: boolean;
  autopilot: { lock: "pending" | "held" | "other-tab" | "off"; stoppedReason?: string };
  /** A task that ran out of automatic attempts and waits for "다시 시도". */
  stalled?: TaskKind;
}

export interface PlannedTask {
  kind: TaskKind;
  /** Identity of the duty: (status, hand, phase, seq, kind). Attempts are counted per key. */
  key: string;
  /** Wait before running (public duties are staggered by seat). */
  delay: number;
}

/**
 * The autopilot's decision, a pure function of one verified snapshot of a
 * SEATED wallet. Betting is never planned (a human decision); nothing is
 * planned while the ledger reports a problem, except public timeout claims,
 * which the contract alone decides (as the manual button always allowed).
 */
export function planAutoTask(snap: Pick<TableSnapshot, "view" | "duty" | "ledger" | "chainNow" | "readAt">, nowMs: number): PlannedTask | undefined {
  const { view, duty, ledger, chainNow, readAt } = snap;
  const seat = duty.seat;
  if (seat === undefined) return undefined;
  const verified = ledger.problems.length === 0;
  const base = `${view.status}:${view.handId}:${view.phase}:${view.seq}`;
  const d = duty.duty;
  switch (d.kind) {
    case "fund":
    case "register":
    case "shuffle":
    case "reveal":
    case "shares":
      return verified ? { kind: d.kind, key: `${base}:${d.kind}`, delay: 0 } : undefined;
    case "settle":
      return verified ? { kind: "settle", key: `${base}:settle`, delay: seat * PUBLIC_STAGGER_MS } : undefined;
    default:
      break;
  }
  if (duty.timeoutClaimable) {
    const elapsed = BigInt(Math.max(0, Math.floor((nowMs - readAt) / 1000)));
    if (chainNow + elapsed < view.deadline + CLAIM_GRACE_SECONDS) return undefined;
    // Never against this seat itself: its own lapse is not ours to claim.
    if (duty.timeoutAutoFold === seat || duty.timeoutViolators.includes(seat)) return undefined;
    return { kind: "timeout", key: `${base}:timeout`, delay: (seat + 1) * PUBLIC_STAGGER_MS };
  }
  return undefined;
}

interface Attempt {
  count: number;
  last: number;
  eligibleAt?: number;
}

export class TableController {
  #sessionRelay: Address | false | undefined;
  #recoveryTracked = false;
  #seenReplay?: string;
  #replay?: { revision: string; started: boolean; shown: number; nextAt: number };
  #replayTimer?: ReturnType<typeof setTimeout>;
  #replayLogs?: LogCache;
  readonly #replayFrameMs: number;
  #seriesClient: SeriesClient | false | undefined;
  #handLimit?: 1 | 2;
  #seriesState?: SeriesState;
  #fundingCheckedAt = -Infinity;
  #fundingConfirmed = false;
  #syncingNext = false;
  #nextRequested = false;
  #measuredResult?: Hex;
  #syncingShowdown = false;
  #lastShowdownSync = 0;
  #showdownTryUntil?: number;
  #showdownPreparation?: { key: string; work: Promise<PreparedShowdown | undefined> };
  readonly #services: AppServices;
  readonly #scopedProver?: ProverPort;
  readonly #session: Session;
  readonly #matchId: Hex;
  readonly #readOnly: boolean;
  readonly #listeners = new Set<() => void>();
  readonly #auditCache = new Map<string, AuditResult>();
  readonly #ownCards: HoleCards;
  readonly #life = new AbortController();
  readonly #logCache: LogCache;
  #lastFullReread = -Infinity;
  #gasSettlementHead?: TableSnapshot["head"];
  #inflight: { ticket: Ticket; promise: Promise<void>; abort: AbortController } | undefined;
  #queued = false;
  #decrypting = false;
  #erasure: "idle" | "running" | "done" = "idle";
  #erasureRun: object | undefined;
  #lastFinalityCheck = -Infinity;
  #stopped = false;
  #timer: ReturnType<typeof setInterval>;
  #unsubscribe: () => void;
  #lock: TabLock | undefined;
  #lockOwner: string | undefined;
  #attempts = new Map<string, Attempt>();
  readonly #bets = new Map<Address, PendingBet>();
  #checkingBet = false;
  #autoTimer: ReturnType<typeof setTimeout> | undefined;
  #fatal: string | undefined;
  readonly #vaultMs: number;
  state: TableState;

  constructor(services: AppServices, session: Session, matchId: Hex, readOnly: boolean) {
    this.#scopedProver = services.prover.fork?.();
    this.#services = this.#scopedProver ? { ...services, prover: this.#scopedProver } : services;
    this.#session = session;
    this.#matchId = matchId;
    this.#readOnly = readOnly;
    const recording = services.deployment.chainId === 31337 && typeof location !== "undefined" &&
      new URLSearchParams(location.search).get("recording") === "1";
    this.#replayFrameMs = recording ? 1_800 : 780;
    this.#vaultMs = services.vaultDeadlineMs ?? VAULT_DEADLINE_MS;
    this.#ownCards = new HoleCards(readOnly ? undefined : session.wallet?.address);
    this.#logCache = new LogCache(matchId);
    this.state = {
      matchId,
      readOnly,
      me: this.#me(),
      walletKind: readOnly ? undefined : session.wallet?.kind,
      ownCards: new Map(),
      verify: { status: "pending", text: "공개 기록을 읽고 검증하는 중입니다.", problems: [] },
      flow: initialFlow,
      busy: false,
      autopilot: { lock: readOnly ? "off" : "pending" }
    };
    this.#unsubscribe = session.subscribe(() => {
      if (readOnly || same(this.#me(), this.#ownCards.owner)) return;
      this.#clearForWallet();
      void this.refresh();
    });
    this.#takeLock();
    void this.refresh();
    this.#timer = setInterval(() => {
      if ((!this.state.busy || this.#recoveryTracked) && !this.#inflight &&
          !(typeof document !== "undefined" && document.hidden)) void this.refresh();
    }, REFRESH_MS);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    if (this.#stopped) return;
    for (const l of this.#listeners) l();
  }

  #set(patch: Partial<TableState>): void {
    this.state = { ...this.state, ...patch };
    this.#emit();
  }

  #me(): Address | undefined {
    return this.#readOnly ? undefined : this.#session.wallet?.address;
  }

  // ---- cross-tab lock -------------------------------------------------------

  #takeLock(): void {
    const me = this.#me();
    if (this.#readOnly || !me) {
      this.#lock?.release();
      this.#lock = undefined;
      this.#lockOwner = undefined;
      if (!this.#readOnly) this.state = { ...this.state, autopilot: { lock: "pending" } };
      return;
    }
    if (this.#lock && same(this.#lockOwner, me)) return;
    this.#lock?.release();
    const lock = acquireTabLock(`mp:autopilot:${this.#services.deployment.chainId}:${this.#services.reader.table}:${this.#matchId}:${me.toLowerCase()}`);
    this.#lock = lock;
    this.#lockOwner = me;
    this.state = { ...this.state, autopilot: { lock: "pending" } };
    void lock.ready.then((held) => {
      if (this.#stopped || this.#lock !== lock) return;
      this.#set({ autopilot: { lock: held ? "held" : "other-tab", ...(this.#fatal ? { stoppedReason: this.#fatal } : {}) } });
      if (held) this.#scheduleAuto(0);
    });
  }

  // ---- wallet switch ----------------------------------------------------------

  #clearForWallet(): void {
    this.#ownCards.reset(this.#me());
    this.#seriesClient = undefined;
    this.#handLimit = undefined;
    this.#seriesState = undefined;
    this.#nextRequested = false;
    this.#showdownPreparation = undefined;
    this.#erasure = "idle";
    this.#erasureRun = undefined;
    this.#lastFinalityCheck = -Infinity;
    this.#gasSettlementHead = undefined;
    this.#attempts.clear();
    this.state = {
      ...this.state,
      me: this.#me(),
      walletKind: this.#session.wallet?.kind,
      snapshot: undefined,
      gasSettlement: undefined,
      ownCards: new Map(),
      keyNote: undefined,
      task: undefined,
      stalled: undefined,
      verify: { status: "pending", text: "지갑이 바뀌어 테이블을 다시 읽고 검증합니다.", problems: [] }
    };
    this.#takeLock();
    this.#emit();
  }

  // ---- own cards / key erase --------------------------------------------------

  #openVault(): Promise<SecretVault> {
    return withDeadline(this.#services.vault(), this.#vaultMs, this.#life.signal);
  }

  #publishCards(): void {
    const owner = this.#ownCards.owner;
    const snap = this.state.snapshot;
    const out = new Map<number, number>();
    if (owner && snap && !snap.waitingForSafeFunding) {
      const seat = snap.duty.seat;
      if (seat !== undefined) {
        for (const i of holePositions(snap.view.seatCount, seat)) {
          const c = this.#ownCards.get(i);
          if (c !== undefined) out.set(i, c);
        }
      }
    }
    this.state = { ...this.state, ownCards: out };
  }

  async #decryptOwn(view: MatchView, ledger: Ledger, seat: number, ticket: Ticket): Promise<void> {
    if (ledger.problems.length > 0 || ledger.shuffles !== view.seatCount) return;
    const wallet = ticket.owner;
    if (!wallet || !same(view.seats[seat], wallet)) return;
    const holes = holePositions(view.seatCount, seat).filter((i) => !this.#ownCards.has(i));
    if (holes.length === 0) return;
    const pk = view.playerPks[seat];
    if (pk[0] === 0n && pk[1] === 0n) return;
    const math = await this.#services.math();
    let vault: SecretVault;
    try {
      vault = await this.#openVault();
    } catch {
      if (this.#ownCards.current(ticket) && !this.#stopped) this.#set({ keyNote: VAULT_UNAVAILABLE_NOTE });
      return;
    }
    if (!this.#ownCards.current(ticket) || this.#stopped) return;
    const key = await withDeadline(
      prepareMatchKey({
        vault,
        scope: scopeFor({ reader: this.#services.reader, matchId: this.#matchId, me: wallet }),
        publicKey: (secret) => math.publicKey(secret),
        registered: [pk[0].toString(), pk[1].toString()]
      }),
      this.#vaultMs,
      this.#life.signal
    );
    if (!this.#ownCards.current(ticket) || this.#stopped) return;
    this.state = { ...this.state, keyNote: key.status === "resumed" ? undefined : MATCH_KEY_MESSAGES[key.status] };
    if (key.status !== "resumed") return;
    for (const index of holes) {
      const r = decryptOwnHole(math, {
        seatCount: view.seatCount,
        seat,
        index,
        ciphertext: ledger.deck[index],
        otherShares: otherShares(ledger, index, seat),
        secret: key.secret
      });
      if (r.status === "opened") this.#ownCards.set(ticket, index, r.card);
    }
  }

  #decryptInBackground(view: MatchView, ledger: Ledger, seat: number, ticket: Ticket): void {
    if (this.#decrypting || this.#stopped) return;
    this.#decrypting = true;
    const before = this.#ownCards.size;
    void this.#decryptOwn(view, ledger, seat, ticket)
      .catch(() => {
        if (this.#ownCards.current(ticket) && !this.#stopped) this.state = { ...this.state, keyNote: VAULT_UNAVAILABLE_NOTE };
      })
      .finally(() => {
        this.#decrypting = false;
        if (!this.#stopped && this.#ownCards.current(ticket)) {
          if (this.#ownCards.size !== before) this.#publishCards();
          this.#emit();
        }
      });
  }

  async #eraseWhenFinal(ticket: Ticket, wallet: Address): Promise<void> {
    if (this.#erasure !== "idle" || this.#readOnly || Date.now() - this.#lastFinalityCheck < FINALITY_POLL_MS) return;
    const run = {};
    this.#erasureRun = run;
    this.#erasure = "running";
    this.#lastFinalityCheck = Date.now();
    let done = false;
    const { reader } = this.#services;
    const fence = { signal: this.#life.signal, ready: () => !this.#stopped && this.#ownCards.current(ticket) };
    try {
      const fin = await reader.finalizedBlock(fence);
      if (!fin || this.#stopped || !this.#ownCards.current(ticket)) return;
      const final = await reader.getMatch(this.#matchId, fin.number, fence);
      if (!TERMINAL_STATUSES.has(final.status) || (await reader.blockHash(fin.number, fence)) !== fin.hash) return;
      if (this.#seriesClient && this.#seriesState) {
        const series = await this.#seriesClient.state(this.#matchId, fence, fin.number);
        if (!series?.closed) return;
      } else if ((await this.#showdownLock(wallet)?.lookup(fence, fin.number))?.availableAt) return;
      if (this.#stopped || !this.#ownCards.current(ticket)) return;
      const vault = await this.#openVault();
      if (this.#life.signal.aborted || !fence.ready() || !same(this.#me(), wallet)) return;
      await withDeadline(vault.erase(scopeFor({ reader, matchId: this.#matchId, me: wallet })), this.#vaultMs, this.#life.signal);
      if (this.#sessionRelay) await eraseGameSession(this.#services.deployment.chainId, reader.table, this.#seriesState?.root ?? this.#matchId, wallet);
      done = true;
      if (this.#ownCards.current(ticket) && !this.#stopped) this.#set({ keyNote: MATCH_KEY_MESSAGES.erased });
    } catch {
      // Retried on a later refresh; the key stays until a finalized read succeeds.
    } finally {
      if (this.#erasureRun === run) {
        this.#erasure = done ? "done" : "idle";
        this.#erasureRun = undefined;
      }
      if (!done && this.#ownCards.current(ticket) && !this.#stopped && this.state.keyNote === undefined) this.#set({ keyNote: KEY_KEPT_NOTE });
    }
  }

  // ---- refresh ----------------------------------------------------------------

  async #refreshGasSettlement(snapshot: TableSnapshot, wallet: Address, relay: Address, gate: SendGate) {
    const { reader } = this.#services;
    try {
      const cached = this.#gasSettlementHead;
      if (cached && cached.number <= snapshot.head.number && (await reader.blockHash(cached.number, gate)) === cached.hash) return;
      if (!gateAllows(gate)) return;
      this.#gasSettlementHead = undefined;
      if (cached) this.#set({ gasSettlement: { status: "checking" } });

      const gasSettlement = await readGasSettlement(reader, {
        relay, wallet, matchId: this.#matchId, budgetId: snapshot.series?.root ?? this.#matchId,
        head: snapshot.head, events: snapshot.events, gate
      });
      if (!gateAllows(gate)) return;
      if (gasSettlement.status === "settled" || gasSettlement.status === "none") this.#gasSettlementHead = snapshot.head;
      if (gasSettlement.status !== this.state.gasSettlement?.status) this.#set({ gasSettlement });
    } catch {
      if (gateAllows(gate) && this.state.gasSettlement?.status !== "unavailable") {
        this.#gasSettlementHead = undefined;
        this.#set({ gasSettlement: { status: "unavailable" } });
      }
    }
  }

  #showdownLock(wallet: Address) {
    const { deployment, reader } = this.#services;
    if (!this.#sessionRelay || !deployment.release?.dependencies[SHOWDOWN_LIBRARY]) return undefined;
    const series = this.#seriesClient && this.#seriesState ? { client: this.#seriesClient, root: this.#seriesState.root } : undefined;
    return new ShowdownLockClient(reader, this.#sessionRelay, this.#matchId, wallet, series);
  }

  #syncShowdown(lock: ShowdownLockClient, snapshot: TableSnapshot, ticket: Ticket) {
    if (this.state.recovery || this.#syncingShowdown || Date.now() - this.#lastShowdownSync < 1800 ||
        (snapshot.view.phase !== PHASE.Showdown && snapshot.view.status !== STATUS.Active &&
          !snapshot.closeAvailableAt && !(snapshot.series && snapshot.series.root !== this.#matchId && !snapshot.series.closed))) return;
    this.#syncingShowdown = true;
    this.#lastShowdownSync = Date.now();
    const gate = { signal: this.#life.signal, ready: () => !this.#stopped && !this.state.recovery && this.#ownCards.current(ticket) };
    void lock.sync(snapshot, gate).catch(() => {
      // The ordinary safe-block reveal remains available during coordination failures.
    }).finally(() => { this.#syncingShowdown = false; });
  }

  #syncNext(client: SeriesClient, series: SeriesState, ticket: Ticket) {
    if (this.state.recovery || this.#syncingNext || series.root !== this.#matchId || series.closed || !this.#nextRequested) return;
    this.#syncingNext = true;
    const gate = { signal: this.#life.signal, ready: () => !this.#stopped && !this.state.recovery && this.#ownCards.current(ticket) };
    void client.coordinate(series.root, series.current, gate).catch(() => undefined).finally(() => { this.#syncingNext = false; });
  }

  #prepareShowdown(ctx: ActionContext, positions: readonly number[]): Promise<PreparedShowdown | undefined> {
    const { view, me, seat } = ctx;
    const key = [me, view.handId, view.seq, view.deckRoot, ...view.playerPks[seat], ...positions].join(":");
    if (this.#showdownPreparation?.key === key) return this.#showdownPreparation.work;
    const work = prepareShowdownShares({ ...ctx, onStage: undefined }, positions).catch(() => undefined);
    this.#showdownPreparation = { key, work };
    return work;
  }

  async #audited(view: MatchView, events: readonly TableEvent[], signal: AbortSignal): Promise<Ledger> {
    const math = await this.#services.math();
    try {
      return await buildLedger({
        chainId: this.#services.deployment.chainId,
        table: this.#services.reader.table,
        matchId: this.#matchId,
        view,
        events,
        math,
        keyedShuffle: circuitPin.protocolVersion === 2,
        audit: (circuit, expected, logged, calldata) => this.#services.prover.audit(circuit, expected, logged, calldata, { signal }),
        cache: this.#auditCache
      });
    } catch (error) {
      if (error instanceof ProverError && error.kind !== "cancelled") return unverifiedLedger(view.seatCount, error.kind);
      throw error;
    }
  }

  #refreshReplay(delay: number): void {
    if (this.#replayTimer !== undefined) clearTimeout(this.#replayTimer);
    this.#replayTimer = setTimeout(() => {
      this.#replayTimer = undefined;
      void this.refresh();
    }, delay);
  }

  /** Read confirmed frames in order while keeping the last playable state fenced. */
  async #showRecovery(status: GameRecoveryStatus, ticket: Ticket, gate: SendGate & { signal: AbortSignal }): Promise<boolean> {
    const progress = status.progress;
    const previous = this.state.recovery;
    if (progress && progress.revision !== this.#replay?.revision &&
        (status.state !== "idle" || this.state.snapshot && progress.revision !== this.#seenReplay)) {
      this.#replay = { revision: progress.revision, started: false, shown: 0, nextAt: 0 };
      this.#replayLogs = new LogCache(this.#matchId);
    }
    const replay = progress && this.#replay?.revision === progress.revision ? this.#replay : undefined;
    const activeProgress = replay ? progress : undefined;
    if (status.state === "idle" && (!replay || replay.shown >= (activeProgress?.frames.length ?? 0))) {
      this.#seenReplay = progress?.revision ?? this.#seenReplay;
      this.#replay = undefined;
      this.#replayLogs = undefined;
      return false;
    }

    const state = status.state === "blocked" ? "blocked" : "recovering";
    if (!previous) this.#scopedProver?.cancel();
    const frame = replay?.started ? activeProgress?.frames[replay.shown] : undefined;
    const stage = frame?.stage ?? activeProgress?.stage;
    const recovery: TableRecovery = {
      state, reason: status.reason, snapshot: previous?.revision === activeProgress?.revision ? previous?.snapshot : undefined,
      revision: activeProgress?.revision,
      stage, completed: replay?.shown, total: activeProgress?.total
    };
    if (!previous || previous.state !== state || previous.reason !== status.reason ||
        previous.revision !== recovery.revision || (!frame && previous.stage !== stage)) {
      this.#set({ recovery });
    }
    if (replay?.started && !frame) return true;
    if (replay && replay.nextAt > Date.now()) {
      this.#refreshReplay(replay.nextAt - Date.now());
      return true;
    }

    const { reader, deployment } = this.#services;
    const anchor = frame ?? (!replay?.started ? activeProgress?.base : undefined);
    const first = !replay?.started && activeProgress?.frames[0];
    const at = anchor ? BigInt(anchor.block) : first && BigInt(first.block) > deployment.deploymentBlock
      ? BigInt(first.block - 1) : undefined;
    try {
      const cache = this.#replayLogs ??= new LogCache(this.#matchId);
      const { head, view, events } = await reader.snapshot(this.#matchId, cache, gate, at);
      if (!gateAllows(gate) || anchor && head.hash !== anchor.hash) return true;
      const [ledger, betting] = await Promise.all([
        this.#audited(view, events, gate.signal),
        view.status === STATUS.Active && view.phase === PHASE.Bet
          ? reader.bettingState(this.#matchId, view.seatCount, head.number, gate) : undefined
      ]);
      if (!gateAllows(gate) || await reader.blockHash(head.number, gate) !== head.hash || !gateAllows(gate)) return true;
      const snapshot: TableSnapshot = {
        view, ledger, betting, events, head, credits: 0n, chainNow: head.timestamp, readAt: Date.now(),
        duty: deriveDuty(view, ticket.owner, head.timestamp, ledger.showdownForfeits)
      };
      if (replay) {
        replay.started = true;
        if (frame) replay.shown++;
        replay.nextAt = Date.now() + this.#replayFrameMs;
      }
      this.#set({ recovery: { ...recovery, snapshot, completed: replay?.shown } });
      if (replay && (replay.shown < (activeProgress?.frames.length ?? 0) || status.state === "idle")) {
        this.#refreshReplay(this.#replayFrameMs);
      }
    } catch {
      // Keep the last confirmed frame while the read endpoint catches up.
    }
    return true;
  }

  async #load(ticket: Ticket, signal: AbortSignal): Promise<void> {
    const { reader, deployment } = this.#services;
    const stale = () => this.#stopped || signal.aborted || !this.#ownCards.current(ticket);
    const gate = { signal, ready: () => !stale() };
    try {
      const relayConfigured = !this.#readOnly && (this.#sessionRelay || deployment.release?.dependencies.sessionRelay);
      const recovery = relayConfigured
        ? await readGameRecovery(deployment.admissionUrl, this.#matchId, gate).catch(() => undefined)
        : undefined;
      if (stale()) return;
      this.#recoveryTracked ||= recovery?.tracked === true;
      if (recovery && await this.#showRecovery(recovery, ticket, gate)) return;
      if (stale()) return;
      if (this.#recoveryTracked && !recovery?.tracked) {
        if (!this.state.recovery) this.#set({ recovery: { state: "checking" } });
        return;
      }
      let snap = await reader.snapshot(this.#matchId, this.#logCache, gate);
      if (stale()) return;
      if (recovery?.anchor) {
        const block = BigInt(recovery.anchor.block);
        const observed = block > snap.head.number ? undefined : await reader.blockHash(block, gate).catch(() => undefined);
        if (observed !== recovery.anchor.hash) {
          if (!stale() && !this.state.recovery) this.#set({ recovery: { state: "checking" } });
          return;
        }
        if (stale()) return;
      }
      const lastView = this.state.snapshot?.view;
      if (this.#recoveryTracked && lastView && (snap.view.status < lastView.status || snap.view.seq < lastView.seq)) {
        if (!this.state.recovery) this.#set({ recovery: { state: "checking" } });
        return;
      }
      let ledger = await this.#audited(snap.view, snap.events, signal);
      if (stale()) return;
      const suspect = () => ledger.problems.some((p) => RETRIEVAL_SUSPECT.has(p.code));
      if (suspect() && Date.now() - this.#lastFullReread >= SUSPECT_REREAD_MS) {
        this.#lastFullReread = Date.now();
        this.#logCache.reset();
        snap = await reader.snapshot(this.#matchId, this.#logCache, gate);
        if (stale()) return;
        ledger = await this.#audited(snap.view, snap.events, signal);
        if (stale()) return;
      }
      if (!suspect()) this.#lastFullReread = -Infinity;
      const { head, view } = snap;
      const previous = this.state.snapshot;
      if (this.state.recovery || previous && (view.seq < previous.view.seq || head.number < previous.head.number ||
          (head.number === previous.head.number && head.hash !== previous.head.hash))) {
        this.#attempts.clear();
        this.#bets.clear();
        this.#showdownTryUntil = undefined;
        this.#fundingConfirmed = false;
        this.#fundingCheckedAt = -Infinity;
      }
      if (previous && previous.view.phase >= PHASE.HoleShares && previous.view.deckRoot !== view.deckRoot) {
        this.#ownCards.reset(ticket.owner);
        ticket = this.#ownCards.ticket();
      }
      if (view.phase !== PHASE.Showdown || view.status !== STATUS.Active) this.#showdownPreparation = undefined;
      if (view.phase === PHASE.Showdown) this.#showdownTryUntil ??= Date.now() + 15_000;
      if (!this.#readOnly && this.#sessionRelay === undefined) {
        const { deployment } = this.#services;
        const relay = deployment.chainId === 421614 ? deployment.release?.dependencies.sessionRelay?.address
          : await reader.call("sessionRelay", [], head.number, gate).catch(() => undefined);
        if (stale()) return;
        this.#sessionRelay = typeof relay === "string" && relay !== zeroAddress ? getAddress(relay) : false;
      }
      const wallet = ticket.owner;
      if (wallet && this.#sessionRelay && this.#seriesClient === undefined) {
        const seriesClient = new SeriesClient(reader, this.#sessionRelay, wallet);
        const limit = await seriesClient.handLimit(gate);
        if (stale()) return;
        this.#handLimit = limit;
        this.#seriesClient = limit ? seriesClient : false;
      }
      const client = this.#seriesClient;
      const series = client ? await client.state(this.#matchId, gate, head.number) : undefined;
      if (stale()) return;
      this.#seriesState = series;
      const dealingOrPlaying = view.status === STATUS.Active && view.phase >= PHASE.HoleShares;
      if (client && series && dealingOrPlaying &&
          !this.#fundingConfirmed && Date.now() - this.#fundingCheckedAt >= 4500) {
        this.#fundingCheckedAt = Date.now();
        this.#fundingConfirmed = await client.fundingIsSafe(series.root, view.seats, view.stakeWei, gate).catch(() => false);
        if (stale()) return;
      }
      const lock = wallet && this.#showdownLock(wallet);
      const locked = lock ? await lock.lookup(gate, head.number) : undefined;
      let events = snap.events;
      if (lock && locked?.checkpoint !== zeroHash) {
        const recovered = await lock.recoveryEvents(events);
        if (recovered) {
          events = recovered;
          ledger = await this.#audited(view, events, signal);
        }
      }
      const canRecoverShowdown = lock && locked?.checkpoint === zeroHash &&
        (view.status === STATUS.Active || !!locked.availableAt || (series && series.root !== this.#matchId && !series.closed)) &&
        !!(await lock.saved())?.signatures;
      const local = this.#handLimit === 2 && client && series ? await client.saved(this.#matchId) : undefined;
      if (stale()) return;
      this.#nextRequested = !!local;
      const minimum = this.#handLimit === 2 && series?.root === this.#matchId && view.status === STATUS.Settled && series.current === this.#matchId
        ? await reader.call("minimumMaxWei", [], head.number, gate) : undefined;
      const duty = deriveDuty(view, wallet, head.timestamp, ledger.showdownForfeits);
      const betting =
        view.status === STATUS.Active && view.phase === PHASE.Bet ? await reader.bettingState(this.#matchId, view.seatCount, head.number, gate) : undefined;
      if (stale()) return;
      const credits = wallet ? await reader.bigintView("credits", [wallet], head.number, gate) : 0n;
      if (stale()) return;
      if ((await reader.blockHash(head.number, gate)) !== head.hash) throw new SnapshotError("reorg");
      if (stale()) return;
      const problems = ledger.problems;
      const relayForSettlement = wallet && duty.seat !== undefined && TERMINAL_STATUSES.has(view.status) && this.#sessionRelay;
      if (!relayForSettlement) this.#gasSettlementHead = undefined;
      this.state = {
        ...this.state,
        recoveryTracked: this.#recoveryTracked,
        recovery: undefined,
        gasSettlement: relayForSettlement ? this.state.gasSettlement ?? { status: "checking" } : undefined,
        snapshot: {
          view,
          ledger,
          duty,
          chainNow: head.timestamp,
          readAt: Date.now(),
          ...(betting ? { betting } : {}),
          credits,
          ...(locked?.availableAt && (!series || series.current === this.#matchId) ? { closeAvailableAt: locked.availableAt } : {}),
          ...(series ? { series, waitingForSafeFunding: dealingOrPlaying && !this.#fundingConfirmed } : {}),
          ...(this.#handLimit === 2 && series && series.root === this.#matchId && !series.closed ? { nextHand: {
            requested: !!local, ready: !!local?.signatures && series.current === nextSeriesId(series.root),
            eligible: typeof minimum === "bigint" && series.balances.every((amount) => amount >= minimum)
          }} : {}),
          ...(canRecoverShowdown ? { canRecoverShowdown: true } : {}),
          events,
          head: { number: head.number, hash: head.hash }
        },
        verify:
          problems.length === 0
            ? { status: "ok", text: `검증 완료 · 증명 ${ledger.auditedProofs}개`, problems: [] }
            : { status: "failed", text: `검증 문제 ${problems.length}건 · 제출을 멈췄습니다`, problems }
      };
      this.#publishCards();
      this.#emit();
      if (client && series && this.#handLimit === 2) this.#syncNext(client, series, ticket);
      if (lock && this.state.snapshot) this.#syncShowdown(lock, this.state.snapshot, ticket);
      if (wallet && duty.seat !== undefined) {
        if (!this.state.snapshot?.waitingForSafeFunding) this.#decryptInBackground(view, ledger, duty.seat, ticket);
        if (TERMINAL_STATUSES.has(view.status)) void this.#eraseWhenFinal(ticket, wallet);
      }
      this.#scheduleAuto(0);
      const settlementSnapshot = this.state.snapshot;
      if (relayForSettlement && wallet && settlementSnapshot) await this.#refreshGasSettlement(settlementSnapshot, wallet, relayForSettlement, gate);
    } catch (error) {
      if (stale()) return;
      const retrieval = error instanceof SnapshotError || error instanceof RpcError;
      const text =
        error instanceof ProverError ? ERROR_TEXT[error.kind] : retrieval ? RETRIEVAL_TEXT : "테이블 상태를 읽거나 검증하지 못해 제출을 멈췄습니다.";
      const snapshot = this.state.snapshot
        ? { ...this.state.snapshot, ledger: { ...this.state.snapshot.ledger, problems: [{ code: "refresh", text: "최신 상태 검증 실패" }] } }
        : undefined;
      this.#set({
        ...(snapshot ? { snapshot } : {}),
        verify: { status: retrieval ? "retrieval" : "failed", text, problems: snapshot?.ledger.problems ?? [] }
      });
    }
  }

  refresh(queue = false): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    const ticket = this.#ownCards.ticket();
    if (this.#inflight && this.#ownCards.current(this.#inflight.ticket)) {
      if (queue) this.#queued = true;
      return this.#inflight.promise;
    }
    this.#inflight?.abort.abort();
    const abort = new AbortController();
    const onStop = () => abort.abort();
    this.#life.signal.addEventListener("abort", onStop, { once: true });
    const run: Promise<void> = this.#load(ticket, abort.signal).finally(() => {
      this.#life.signal.removeEventListener("abort", onStop);
      if (this.#inflight?.promise !== run) return;
      this.#inflight = undefined;
      if (this.#queued && !this.#stopped) {
        this.#queued = false;
        void this.refresh();
      }
    });
    this.#inflight = { ticket, promise: run, abort };
    return run;
  }

  // ---- writes -------------------------------------------------------------------

  #dispatch(event: FlowEvent): void {
    this.state = { ...this.state, flow: reduceFlow(this.state.flow, event) };
    this.#emit();
  }

  #task(kind: TaskKind, label: string, phase: TaskPhase, automatic: boolean, text?: string, tone?: Tone): void {
    this.#set({ task: { kind, label, phase, automatic, at: Date.now(), ...(text ? { text } : {}), ...(tone ? { tone } : {}) } });
  }

  /** Seated write with a builder (deposit, proofs, betting). Returns whether it was mined. */
  async #submit(
    kind: TaskKind,
    label: string,
    build: (ctx: ActionContext) => Promise<WriteRequest> | WriteRequest,
    proving: boolean,
    automatic: boolean,
    direct = false
  ): Promise<boolean> {
    const snap = this.state.snapshot;
    if (this.#stopped || this.state.busy || this.state.recovery || !snap || !this.#session.wallet || snap.duty.seat === undefined) return false;
    const wallet = this.#session.wallet;
    const ticket = this.#ownCards.ticket();
    if (!same(ticket.owner, wallet.address)) return false;
    const bet: PendingBet | undefined = kind === "bet"
      ? { handId: snap.view.handId, seq: snap.view.seq, label, stage: "sending" }
      : undefined;
    if (bet) {
      if (this.pendingBet()) return false;
      this.#bets.set(wallet.address, bet);
    }
    this.state = { ...this.state, busy: true };
    this.#task(kind, label, proving ? "proving" : "preparing", automatic);
    let mined = false;
    try {
      const fallbackShowdown = this.#services.showdown?.(this.#matchId, wallet.address);
      const lock = this.#showdownLock(wallet.address);
      const { series } = snap;
      const seriesClient = this.#seriesClient;
      const ctx: ActionContext = {
        reader: this.#services.reader,
        matchId: this.#matchId,
        me: wallet.address,
        seat: snap.duty.seat,
        view: snap.view,
        ledger: snap.ledger,
        math: await this.#services.math(),
        prover: this.#services.prover,
        vault: () => this.#openVault(),
        vaultDeadlineMs: this.#vaultMs,
        signal: this.#life.signal,
        onStage: (stage) => this.#dispatch({ type: "stage", stage }),
        ...(series && seriesClient ? {
          confirmHoleShareFunding: async () =>
            await seriesClient.fundingIsSafe(series.root, snap.view.seats, snap.view.stakeWei, {
              signal: this.#life.signal,
              ready: () => !this.#stopped && this.#ownCards.current(ticket) && this.#session.wallet === wallet
            }).catch(() => false)
              ? undefined : "이 매치에 사용할 담보가 확인되면 개인 카드를 배분합니다."
        } : {}),
        showdown: lock && fallbackShowdown ? lock.authority(fallbackShowdown, this.#showdownTryUntil ?? 0) : fallbackShowdown
      };
      if (proving) this.#dispatch({ type: "start" });
      const request = await build(ctx);
      if (proving) this.#dispatch({ type: "done", summary: "로컬 검증 통과" });
      if (this.#stopped) return false;
      if (!this.#ownCards.current(ticket) || this.#session.wallet !== wallet) {
        this.#task(kind, label, "failed", automatic, "준비하는 동안 지갑이 바뀌어 보내지 않았습니다.", "warn");
        return false;
      }
      const relay = this.#sessionRelay;
      const { reader, deployment } = this.#services;
      const deps = this.#session.writeDeps(reader, wallet, () => !this.#stopped && !this.state.recovery && this.#ownCards.current(ticket), this.#life.signal);
      if (relay && kind !== "fund" && (!direct || this.#recoveryTracked)) {
        deps.relaySend = (data, gate) => submitGameSession({ api: deployment.admissionUrl, chainId: deployment.chainId,
          relay, table: reader.table, matchId: this.#matchId, signingMatch: this.#seriesState?.root,
          player: wallet.address, data, gate });
      }
      this.#task(kind, label, wallet.kind === "injected" && !deps.relaySend ? "wallet" : "confirming", automatic);
      const outcome = await writeTable(
        deps,
        request
      );
      if (bet) {
        if (outcome.status === "mined") bet.stage = "recorded";
        if (outcome.status === "unconfirmed") {
          const check = outcome.check.status;
          if (check === "mined" || check === "recorded" || check === "moved") bet.stage = "recorded";
          else if (check === "pending" || check === "unknown") bet.stage = "checking";
        }
        if (bet.stage !== "sending") {
          const hash = outcome.status === "mined" || outcome.status === "unconfirmed" ? outcome.hash : undefined;
          bet.recheck = () => resolveUnconfirmed(deps, request, hash);
        }
      }
      mined = this.#finish(kind, label, automatic, outcome);
    } catch (error) {
      let text: string;
      if (error instanceof ProverError) {
        this.#dispatch({ type: "error", kind: error.kind });
        text = ERROR_TEXT[error.kind];
        if (FATAL.has(error.kind)) this.#stopAutopilot(text);
      } else if (error instanceof ActionError) {
        if (error.reason === "checkpoint-wait") {
          const planned = planAutoTask(snap, Date.now());
          if (planned?.kind === "reveal") this.#attempts.set(planned.key, { count: 0, last: Date.now() });
          if (!this.#stopped) this.#task(kind, label, "failed", automatic, actionMessage(error), "info");
          return false;
        }
        if (proving) this.#dispatch({ type: "error", kind: "invalid-statement" });
        text = actionMessage(error);
      } else if (error instanceof RangeError) {
        if (proving) this.#dispatch({ type: "error", kind: "invalid-statement" });
        text = "허용되지 않은 위치의 조각 요청을 막았습니다. 아무것도 보내지 않았습니다.";
      } else {
        if (proving) this.#dispatch({ type: "error", kind: "internal" });
        text = errorText(error);
      }
      if (!this.#stopped) this.#task(kind, label, "failed", automatic, text, "error");
    } finally {
      if (bet?.stage === "sending") this.#bets.delete(wallet.address);
      this.state = { ...this.state, busy: false };
      this.#emit();
      await this.refresh(true);
    }
    return mined;
  }

  /** Writes that need no seat (settle and timeout claims are public; withdraw is per wallet). */
  async #submitAny(kind: TaskKind, request: WriteRequest, verified: boolean, automatic: boolean): Promise<boolean> {
    if (this.#stopped || this.#readOnly || this.state.busy || this.state.recovery || !this.#session.wallet) return false;
    const snap = this.state.snapshot;
    if (verified && (!snap || snap.ledger.problems.length > 0)) return false;
    const wallet = this.#session.wallet;
    const ticket = this.#ownCards.ticket();
    if (!same(ticket.owner, wallet.address)) return false;
    this.state = { ...this.state, busy: true };
    const { reader, deployment } = this.#services;
    const deps = this.#session.writeDeps(reader, wallet, () => !this.#stopped && !this.state.recovery && this.#ownCards.current(ticket), this.#life.signal);
    if (this.#sessionRelay && snap && (kind === "settle" || kind === "timeout")) {
      if (request.functionName === "finalizeClose" && this.#recoveryTracked) {
        deps.relaySend = (_data, gate) => submitRelay(deployment.admissionUrl, "finalize-close", { matchId: this.#matchId }, gate);
      } else if (request.functionName !== "finalizeClose" && (automatic || this.#recoveryTracked)) {
        deps.relaySend = (_data, gate) => submitRelay(deployment.admissionUrl, "finalize", {
          matchId: this.#matchId, seq: snap.view.seq, timeout: kind === "timeout"
        }, gate);
      }
    }
    this.#task(kind, request.label, wallet.kind === "injected" && !deps.relaySend ? "wallet" : "confirming", automatic);
    let mined = false;
    try {
      const outcome = await writeTable(
        deps,
        request
      );
      mined = this.#finish(kind, request.label, automatic, outcome);
    } catch (error) {
      if (!this.#stopped) this.#task(kind, request.label, "failed", automatic, errorText(error), "error");
    } finally {
      this.state = { ...this.state, busy: false };
      this.#emit();
      await this.refresh(true);
    }
    return mined;
  }

  #finish(kind: TaskKind, label: string, automatic: boolean, outcome: WriteOutcome): boolean {
    if (this.#stopped) return false;
    if (outcome.status === "mined") {
      this.#task(kind, label, "done", automatic, undefined, "ok");
      return true;
    }
    // A public duty someone else already ran is refused by the pre-send
    // simulation (nothing sent): that is the normal race, not a failure.
    if (outcome.status === "rejected" && (kind === "settle" || kind === "timeout")) {
      this.#task(kind, label, "done", automatic, "다른 참가자가 먼저 처리했습니다.", "info");
      return false;
    }
    const d = describeOutcome(outcome);
    this.#task(kind, label, "failed", automatic, d.text, d.tone);
    return false;
  }

  // ---- autopilot ----------------------------------------------------------------

  #stopAutopilot(reason: string): void {
    this.#fatal = reason;
    this.state = { ...this.state, autopilot: { ...this.state.autopilot, stoppedReason: reason } };
  }

  #scheduleAuto(delay: number): void {
    if (this.#stopped || this.#readOnly) return;
    if (this.#autoTimer !== undefined) clearTimeout(this.#autoTimer);
    this.#autoTimer = setTimeout(() => {
      this.#autoTimer = undefined;
      void this.#automate();
    }, delay);
  }

  /** What the autopilot would run now, or undefined. */
  plannedTask(): PlannedTask | undefined {
    const snap = this.state.snapshot;
    if (!snap || this.#readOnly || this.state.recovery || !this.#session.wallet) return undefined;
    if (snap.canRecoverShowdown && snap.view.phase !== PHASE.Showdown) return undefined;
    if (snap.duty.duty.kind === "shares" && snap.waitingForSafeFunding) return undefined;
    return planAutoTask(snap, Date.now());
  }

  async #automate(): Promise<void> {
    if (this.#stopped || this.#readOnly || this.state.busy || this.#fatal) return;
    if (!this.#lock?.held) return;
    const planned = this.plannedTask();
    if (!planned) {
      if (this.state.stalled) this.#set({ stalled: undefined });
      return;
    }
    const now = Date.now();
    const attempt = this.#attempts.get(planned.key) ?? { count: 0, last: 0, eligibleAt: now + planned.delay };
    this.#attempts.set(planned.key, attempt);
    if (attempt.count >= AUTO_ATTEMPTS) {
      if (this.state.stalled !== planned.kind) this.#set({ stalled: planned.kind });
      return;
    }
    const wait = Math.max((attempt.eligibleAt ?? now) - now, attempt.last > 0 ? attempt.last + AUTO_BACKOFF_MS - now : 0);
    if (wait > 0) {
      // Re-planned after the wait: the state (or the key) may have moved meanwhile.
      if (this.#autoTimer === undefined) this.#scheduleAuto(wait);
      return;
    }
    this.#attempts.set(planned.key, { count: attempt.count + 1, last: now });
    await this.#run(planned.kind, true);
  }

  /** Runs `kind` for the current duty (automatic or the "다시 시도" fallback). */
  async #run(kind: TaskKind, automatic: boolean, direct = false): Promise<boolean> {
    const snap = this.state.snapshot;
    if (!snap) return false;
    const d = snap.duty.duty;
    const { reader } = this.#services;
    switch (kind) {
      case "fund":
        return d.kind === "fund" ? this.#submit("fund", "예치 확정", (ctx) => fundRequest(ctx), false, automatic) : false;
      case "register":
        return d.kind === "register" ? this.#submit("register", "게임 키 등록", registerKeyRequest, true, automatic) : false;
      case "shuffle":
        return d.kind === "shuffle" ? this.#submit("shuffle", "카드 셔플", shuffleRequest, true, automatic) : false;
      case "shares":
        return d.kind === "shares"
          ? this.#submit("shares", d.share.phase === "hole" ? "카드 배분" : "공개 카드 열기", (ctx) => shareRequest(ctx, d.share, d.positions), true, automatic)
          : false;
      case "reveal":
        return d.kind === "reveal"
          ? this.#submit("reveal", "쇼다운 공개", (ctx) => {
              const prepared = this.#showdownLock(ctx.me) && ctx.showdown ? this.#prepareShowdown(ctx, d.positions) : undefined;
              return shareRequest(ctx, { phase: "showdown", eligible: true }, d.positions, prepared);
            }, true, automatic, direct)
          : false;
      case "settle":
        return d.kind === "settle" ? this.#submitAny("settle", settleRequest(reader, this.#matchId, snap.view), true, automatic) : false;
      case "timeout":
        return snap.duty.timeoutClaimable ? this.#submitAny("timeout", timeoutRequest(reader, this.#matchId, snap.view), false, automatic) : false;
      default:
        return false;
    }
  }

  /** "다시 시도": one more attempt of a stalled task, then automation resumes. */
  async retry(): Promise<void> {
    const planned = this.plannedTask();
    if (!planned || this.state.busy) return;
    this.#attempts.delete(planned.key);
    this.#set({ stalled: undefined });
    await this.#run(planned.kind, false);
  }

  async revealDirect(): Promise<void> {
    await this.#run("reveal", false, true);
  }

  // ---- human actions ---------------------------------------------------------------

  pendingBet(): Readonly<Pick<PendingBet, "label" | "stage">> | undefined {
    const { me, snapshot } = this.state;
    const bet = me && this.#bets.get(me);
    if (bet && snapshot?.view.status === STATUS.Active && snapshot.view.phase === PHASE.Bet &&
        snapshot.view.handId === bet.handId && snapshot.view.seq === bet.seq && snapshot.view.actorSeat === snapshot.duty.seat) {
      return bet;
    }
    return undefined;
  }

  async checkBetSubmission(): Promise<void> {
    const wallet = this.#session.wallet;
    const bet = wallet && this.#bets.get(wallet.address);
    if (this.#checkingBet || !wallet || !bet?.recheck || !this.pendingBet()) return;
    this.#checkingBet = true;
    try {
      const check = await bet.recheck();
      if (this.#stopped || this.#session.wallet !== wallet || this.#bets.get(wallet.address) !== bet) return;
      if (check.status === "mined-reverted" || check.mayResend) this.#bets.delete(wallet.address);
      else if (check.status === "mined" || check.status === "recorded" || check.status === "moved") bet.stage = "recorded";
      this.#task("bet", bet.label, check.status === "mined" || check.status === "recorded" ? "done" : "failed",
        false, check.message, "info");
      await this.refresh(true);
    } finally {
      this.#checkingBet = false;
    }
  }

  betOptions(): BetOptions | undefined {
    const snap = this.state.snapshot;
    if (this.state.busy || this.state.recovery || this.pendingBet() || !snap?.betting || snap.waitingForSafeFunding || snap.canRecoverShowdown ||
        snap.duty.seat === undefined || snap.duty.duty.kind !== "bet") return undefined;
    const elapsed = BigInt(Math.floor(Math.max(0, Date.now() - snap.readAt) / 1000));
    if (snap.view.deadline <= snap.chainNow + elapsed) return undefined;
    return betOptions(snap.view, snap.betting, snap.duty.seat);
  }

  /** kind: 0 check, 1 bet, 2 call, 3 raise, 4 fold. `amount`: street target for bet/raise. */
  async act(kind: number, amount: bigint = 0n): Promise<{ ok: boolean; reason?: string }> {
    const snap = this.state.snapshot;
    const options = this.betOptions();
    if (!snap || !options || this.#readOnly) return { ok: false, reason: "지금은 베팅 차례가 아닙니다." };
    if (snap.ledger.problems.length > 0) return { ok: false, reason: "검증 문제가 있어 제출을 멈췄습니다." };
    const value = kind === 1 || kind === 3 ? amount : 0n;
    if (!checkBet(options, kind, value)) return { ok: false, reason: "현재 베팅 규칙에서 허용되지 않는 금액입니다." };
    const label = ["체크", "벳", "콜", "레이즈", "폴드"][kind] ?? "베팅";
    const ok = await this.#submit("bet", label, (ctx) => actRequest(ctx, kind, value), false, false);
    return { ok };
  }

  async withdraw(): Promise<boolean> {
    const w = this.#session.wallet;
    if (!w || this.state.snapshot?.series) return false;
    return this.#submitAny("withdraw", withdrawRequest(this.#services.reader, w.address), false, false);
  }

  async requestNext(): Promise<void> {
    const snap = this.state.snapshot;
    const client = this.#seriesClient;
    const series = snap?.series;
    const wallet = this.#session.wallet;
    if (this.state.recovery || !client || !snap || !series || !wallet || !snap.nextHand?.eligible || snap.nextHand.requested ||
        snap.duty.seat === undefined || snap.ledger.problems.length || snap.chainNow >= (snap.closeAvailableAt ?? 0n) ||
        snap.view.status !== STATUS.Settled) return;
    const { winners, rows } = handResult(snap);
    if (!winners || rows.some(({ seat, payout }) => payout !== series.balances[seat])) {
      this.#task("settle", "다음 핸드", "failed", false, "공개 검증 결과와 다음 핸드 담보가 일치하지 않습니다.", "warn");
      return;
    }
    const gate = { signal: this.#life.signal, ready: () => !this.#stopped && !this.state.recovery && this.#session.wallet === wallet &&
      this.#seriesState?.current === series.root };
    try {
      await verifyRelease(this.#services.reader, gate);
      if (!await client.fundingIsSafe(series.root, snap.view.seats, snap.view.stakeWei, gate)) return;
      await client.choose(series.root, series.balances, gate);
      await this.refresh(true);
    } catch (error) {
      this.#task("settle", "다음 핸드", "failed", false, errorText(error), "warn");
    }
  }

  async recordResultSeen(seenAt: number): Promise<void> {
    const snap = this.state.snapshot;
    if (this.#readOnly || this.#stopped || !snap || snap.view.phase !== PHASE.HandDone) return;
    const action = [...snap.events].reverse().find(event => event.name === "ActionTaken" && event.handId === snap.view.handId);
    if (!action || this.#measuredResult === action.tx) return;
    this.#measuredResult = action.tx;
    try {
      const block = await this.#services.reader.rpc.request({
        method: "eth_getBlockByNumber", params: [numberToHex(action.block), false]
      }, { signal: this.#life.signal }) as { timestamp?: Hex; transactions?: Hex[] } | null;
      if (!block?.timestamp || !/^0x[\da-f]+$/i.test(block.timestamp) ||
          !block.transactions?.some(hash => hash.toLowerCase() === action.tx.toLowerCase())) return;
      const elapsed = seenAt - Number(BigInt(block.timestamp)) * 1_000;
      if (!this.#stopped && elapsed >= 0 && Number.isFinite(elapsed)) this.#set({ resultElapsedMs: elapsed });
    } catch {
      // Instrumentation is independent of the game and settlement state.
    }
  }

  async finalizeClose(): Promise<boolean> {
    const snap = this.state.snapshot;
    const wallet = this.#session.wallet;
    const lock = wallet && this.#showdownLock(wallet.address);
    if (!lock || !snap?.closeAvailableAt || snap.chainNow < snap.closeAvailableAt) return false;
    return this.#submitAny("settle", {
      label: "정산 확정", functionName: "finalizeClose", args: [this.#matchId], proofs: 0,
      duty: async (gate = {}) => (await lock.lookup(gate)).availableAt ? "open" : "recorded"
    }, false, false);
  }

  async recoverShowdown(): Promise<void> {
    const wallet = this.#session.wallet;
    const lock = wallet && this.#showdownLock(wallet.address);
    if (this.#stopped || this.#readOnly || this.state.busy || this.state.recovery || this.#recoveryTracked || !lock || !wallet) return;
    const gate = { signal: this.#life.signal, ready: () => !this.#stopped && this.#session.wallet === wallet };
    this.#set({ busy: true });
    try {
      const data = await lock.recoveryCall();
      if (!data) return;
      await verifyRelease(this.#services.reader, gate);
      const [chain, accounts] = await Promise.all([
        wallet.provider.request({ method: "eth_chainId" }, gate),
        wallet.provider.request({ method: "eth_accounts" }, gate)
      ]);
      if (!gate.ready() || typeof chain !== "string" || Number(chain) !== this.#services.deployment.chainId ||
          !Array.isArray(accounts) || !same(accounts[0], wallet.address)) return;
      this.#task("reveal", "쇼다운 복구", "wallet", false);
      await wallet.provider.request({ method: "eth_sendTransaction", params: [{ from: wallet.address, to: lock.relay, data }] }, gate);
      this.#task("reveal", "쇼다운 복구", "confirming", false);
    } catch (error) {
      if (gate.ready()) this.#task("reveal", "쇼다운 복구", "failed", false, errorText(error), "warn");
    } finally {
      this.#set({ busy: false });
      await this.refresh(true);
    }
  }

  /** Manual public claim (also offered to spectators with a wallet). */
  async claimTimeout(): Promise<boolean> {
    const snap = this.state.snapshot;
    if (!snap?.duty.timeoutClaimable) return false;
    return this.#submitAny("timeout", timeoutRequest(this.#services.reader, this.#matchId, snap.view), false, false);
  }

  cancelProof(): void {
    this.#services.prover.cancel();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    clearInterval(this.#timer);
    if (this.#replayTimer !== undefined) clearTimeout(this.#replayTimer);
    if (this.#autoTimer !== undefined) clearTimeout(this.#autoTimer);
    this.#unsubscribe();
    this.#lock?.release();
    this.#life.abort();
    this.#scopedProver?.cancel();
    this.#listeners.clear();
  }
}
