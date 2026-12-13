// Lobby logic without DOM: wallet connection, matching policy,
// queue join, automatic finalizeMatch and the hand-off to the table.
//
// The guards are those of the audited frontend/src/app/lobby.ts, kept in the
// same order:
//   FS-01  joining is refused before any admission request/signature/RPC when
//          no showdown-state source exists for a deployment that can deposit.
//   FS-04/05 maxWei is checked against the contract's own policy first.
//   FS-08  the controller owns an AbortController; stop() withdraws every
//          read, the admission request, the wallet signature and the writes.
//   Round-7 every refresh is bound to the exact WalletSession object and a
//          generation number; a wallet change clears the wallet's view at once.
//   FS-16/18 bounded log reads; finalized-match key cleanup (keyCleanup.ts).
//
// New in this redesign (automation, docs/frontend-next/AUTOMATION.md):
//   * finalizeMatch is sent automatically once the seed block has passed, by
//     at most one tab of this browser at a time (Web Locks); every other
//     participant's browser races harmlessly: writeTable's duty probe reads
//     epochFinalized and sends nothing once it is recorded.
//   * a newly formed match of this wallet opens the table by itself.
import { encodeAbiParameters, getAddress, keccak256, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { obtainAdmission } from "../auth/admission";
import { SHOWDOWN_UNSUPPORTED_JOIN } from "../chain/checkpoint";
import { SUPPORTED_CHAINS } from "../chain/guard";
import { has, seatOf, STATUS } from "../chain/matchView";
import { isCancelledBeforeSend, RpcError, type SendGate } from "../chain/rpc";
import { writeTable, type BlockHead, type TableReader } from "../chain/tableClient";
import { createGameSession, readGameRecovery, readPrefundedMatch, readSessionGasBudget, submitRelay,
  type GameRecoveryState } from "../channel/gameSession";
import { SeriesClient, type FundingTicket } from "../channel/series";
import { fundGate } from "../game/actions";
import { connectInjected, devSession, listDevAccounts, signTypedData, type WalletSession } from "../chain/wallet";
import { BROWSER_RPC_MODE } from "../config/deployment";
import { checkMaxWei, maxWeiRefusal, type MatchPolicy } from "../game/matchPolicy";
import { describeOutcome } from "./outcome";
import { eraseFinalizedKeys, TERMINAL_STATUSES } from "./keyCleanup";
import { admissionClock, errorText, finalizeTarget, parseMaxWei, same, type Tone } from "./helpers";
import { readQueue, type QueueSnapshot } from "./queueView";
import { acquireTabLock } from "./tabLock";
import type { AppServices, Session } from "./services";
import { MatchmakingClient, MatchmakingError, type Proposal, type QueueStatus } from "./backendMatchmaking";
import { markDemoEnrollment } from "./dealTiming";
import { clearFundingDeposit, findFundingTicketBlock, fundingInclusion, keepFundingDeposit, readFundingDeposit, readSharedFundingSamples,
  type FundingDeposit, type FundingProgress } from "./fundingTiming";
import { prepareOpeningRegistration, proposedMatchId, signOpeningRegistration } from "./openingKey";

export const LOBBY_CLEANUP_MS = 15_000;
/** Poll interval while this wallet waits in a queue (the seed block must pass). */
export const WAITING_POLL_MS = 3_000;
export const IDLE_POLL_MS = 10_000;
/** Admissions fetched per click when the round moves on before the send. */
export const JOIN_ATTEMPTS = 3;
export const POLICY_UNREADABLE = "매칭 조건을 읽지 못해 참가를 잠시 막았습니다. 네트워크 연결을 확인해 주세요.";

export type JoinStep = "admission" | "signature" | "transaction";
export type FinalizeStatus = "idle" | "waiting-seed" | "sending" | "failed";

export interface LobbyState {
  chain: { id: number; name: string };
  wallet: {
    status: "none" | "pending" | "busy" | "connected";
    kind?: WalletSession["kind"];
    address?: Address;
    balanceWei?: bigint;
    error?: string;
  };
  injectedAvailable: boolean;
  dev: { enabled: boolean; accounts: Address[]; error?: string };
  showdownSupported: boolean;
  showdownSource?: "player-node" | "browser-rpc";
  policy?: MatchPolicy;
  policyUnreadable: boolean;
  epoch?: { epoch: bigint; closeHeight: bigint; seedBlock: bigint; head: bigint };
  epochBlocks?: bigint;
  /** The newest joined, not yet finalized epoch of this wallet. */
  target?: { epoch: bigint; seedBlock: bigint; ready: boolean };
  reserved: boolean;
  retryEpoch: bigint;
  barred: boolean;
  queue?: QueueSnapshot & { failed?: false };
  queueFailed: boolean;
  backendMatchmaking?: boolean;
  sessionRelay?: Address | false;
  gasBudgetWei?: bigint;
  collateralWei?: bigint;
  safeCollateralWei?: bigint;
  collateralConfirmed?: boolean;
  prefundedMatch?: boolean;
  certifiedFunding?: boolean;
  foldHandoff?: boolean;
  foldedMatch?: Hex;
  fundingTicket?: FundingTicket & { anchored: boolean; safeChecked?: boolean };
  fundingProgress?: FundingProgress;
  pendingSettlement?: LobbySettlement;
  matchmaking?: QueueStatus;
  matchmakingError?: string;
  matchRecovery?: Exclude<GameRecoveryState, "idle">;
  submittedProposal?: Hex;
  submittedProposalTx?: Hex;
  /** maxWei this wallet joined `target` with (from its QueueJoined record). */
  myMaxWei?: bigint;
  matches: { matchId: Hex; epoch: bigint; status?: number }[];
  /** Newest match of this wallet that is not terminal. */
  activeMatch?: Hex;
  join: { busy: boolean; step?: JoinStep };
  finalize: { status: FinalizeStatus; text?: string };
  /** Last epoch finalized without a seat for this wallet. */
  unselected?: bigint;
  notice?: { text: string; tone: Tone };
  readError?: string;
  keysErased: number;
  /** First refresh for the current wallet has completed. */
  loaded: boolean;
}

interface LobbySettlement {
  matchId: Hex;
  balance: bigint;
  ready: boolean;
}

async function confirmedCollateral(reader: TableReader, wallet: Address, latest: bigint, head: BlockHead, gate: SendGate,
  lastMatch?: Hex) {
  const safe = await reader.safeHead(gate);
  if (!safe.hash || !head.hash || safe.number > head.number) return undefined;
  const credits = await reader.bigintView("credits", [wallet], safe.number, gate);
  let confirmed = latest === credits;
  if (confirmed && latest > 0n && lastMatch) {
    // A settlement can return exactly the pre-game deposit. Equal balances
    // alone would then allow withdrawal before this particular close is safe.
    const root = await reader.call("seriesRoot", [lastMatch], head.number, gate).catch((error: unknown) => {
      if (error instanceof RpcError && (error.code === 3 || /execution reverted/i.test(error.message))) return zeroHash;
      throw error;
    });
    if (typeof root === "string" && root !== zeroHash) {
      const state = await reader.call("seriesState", [root], head.number, gate);
      if (Array.isArray(state) && state[1] === true) {
        const confirmedState = await reader.call("seriesState", [root], safe.number, gate);
        confirmed = Array.isArray(confirmedState) && confirmedState[0] === state[0] && confirmedState[1] === true;
      }
    }
  }
  const [safeHash, latestHash] = await Promise.all([reader.blockHash(safe.number, gate), reader.blockHash(head.number, gate)]);
  return safeHash === safe.hash && latestHash === head.hash ? { safe, credits, confirmed } : undefined;
}

async function readPendingSettlement(reader: TableReader, wallet: Address, matchId: Hex, head: BlockHead,
  safe: BlockHead | undefined, gate: SendGate): Promise<LobbySettlement | undefined> {
  const closing = await reader.call("showdownState", [matchId], head.number, gate);
  if (!Array.isArray(closing) || typeof closing[1] !== "bigint" || closing[1] === 0n) return undefined;
  const view = await reader.getMatch(matchId, head.number, gate);
  const seat = view.seats.indexOf(wallet);
  if (seat < 0) return undefined;
  const root = await reader.call("seriesRoot", [matchId], head.number, gate).catch(() => zeroHash);
  if (typeof root !== "string" || root === zeroHash) return undefined;
  const series = await reader.call("seriesState", [root], head.number, gate);
  if (!Array.isArray(series) || series[0] !== matchId || series[1] !== false || typeof series[2]?.[seat] !== "bigint") return undefined;
  const balance = series[2][seat] as bigint;
  if (!safe || safe.timestamp < closing[1]) return { matchId, balance, ready: false };
  const [safeClose, safeSeries, safeHash, latestHash] = await Promise.all([
    reader.call("showdownState", [matchId], safe.number, gate), reader.call("seriesState", [root], safe.number, gate),
    reader.blockHash(safe.number, gate), reader.blockHash(head.number, gate)
  ]);
  const ready = Array.isArray(safeClose) && safeClose[0] === closing[0] && safeClose[1] === closing[1] &&
    Array.isArray(safeSeries) && safeSeries[0] === matchId && safeSeries[1] === false &&
    safeSeries[2]?.[seat] === balance && safeHash === safe.hash && latestHash === head.hash;
  return { matchId, balance, ready };
}

export interface LobbyOptions {
  /** A match formed after the wallet's first lobby refresh: open the table. */
  onMatch?: (matchId: Hex) => void;
  /** Matches the user deliberately left for the lobby: never auto-opened again. */
  suppressed?: ReadonlySet<string>;
}

interface CleanupState {
  wallet: WalletSession;
  known: Map<string, { matchId: Hex }>;
  at: number;
  running: boolean;
  dirty: boolean;
}

export class LobbyController {
  readonly #services: AppServices;
  readonly #session: Session;
  readonly #options: LobbyOptions;
  readonly #listeners = new Set<() => void>();
  readonly #life = new AbortController();
  #fundingBlock?: { wallet: WalletSession; ticket: bigint; work: ReturnType<typeof findFundingTicketBlock> };
  #depositAttempt?: { wallet: WalletSession; startedAt: number; deposit?: FundingDeposit };
  #openingKey?: { wallet: WalletSession; matchId: Hex; work: Promise<Hex> };
  #stopped = false;
  #generation = 0;
  #shownWallet: WalletSession | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #refreshing: Promise<void> | undefined;
  #again = false;
  #queueRevision = 0;
  #finalizeTried = new Map<string, number>();
  #knownMatches = new Set<string>();
  #cleanup: CleanupState | undefined;
  #cleanupRetry: ReturnType<typeof setTimeout> | undefined;
  #unsubscribe: () => void;
  state: LobbyState;

  constructor(services: AppServices, session: Session, options: LobbyOptions = {}) {
    this.#services = services;
    this.#session = session;
    this.#options = options;
    const { deployment } = services;
    this.state = {
      chain: { id: deployment.chainId, name: SUPPORTED_CHAINS[deployment.chainId] },
      wallet: { status: "none" },
      injectedAvailable: services.injected !== undefined,
      dev: { enabled: deployment.devAccounts, accounts: [] },
      // FS-01: see frontend/src/app/lobby.ts for the full rationale.
      showdownSupported: services.showdown !== undefined || deployment.release === undefined,
      showdownSource: deployment.release?.checkpointMode === BROWSER_RPC_MODE ? "browser-rpc"
        : deployment.showdownRpcUrl ? "player-node" : undefined,
      policyUnreadable: false,
      reserved: false,
      retryEpoch: 0n,
      barred: false,
      queueFailed: false,
      matches: [],
      join: { busy: false },
      finalize: { status: "idle" },
      keysErased: 0,
      loaded: false
    };
    this.#shownWallet = session.wallet;
    this.#unsubscribe = session.subscribe(() => {
      if (session.wallet !== this.#shownWallet) {
        this.#shownWallet = session.wallet;
        this.#generation++;
        this.#clearWalletView();
      }
      this.#syncIdentity();
      this.#emit();
      void this.refresh();
    });
    this.#syncIdentity();
    if (deployment.devAccounts) {
      listDevAccounts(services.rpc, true, { signal: this.#life.signal })
        .then((accounts) => {
          if (this.#stopped) return;
          this.state = { ...this.state, dev: { ...this.state.dev, accounts: import.meta.env.VITE_LOCAL_POKER === "1" ? accounts.slice(1, 4) : accounts.slice(0, 10) } };
          this.#emit();
        })
        .catch(() => {
          if (this.#stopped) return;
          this.state = { ...this.state, dev: { ...this.state.dev, error: "로컬 노드의 테스트 계정을 불러오지 못했습니다." } };
          this.#emit();
        });
    }
    void this.refresh();
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    if (this.#stopped) return;
    for (const l of this.#listeners) l();
  }

  #set(patch: Partial<LobbyState>): void {
    this.state = { ...this.state, ...patch };
    this.#emit();
  }

  #say(text: string, tone: Tone = "info"): void {
    this.#set({ notice: text ? { text, tone } : undefined });
  }

  #syncIdentity(): void {
    const s = this.#session;
    const w = s.wallet;
    const wallet: LobbyState["wallet"] = w
      ? { status: "connected", kind: w.kind, address: w.address, ...(this.state.wallet.address === w.address && this.state.wallet.balanceWei !== undefined ? { balanceWei: this.state.wallet.balanceWei } : {}) }
      : s.walletPending
        ? { status: "pending" }
        : this.state.wallet.status === "busy"
          ? this.state.wallet
          : { status: "none", ...(this.state.wallet.error ? { error: this.state.wallet.error } : {}) };
    this.state = { ...this.state, wallet };
  }

  #clearWalletView(): void {
    this.#cancelCleanupRetry();
    this.#cleanup = undefined;
    this.#knownMatches = new Set();
    this.#depositAttempt = undefined;
    this.#fundingBlock = undefined;
    this.state = {
      ...this.state,
      target: undefined,
      reserved: false,
      retryEpoch: 0n,
      barred: false,
      matches: [],
      activeMatch: undefined,
      foldedMatch: undefined,
      myMaxWei: undefined,
      matchmaking: undefined,
      matchmakingError: undefined,
      submittedProposal: undefined,
      matchRecovery: undefined,
      submittedProposalTx: undefined,
      collateralWei: undefined,
      safeCollateralWei: undefined,
      fundingTicket: undefined,
      fundingProgress: undefined,
      collateralConfirmed: undefined,
      pendingSettlement: undefined,
      unselected: undefined,
      notice: undefined,
      finalize: { status: "idle" },
      keysErased: 0,
      loaded: false
    };
  }

  // ---- identity actions ---------------------------------------------------

  // Keycloak removed (2026-12-01): there is no login step. The admission
  // issuer identifies the participant by the wallet that signs the EIP-712
  // binding challenge (backend/src/wallet-identity.mjs).

  async connectInjected(): Promise<void> {
    if (this.state.wallet.status === "busy") return;
    this.#set({ wallet: { status: "busy" } });
    try {
      const connected = await connectInjected(this.#services.injected, this.#services.deployment.chainId, this.#life.signal);
      if (this.#life.signal.aborted) return;
      this.state = { ...this.state, wallet: { status: "none" } };
      this.#session.setWallet(connected);
    } catch (error) {
      if (this.#life.signal.aborted) return;
      this.#set({ wallet: { status: "none", error: errorText(error) } });
    }
  }

  useDevAccount(address: Address): void {
    if (!this.state.dev.enabled || this.#life.signal.aborted) return;
    this.state = { ...this.state, wallet: { status: "none" } };
    this.#session.setWallet(devSession(this.#services.rpc, address));
  }

  disconnectWallet(): void {
    this.#session.setWallet(undefined);
  }

  // ---- refresh -------------------------------------------------------------

  /** One refresh at a time; a call during it asks for one more afterwards. */
  refresh(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#refreshing) {
      this.#again = true;
      return this.#refreshing;
    }
    const run = this.#load().finally(() => {
      this.#refreshing = undefined;
      if (this.#again && !this.#stopped) {
        this.#again = false;
        void this.refresh();
      } else this.#schedule();
    });
    this.#refreshing = run;
    return run;
  }

  #schedule(): void {
    if (this.#stopped) return;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    const funding = this.state.fundingProgress?.phase;
    const waiting = this.state.target !== undefined || this.state.join.busy || funding === "depositing" || funding === "waiting" ||
      (this.state.matchmaking !== undefined && this.state.matchmaking.state !== "idle");
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (typeof document !== "undefined" && document.hidden && !waiting) return this.#schedule();
      void this.refresh();
    }, waiting ? WAITING_POLL_MS : IDLE_POLL_MS);
  }

  async #load(): Promise<void> {
    const { reader, deployment } = this.#services;
    const run = ++this.#generation;
    const w = this.#session.wallet;
    const live = () => !this.#stopped && run === this.#generation && this.#session.wallet === w;
    const gate: SendGate = { signal: this.#life.signal, ready: live };
    try {
      const [epoch, head] = await Promise.all([reader.currentEpoch(gate), reader.head(gate)]);
      if (!live()) return;
      const blocks = this.state.epochBlocks ?? (await reader.bigintView("epochBlocks", [], undefined, gate));
      if (!live()) return;
      let policy = this.state.policy;
      if (!policy) {
        try {
          policy = await reader.matchPolicy(epoch.epoch, gate);
        } catch {
          policy = undefined;
        }
      }
      if (!live()) return;
      const backendMatchmaking = this.state.backendMatchmaking ??
        await reader.call("backendMatchmaking", [], undefined, gate).then((result) => result === true, () => false);
      const sessionRelay = this.state.sessionRelay ?? (deployment.chainId === 421614
        ? deployment.release?.dependencies.sessionRelay?.address ?? false
        : backendMatchmaking ? await reader.call("sessionRelay", [], undefined, gate)
        .then((result) => typeof result === "string" && result !== zeroAddress ? getAddress(result) : false, () => false) : false);
      const gasBudgetWei = this.state.gasBudgetWei ?? (sessionRelay ? await readSessionGasBudget(reader.rpc, sessionRelay, gate) : 0n);
      const prefundedMatch = this.state.prefundedMatch ?? (sessionRelay ? await readPrefundedMatch(reader.rpc, sessionRelay, gate) : false);
      const series = sessionRelay ? new SeriesClient(reader, sessionRelay, w?.address ?? zeroAddress) : undefined;
      const certifiedFunding = this.state.certifiedFunding ?? (series ? await series.certifiedFunding(gate) : undefined);
      const foldHandoff = this.state.foldHandoff ?? (certifiedFunding && series ? await series.foldHandoff(gate) : undefined);
      if (!live()) return;
      let target: LobbyState["target"];
      let reserved = false;
      let bettingMatch: Hex | undefined;
      let foldedMatch: Hex | undefined;
      let retry = 0n;
      let found: { matchId: Hex; epoch: bigint }[] = [];
      let statuses = new Map<string, number>();
      let balance: bigint | undefined;
      const collateral = sessionRelay && w ? await reader.bigintView("credits", [w.address], head.number, gate) : undefined;
      const safe = certifiedFunding && series && w ? await reader.safeHead(gate).catch(() => undefined) : undefined;
      const fundingTicket = certifiedFunding && series && w
        ? await this.#readFundingTicket(series, w.address, head, safe, gate).catch(() => undefined) : undefined;
      if (w) {
        if (!backendMatchmaking) {
          const joined = await reader.queueEpochs(w.address, head.number, gate);
          const finalized = new Map<bigint, boolean>();
          for (const e of new Set(joined)) finalized.set(e, await reader.boolView("epochFinalized", [e], gate));
          target = finalizeTarget(joined, (e) => finalized.get(e) === true, epoch, blocks, head.number);
        }
        if (foldHandoff) {
          const [reservation, id] = await Promise.all([
            reader.call("reservedWallets", [w.address], head.number, gate), reader.call("bettingMatch", [w.address], head.number, gate)
          ]);
          if (typeof reservation !== "boolean" || typeof id !== "string") throw new Error("Invalid betting reservation");
          reserved = reservation;
          bettingMatch = id as Hex;
          if (reserved && bettingMatch !== zeroHash) {
            const previous = await reader.getMatch(bettingMatch, head.number, gate);
            const seat = seatOf(previous, w.address);
            if (previous.status === STATUS.Active && seat !== undefined && has(previous.foldedMask, seat)) foldedMatch = bettingMatch;
          }
        } else {
          reserved = await reader.boolView("reservedWallets", [w.address], gate);
        }
        if (!live()) return;
        try {
          retry = await reader.fundingRetryEpoch(w.address, gate);
        } catch {
          retry = 0n;
        }
        if (!live()) return;
        found = await reader.matchesFor(w.address, undefined, head.number, gate);
        if (!live()) return;
        // Status of the newest few matches only (older ones are terminal in practice).
        for (const m of found.slice(-3)) {
          statuses.set(m.matchId.toLowerCase(), (await reader.getMatch(m.matchId, head.number, gate)).status);
          if (!live()) return;
        }
        try {
          balance = BigInt((await reader.rpc.request({ method: "eth_getBalance", params: [w.address, "0x" + head.number.toString(16)] }, gate)) as string);
        } catch {
          balance = undefined;
        }
        if (!live()) return;
      }
      // Queue of the epoch this wallet waits in, else of the current epoch (advisory).
      let queue: QueueSnapshot | undefined;
      let queueFailed = false;
      try {
        if (!backendMatchmaking) queue = await readQueue(reader, target?.epoch ?? epoch.epoch, head.number, policy, gate);
      } catch {
        queueFailed = true;
      }
      if (!live()) return;

      const matches = found.map((m) => ({ ...m, status: statuses.get(m.matchId.toLowerCase()) }));
      const active = [...matches].reverse().find((m) => m.status !== undefined && !TERMINAL_STATUSES.has(m.status)
        && (!foldHandoff || (reserved && !foldedMatch && same(m.matchId, bettingMatch))));
      const latestMatch = matches.at(-1);
      if (w && !this.state.loaded) {
        for (const match of found) this.#knownMatches.add(match.matchId.toLowerCase());
      }
      const myMaxWei = w && target && queue ? queue.entries.find((e) => e.wallet.toLowerCase() === w.address.toLowerCase())?.maxWei : undefined;

      // An epoch that was the target before and is finalized now without a seat for this wallet.
      let unselected = this.state.unselected;
      const previousTarget = this.state.target;
      if (previousTarget && (!target || target.epoch !== previousTarget.epoch) && !found.some((m) => m.epoch === previousTarget.epoch)) {
        unselected = previousTarget.epoch;
      }

      const barred = epoch.epoch < retry;
      const fundingProgress = certifiedFunding && w ? this.#observedFundingProgress(fundingTicket) : undefined;
      this.state = {
        ...this.state,
        policy,
        policyUnreadable: policy === undefined,
        epoch: { ...epoch, head: head.number },
        epochBlocks: blocks,
        target,
        reserved,
        retryEpoch: retry,
        barred,
        queue,
        queueFailed,
        backendMatchmaking,
        sessionRelay,
        gasBudgetWei,
        prefundedMatch,
        certifiedFunding,
        foldHandoff,
        foldedMatch,
        fundingTicket,
        fundingProgress,
        collateralWei: collateral,
        collateralConfirmed: this.state.collateralWei === collateral ? this.state.collateralConfirmed : undefined,
        myMaxWei,
        matches,
        activeMatch: active?.matchId,
        unselected,
        readError: undefined,
        loaded: w !== undefined,
        ...(w && this.state.wallet.address === w.address ? { wallet: { ...this.state.wallet, ...(balance !== undefined ? { balanceWei: balance } : {}) } } : {})
      };
      if (target === undefined && this.state.finalize.status !== "idle") this.state = { ...this.state, finalize: { status: "idle" } };
      this.#emit();
      if (!live()) return;

      if (w) {
        if (certifiedFunding && series) {
          // Timing metadata is optional. A slow storage or receipt read must
          // never hold back a ticket verified against the safe block.
          void this.#readFundingProgress(w, series, fundingTicket, head, safe, gate).then((progress) => {
            if (live() && this.state.fundingProgress === fundingProgress && progress?.phase !== "confirmed" && progress !== fundingProgress) {
              this.#set({ fundingProgress: progress });
            }
          }).catch(() => {});
        }
        this.#cleanKeys(w, found);
        this.#maybeOpen(active?.matchId);
        if (!live()) return;
        if (sessionRelay && collateral !== undefined) {
          void this.#refreshCashout(w.address, collateral, head, latestMatch?.matchId, gate, live);
        }
        if (backendMatchmaking && policy && !this.state.join.busy) {
          const revision = this.#queueRevision;
          const client = this.#matchingClient(w, policy);
          try {
            let status = await client.status();
            let recorded = false;
            let matchRecovery: LobbyState["matchRecovery"];
            if (status.state === "ready") {
              // Resolve the proposal against the same block as the lobby's match list.
              // The relay can see a newer block while this lobby is still opening the table.
              const matchId = proposedMatchId(reader.table, status.proposalId);
              if (sessionRelay) {
                const recovery = await readGameRecovery(deployment.admissionUrl, matchId, gate).catch(() => undefined);
                matchRecovery = recovery?.state === "idle" ? undefined : recovery?.state ?? this.state.matchRecovery;
              }
              const match = matches.find((item) => item.matchId.toLowerCase() === matchId);
              recorded = match?.status !== undefined && match.status !== STATUS.None;
              if (!matchRecovery && recorded && match?.status !== undefined && (TERMINAL_STATUSES.has(match.status) || same(matchId, foldedMatch))) {
                status = await client.complete(status.proposalId);
              }
            }
            if (status.state === "ready" && this.state.submittedProposal === status.proposalId && this.state.submittedProposalTx) {
              const receipt = await reader.rpc.request({ method: "eth_getTransactionReceipt", params: [this.state.submittedProposalTx] }, gate);
              if (receipt && typeof receipt === "object" && "status" in receipt && receipt.status === "0x0" && live()) {
                this.#set({ submittedProposal: undefined, submittedProposalTx: undefined });
              }
            }
            if (live() && revision === this.#queueRevision) {
              this.#set({ matchRecovery });
              this.#applyMatchmaking(status);
              if (status.state === "offered" && status.batchKeys) {
                void this.#prepareOpeningKey(w, proposedMatchId(reader.table, status.proposalId)).catch(() => {});
              }
              if (sessionRelay && !matchRecovery && !recorded && status.state === "ready" && this.state.submittedProposal !== status.proposalId) {
                const opened = await client.openSession(status.proposalId);
                if (live() && revision === this.#queueRevision && opened.state === "ready" && opened.transactionHash) {
                  this.#set({ submittedProposal: opened.proposalId, submittedProposalTx: opened.transactionHash });
                }
              }
            }
          } catch (error) {
            if (live() && revision === this.#queueRevision)
              this.#set({ matchmakingError: error instanceof MatchmakingError ? error.message : "매칭 상태를 확인하지 못했습니다. 자동으로 다시 확인합니다." });
          }
        }
        if (!live()) return;
        if (target) void this.#autoFinalize(w, target, deployment.table);
      }
    } catch (error) {
      if (!live()) return;
      if (isCancelledBeforeSend(error)) return;
      this.#set({ readError: "블록체인 상태를 읽지 못했습니다. 네트워크 연결을 확인해 주세요." });
    }
  }

  async #refreshCashout(wallet: Address, credits: bigint, head: BlockHead, lastMatch: Hex | undefined, gate: SendGate, live: () => boolean) {
    const collateral = await confirmedCollateral(this.#services.reader, wallet, credits, head, gate, lastMatch).catch(() => undefined);
    if (!live()) return;
    const reader = this.#services.reader;
    let pendingSettlement: LobbySettlement | undefined;
    if (lastMatch) {
      const cashouts = await reader.call("pendingCashouts", [wallet], head.number, gate).catch(() => undefined);
      const candidates = Array.isArray(cashouts) ? cashouts : [lastMatch];
      for (const id of candidates) {
        if (!live()) return;
        const pending = await readPendingSettlement(reader, wallet, id, head, collateral?.safe, gate).catch(() => undefined);
        pendingSettlement ??= pending;
        if (pending?.ready) { pendingSettlement = pending; break; }
      }
    }
    if (live()) this.#set({ safeCollateralWei: collateral?.credits, collateralConfirmed: collateral?.confirmed, pendingSettlement });
  }

  /**
   * Opens a new match after the initial list of this wallet's matches has been
   * recorded. The lobby still offers a link to an existing or suppressed match.
   */
  #maybeOpen(active: Hex | undefined): void {
    if (!active) return;
    const key = active.toLowerCase();
    if (this.#knownMatches.has(key)) return;
    this.#knownMatches.add(key);
    if (this.#options.suppressed?.has(key)) return;
    this.#options.onMatch?.(active);
  }

  // ---- automatic finalizeMatch ----------------------------------------------

  async #autoFinalize(w: WalletSession, target: { epoch: bigint; seedBlock: bigint; ready: boolean }, table: string): Promise<void> {
    if (!target.ready) {
      if (this.state.finalize.status !== "waiting-seed") this.#set({ finalize: { status: "waiting-seed" } });
      return;
    }
    const key = target.epoch.toString();
    const tried = this.#finalizeTried.get(key) ?? 0;
    if (this.state.finalize.status === "sending" || tried >= 3) return;
    this.#finalizeTried.set(key, tried + 1);
    const lock = acquireTabLock(`mp:finalize:${table}:${key}`);
    if (!(await lock.ready)) {
      // Another tab of this browser is finalizing; the next refresh sees the result.
      return;
    }
    try {
      if (this.#stopped || this.#session.wallet !== w) return;
      this.#set({ finalize: { status: "sending", text: "매칭을 확정하는 중입니다." } });
      const onScreen = () => !this.#stopped && this.#session.wallet === w;
      const outcome = await writeTable(this.#session.writeDeps(this.#services.reader, w, onScreen, this.#life.signal), {
        label: "매칭 확정",
        functionName: "finalizeMatch",
        args: [target.epoch],
        proofs: 0,
        duty: async (gate?: SendGate) => ((await this.#services.reader.boolView("epochFinalized", [target.epoch], gate)) ? "recorded" : "open")
      });
      if (this.#stopped) return;
      const d = describeOutcome(outcome);
      // "rejected" after someone else finalized first is the normal race: not an error.
      const ok = outcome.status === "mined" || outcome.status === "rejected";
      this.#set({ finalize: ok ? { status: "idle" } : { status: "failed", text: d.text } });
    } catch (error) {
      if (!this.#stopped) this.#set({ finalize: { status: "failed", text: errorText(error) } });
    } finally {
      lock.release();
      void this.refresh();
    }
  }

  /** Manual fallback after automatic attempts failed (also: no other tab active). */
  retryFinalize(): void {
    const t = this.state.target;
    if (!t) return;
    this.#finalizeTried.delete(t.epoch.toString());
    this.#set({ finalize: { status: "idle" } });
    void this.refresh();
  }

  // ---- join ------------------------------------------------------------------

  canJoin(maxText: string): { ok: true; maxWei: bigint } | { ok: false; reason: string } {
    const s = this.state;
    if (!s.showdownSupported) return { ok: false, reason: SHOWDOWN_UNSUPPORTED_JOIN };
    if (!this.#session.wallet) return { ok: false, reason: "먼저 지갑을 연결해 주세요." };
    if (!s.policy) return { ok: false, reason: POLICY_UNREADABLE };
    const maxWei = parseMaxWei(maxText);
    if (maxWei === undefined) return { ok: false, reason: "0보다 큰 금액을 입력하세요." };
    const verdict = checkMaxWei(s.policy, maxWei);
    if (!verdict.ok) return { ok: false, reason: maxWeiRefusal(s.policy, verdict.reason) };
    if (s.certifiedFunding) {
      if (!s.fundingTicket || s.fundingTicket.amount < maxWei + (s.gasBudgetWei ?? 0n))
        return { ok: false, reason: "베팅액과 가스비를 합한 한 핸드 담보를 준비해 주세요." };
      if (s.fundingTicket.exitAt > 0n) return { ok: false, reason: "이 담보는 인출 대기 중입니다." };
      if (!s.fundingTicket.anchored) return { ok: false, reason: "예치금이 안전 블록에서 확인되면 대기 신청을 할 수 있어요." };
    } else if (s.sessionRelay) {
      const minimum = s.prefundedMatch ? maxWei : verdict.band === 0 ? s.policy.minimumWei : s.policy.upperBoundsWei[verdict.band - 1] + 1n;
      const required = minimum + (s.gasBudgetWei ?? 0n);
      if (s.collateralWei === undefined || s.collateralWei < required)
        return { ok: false, reason: "이 베팅 구간의 담보와 가스비 예산을 충당할 수 있도록 예치금을 충전해 주세요." };
      if (s.prefundedMatch && (s.safeCollateralWei ?? 0n) < required)
        return { ok: false, reason: "담보와 가스비 예산이 안전 블록에 반영되면 대기 신청을 할 수 있어요." };
    }
    if (s.barred) return { ok: false, reason: `이전 게임에서 예치하지 않아 회차 ${s.retryEpoch}부터 다시 참가할 수 있습니다.` };
    if ((s.reserved && !s.foldedMatch) || s.target || (s.matchmaking && s.matchmaking.state !== "idle"))
      return { ok: false, reason: "이미 대기 중이거나 진행 중인 게임이 있습니다." };
    if (!s.backendMatchmaking && (!s.epoch || s.epoch.head + 1n >= s.epoch.closeHeight))
      return { ok: false, reason: "이번 회차의 참가가 마감되었습니다. 다음 회차가 곧 열립니다." };
    return { ok: true, maxWei };
  }

  async join(maxText: string): Promise<void> {
    if (this.state.join.busy || this.#stopped) return;
    // FS-01/04/05: every refusal is decided before any request leaves the page.
    const check = this.canJoin(maxText);
    if (!check.ok) {
      this.#say(check.reason, "warn");
      return;
    }
    const w = this.#session.wallet;
    if (!w) return;
    if (this.state.backendMatchmaking) {
      const ticket = this.state.fundingTicket?.number;
      if (ticket) markDemoEnrollment(this.#services.reader.table, w.address);
      await this.#runMatching("signature", (client, wallet, gate) =>
        client.enroll(check.maxWei, (typed) => signTypedData(wallet, typed, gate), ticket));
      return;
    }
    const { reader, deployment } = this.#services;
    const onScreen = () => !this.#stopped;
    const joinGate: SendGate = { signal: this.#life.signal, ready: onScreen };
    this.#set({ join: { busy: true, step: "admission" }, notice: undefined });
    try {
      const issuer = await reader.issuer(joinGate);
      if (!onScreen()) return;
      // An admission is valid for one round (epoch) and only while that round
      // is open. If the round moves on between the admission and the send
      // (fast block production), the contract would refuse it: re-read the
      // round right before sending and fetch a fresh admission instead.
      for (let attempt = 1; ; attempt++) {
        const epoch = await reader.currentEpoch(joinGate);
        if (!onScreen()) return;
        this.#set({ join: { busy: true, step: "admission" } });
        const { admission, issuerSig } = await obtainAdmission(
          { wallet: w.address, chainId: deployment.chainId, epoch: epoch.epoch, maxWei: check.maxWei },
          {
            baseUrl: deployment.admissionUrl,
            // The wallet address is the identity claim (`Authorization: Bearer 0x…`);
            // the issuer verifies it through the wallet's EIP-712 signature.
            accessToken: w.address,
            table: reader.table,
            issuer,
            signTypedData: (typed) => {
              if (!this.#stopped) this.#set({ join: { busy: true, step: "signature" } });
              return signTypedData(w, typed, { signal: this.#life.signal, ready: onScreen });
            },
            nowSeconds: async () => admissionClock((await reader.head(joinGate)).timestamp, Date.now()),
            signal: this.#life.signal
          }
        );
        if (!onScreen()) return;
        if (this.#session.wallet !== w) {
          this.#say("준비하는 동안 지갑이 바뀌어 참가 요청을 보내지 않았습니다.", "warn");
          return;
        }
        const [now, head] = await Promise.all([reader.currentEpoch(joinGate), reader.head(joinGate)]);
        if (!onScreen()) return;
        const stillOpen = now.epoch === epoch.epoch && head.number + 1n < now.closeHeight;
        if (!stillOpen) {
          if (attempt < JOIN_ATTEMPTS) continue;
          this.#say("참가하는 동안 회차가 바뀌었습니다. 다시 눌러 주세요.", "warn");
          return;
        }
        this.#set({ join: { busy: true, step: "transaction" } });
        const outcome = await writeTable(this.#session.writeDeps(reader, w, onScreen, this.#life.signal), {
          label: "대기열 참가",
          functionName: "joinQueue",
          args: [admission, issuerSig as Hex],
          proofs: 0,
          duty: async (gate?: SendGate) => ((await reader.boolView("reservedWallets", [w.address], gate)) ? "recorded" : "open")
        });
        if (!onScreen()) return;
        if (outcome.status === "rejected" && attempt < JOIN_ATTEMPTS) {
          // Refused by the pre-send simulation (nothing sent): if the round
          // closed in the meantime, try once more with a fresh admission.
          const after = await reader.currentEpoch(joinGate);
          if (after.epoch !== epoch.epoch) continue;
        }
        if (outcome.status !== "mined") {
          const d = describeOutcome(outcome);
          this.#say(d.text, d.tone);
        } else {
          this.state = { ...this.state, unselected: undefined };
          this.#say("");
        }
        return;
      }
    } catch (error) {
      if (!(this.#stopped && isCancelledBeforeSend(error))) this.#say(errorText(error), "error");
    } finally {
      if (!this.#stopped) this.#set({ join: { busy: false } });
      await this.refresh();
    }
  }

  #matchingClient(w: WalletSession, policy: MatchPolicy): MatchmakingClient {
    const { deployment, reader } = this.#services;
    return new MatchmakingClient(deployment.admissionUrl, deployment.chainId, reader.table, w.address, policy, this.#life.signal,
      this.state.prefundedMatch || this.state.certifiedFunding ? this.state.gasBudgetWei : undefined, this.state.certifiedFunding);
  }

  #applyMatchmaking(matchmaking: QueueStatus): void {
    const newCancellation = matchmaking.cancelledProposalId !== undefined &&
      matchmaking.cancelledProposalId !== this.state.matchmaking?.cancelledProposalId;
    this.#set({ matchmaking, matchmakingError: undefined, ...(newCancellation && {
      notice: { text: "참가자가 매칭을 취소했어요. 대기 신청은 유지됩니다.", tone: "info" }
    }) });
  }

  async #runMatching(step: JoinStep, run: (client: MatchmakingClient, wallet: WalletSession, gate: SendGate) => Promise<QueueStatus>): Promise<void> {
    const w = this.#session.wallet, policy = this.state.policy;
    if (!w || !policy || this.state.join.busy || this.#stopped) return;
    const live = () => !this.#stopped && this.#session.wallet === w;
    const gate: SendGate = { signal: this.#life.signal, ready: live };
    const lock = acquireTabLock(`mp:match-queue:${this.#services.reader.table}:${w.address}`);
    this.#queueRevision++;
    this.#set({ join: { busy: true, step }, notice: undefined });
    try {
      if (!await lock.ready || !live()) return;
      const matchmaking = await run(this.#matchingClient(w, policy), w, gate);
      if (live()) this.#applyMatchmaking(matchmaking);
    } catch (error) {
      if (live()) this.#say(error instanceof MatchmakingError ? error.message : errorText(error), "error");
    } finally {
      lock.release();
      this.#queueRevision++;
      if (!this.#stopped) this.#set({ join: { busy: false } });
      await this.refresh();
    }
  }

  async cancelMatchmaking(): Promise<void> {
    await this.#runMatching("admission", async (client, _wallet, gate) => {
      const wasWaiting = this.state.matchmaking?.state === "waiting";
      const status = await client.cancel();
      if (status.state === "idle" && gate.ready?.()) this.#say(wasWaiting ? "대기 신청을 취소했어요." : "매칭을 취소했어요.");
      return status;
    });
  }

  async approveMatchmaking(proposal: Proposal): Promise<void> {
    if (proposal.state !== "offered") return;
    await this.#runMatching("signature", async (client, w, gate) => {
      const sign = (typed: object) => signTypedData(w, typed, gate);
      if (!this.state.sessionRelay) return client.approve(proposal, sign);
      const { reader, deployment, prover, showdown, vault, vaultDeadlineMs } = this.#services;
      const matchId = proposedMatchId(reader.table, proposal.proposalId);
      const stake = proposal.maxWeis.reduce((min, amount) => min < amount ? min : amount);
      if (proposal.gasCap !== this.state.gasBudgetWei) throw new MatchmakingError("매칭 제안의 가스비 상한이 계약과 일치하지 않습니다.");
      const series = new SeriesClient(reader, this.state.sessionRelay, w.address);
      if ((await series.handLimit(gate) === 2) !== (proposal.hands === 2)) {
        throw new MatchmakingError("매칭 제안의 핸드 수가 계약과 일치하지 않습니다.");
      }
      if (this.state.certifiedFunding) {
        const seat = proposal.wallets.findIndex(address => address === w.address);
        const serial = proposal.ticketNumbers?.[seat];
        if (!serial || this.state.fundingTicket?.number !== serial || !this.state.fundingTicket.anchored ||
            this.state.fundingTicket.exitAt > 0n || this.state.fundingTicket.amount < stake + proposal.gasCap) {
          throw new MatchmakingError("이 매칭에 사용할 확정 담보를 확인할 수 없어요.");
        }
      } else if (this.state.prefundedMatch) {
        const safe = await reader.safeHead(gate);
        const roster = keccak256(encodeAbiParameters([{ type: "address[]" }, { type: "uint256[]" }], [proposal.wallets, proposal.maxWeis]));
        if (await series.preparedFunding(matchId, gate, safe.number) !== roster ||
            (await reader.blockHash(safe.number, gate)) !== safe.hash) {
          throw new MatchmakingError("이 매칭의 담보 예약을 확인한 뒤에 승인할 수 있어요.");
        }
      } else if (await reader.bigintView("credits", [w.address], undefined, gate) < stake + proposal.gasCap) {
        throw new MatchmakingError("확정 담보와 가스비 예산을 합한 금액보다 예치금 잔액이 적습니다.");
      }
      const refuse = await fundGate(reader, prover.manifest ? { manifest: (opts) => prover.manifest!(opts) } : undefined,
        showdown?.(matchId, w.address), vault, gate.signal, vaultDeadlineMs)("simulation");
      if (refuse) throw new MatchmakingError(refuse);
      const key = await createGameSession(deployment.chainId, reader.table, matchId, w.address);
      return client.approve(proposal, sign, key, proposal.batchKeys
        ? async () => signOpeningRegistration(this.#services, series.relay, w.address, matchId,
          await this.#prepareOpeningKey(w, matchId), gate)
        : undefined);
    });
  }

  #prepareOpeningKey(wallet: WalletSession, matchId: Hex): Promise<Hex> {
    if (this.#openingKey?.wallet === wallet && this.#openingKey.matchId === matchId) return this.#openingKey.work;
    const gate = { signal: this.#life.signal, ready: () => !this.#stopped && this.#session.wallet === wallet };
    const work = prepareOpeningRegistration(this.#services, wallet.address, matchId, gate).catch((error) => {
      if (this.#openingKey?.work === work) this.#openingKey = undefined;
      throw error;
    });
    this.#openingKey = { wallet, matchId, work };
    return work;
  }

  async #readFundingTicket(series: SeriesClient, wallet: Address, head: BlockHead, safe: BlockHead | undefined, gate: SendGate) {
    const { reader } = this.#services;
    const ticket = await series.fundingTicket(wallet, 0n, head.number, gate);
    if (!ticket.number || !ticket.amount || ticket.exitAt || !safe?.hash || !head.hash || safe.number > head.number) {
      return { ...ticket, anchored: false, safeChecked: false };
    }
    try {
      const [old, safeHash, latestHash] = await Promise.all([
        series.fundingTicket(wallet, ticket.number, safe.number, gate), reader.blockHash(safe.number, gate),
        safe.number === head.number ? undefined : reader.blockHash(head.number, gate)
      ]);
      const safeChecked = safeHash === safe.hash && (latestHash ?? safeHash) === head.hash;
      const anchored = safeChecked && old.number === ticket.number && old.amount === ticket.amount && old.exitAt === 0n;
      return { ...ticket, anchored, safeChecked };
    } catch {
      return { ...ticket, anchored: false, safeChecked: false };
    }
  }

  #fundingScope(wallet: Address): string {
    const { deployment, reader } = this.#services;
    return `${deployment.chainId}:${reader.table.toLowerCase()}:${wallet.toLowerCase()}`;
  }

  #observedFundingProgress(ticket: LobbyState["fundingTicket"]): FundingProgress | undefined {
    if (ticket?.exitAt) return undefined;
    if (ticket?.anchored) return { phase: "confirmed" };
    const previous = this.state.fundingProgress;
    if (ticket && ticket.amount > 0n) {
      if (previous?.phase === "waiting" && previous.ticket === ticket.number) {
        return ticket.safeChecked ? previous : { ...previous, samples: [] };
      }
      return { phase: "waiting", ticket: ticket.number, startedAt: Date.now(), fromBlock: false, samples: [] };
    }
    if (previous?.phase === "depositing") return previous;
    if (ticket === undefined && previous?.phase === "waiting") return { ...previous, samples: [] };
    return undefined;
  }

  async #readFundingProgress(wallet: WalletSession, series: SeriesClient, ticket: LobbyState["fundingTicket"], head: BlockHead,
    safe: BlockHead | undefined, gate: SendGate): Promise<FundingProgress | undefined> {
    const { reader, deployment } = this.#services;
    const now = Date.now();
    if (ticket?.exitAt) return undefined;

    const scope = this.#fundingScope(wallet.address);
    const attempt = this.#depositAttempt?.wallet === wallet ? this.#depositAttempt : undefined;
    const deposit = attempt ? attempt.deposit : await readFundingDeposit(scope, now).catch(() => undefined);
    const reportedTicket = ticket && ticket.amount > 0n ? ticket : undefined;
    const trackedTicket = reportedTicket && deposit && reportedTicket.number >= deposit.firstTicket && reportedTicket.number <= deposit.lastTicket;
    const finish = () => {
      if (attempt && this.#depositAttempt === attempt) this.#depositAttempt = undefined;
      if (deposit) void clearFundingDeposit(scope, deposit.hash).catch(() => {});
    };
    if (reportedTicket?.anchored) {
      if (trackedTicket) finish();
      return { phase: "confirmed" };
    }
    const previous = this.state.fundingProgress;
    if (reportedTicket) {
      const shared = safe && reportedTicket.safeChecked && deployment.chainId === 421614;
      const [observations, receiptTime] = await Promise.all([
        shared ? readSharedFundingSamples(gate).catch(() => []) : [],
        trackedTicket && deposit ? fundingInclusion(reader, deposit.hash, gate).catch(() => undefined) : undefined
      ]);
      const includedAt = typeof receiptTime === "number" ? receiptTime : shared && safe && this.#session.wallet === wallet
        ? await this.#ticketInclusionTime(wallet, series, reportedTicket.number, head, safe).catch(() => undefined) : undefined;
      const fromBlock = typeof includedAt === "number" && Number.isSafeInteger(includedAt) && includedAt > 0 && includedAt <= now;
      const startedAt = fromBlock ? includedAt : previous?.phase === "waiting" && previous.ticket === reportedTicket.number
        ? previous.startedAt : now;
      return { phase: "waiting", ticket: reportedTicket.number, startedAt, fromBlock,
        samples: fromBlock ? observations : [] };
    }
    if (ticket === undefined && previous?.phase === "waiting") return { ...previous, samples: [] };
    if (deposit && !attempt && await fundingInclusion(reader, deposit.hash, gate).catch(() => undefined) === "reverted") {
      finish();
      return undefined;
    }
    const startedAt = deposit?.sentAt ?? attempt?.startedAt;
    return startedAt === undefined ? undefined : { phase: "depositing", startedAt };
  }

  async #ticketInclusionTime(wallet: WalletSession, series: SeriesClient, ticket: bigint, head: BlockHead, safe: BlockHead) {
    // Keep one lookup per wallet/ticket even if another lobby poll starts
    // before the history search finishes.
    const gate = { signal: this.#life.signal, ready: () => !this.#stopped && this.#session.wallet === wallet };
    let lookup = this.#fundingBlock;
    if (!lookup || lookup.wallet !== wallet || lookup.ticket !== ticket) {
      lookup = { wallet, ticket, work: findFundingTicketBlock(series, ticket, head, safe, gate).catch(() => undefined) };
      this.#fundingBlock = lookup;
    }
    const block = await lookup.work;
    const canonical = block && await series.reader.blockHash(block.number, gate).catch(() => undefined) === block.hash;
    if (canonical) return Number(block.timestamp) * 1000;
    if (this.#fundingBlock === lookup) this.#fundingBlock = undefined;
    return undefined;
  }

  async manageFundingTicket(value?: bigint, count = 1n): Promise<void> {
    const relay = this.state.sessionRelay, ticket = this.state.fundingTicket;
    if (!relay || !this.state.certifiedFunding || (value === undefined && !ticket?.number)) return;
    if (value !== undefined) {
      const gas = this.state.gasBudgetWei, policy = this.state.policy;
      if (!gas || !policy || !checkMaxWei(policy, value - gas).ok || count < 1n || count > 16n) {
        this.#say("매칭에 사용할 베팅액과 준비할 핸드 수를 확인해 주세요.", "warn");
        return;
      }
    }
    await this.#runMatching("transaction", async (client, w, gate) => {
      const { reader } = this.#services;
      const series = new SeriesClient(reader, relay, w.address);
      const before = value === undefined ? 0n : await series.lastFundingTicket(gate);
      const exit = value === undefined && (ticket?.exitAt ?? 0n) > 0n;
      const attempt = value === undefined ? undefined : { wallet: w, startedAt: Date.now(), deposit: undefined as FundingDeposit | undefined };
      const scope = this.#fundingScope(w.address);
      if (attempt && gate.ready?.()) {
        this.#depositAttempt = attempt;
        this.#set({ fundingProgress: { phase: "depositing", startedAt: attempt.startedAt } });
      }
      const result = await writeTable(this.#session.writeDeps(reader, w, gate.ready, gate.signal), {
        label: value !== undefined ? "한 핸드 담보 예치" : exit ? "예치금 인출" : "예치금 인출 요청",
        functionName: value !== undefined ? "depositFundingTickets" : exit ? "withdrawFundingTicket" : "requestFundingExit",
        args: [value !== undefined ? count : ticket!.number], value: value === undefined ? undefined : value * count, proofs: 0,
        onBroadcast: attempt ? (hash) => {
          const deposit = { hash, sentAt: attempt.startedAt, firstTicket: before + 1n, lastTicket: before + count };
          attempt.deposit = deposit;
          void keepFundingDeposit(scope, deposit).catch(() => {});
          if (gate.ready?.()) void this.refresh();
        } : undefined,
        duty: async (readGate) => {
          if (value !== undefined) return (await series.lastFundingTicket(readGate ?? gate)) > before ? "recorded" : "open";
          const current = await series.fundingTicket(w.address, ticket!.number, undefined, readGate ?? gate);
          return !current.amount || (!exit && current.exitAt > 0n) ? "recorded" : "open";
        }
      });
      const tracking = result.status === "mined" || (result.status === "unconfirmed" && result.hash &&
        result.check.status !== "mined-reverted" && !result.check.mayResend);
      if (attempt && !tracking) {
        if (attempt.deposit) void clearFundingDeposit(scope, attempt.deposit.hash).catch(() => {});
        if (this.#depositAttempt === attempt) {
          this.#depositAttempt = undefined;
          this.#set({ fundingProgress: undefined });
        }
      }
      const { text, tone } = describeOutcome(result);
      if (gate.ready?.()) this.#say(text, tone);
      return client.status();
    });
  }

  async manageCollateral(value?: bigint): Promise<void> {
    if (!this.state.sessionRelay || (value !== undefined && value <= 0n)) return;
    await this.#runMatching("transaction", async (client, w, gate) => {
      const { reader } = this.#services;
      const before = await reader.bigintView("credits", [w.address], undefined, gate);
      const authorize = async () => {
        const head = await reader.head(gate);
        const latest = await reader.bigintView("credits", [w.address], head.number, gate);
        if (latest > 0n) {
          const last = (await reader.matchesFor(w.address, undefined, head.number, gate)).at(-1);
          if ((await confirmedCollateral(reader, w.address, latest, head, gate, last?.matchId))?.confirmed) return undefined;
        }
        return "인출할 수 있는 잔액이 안전 블록에 반영될 때까지 기다려 주세요.";
      };
      const result = await writeTable(this.#session.writeDeps(reader, w, gate.ready, gate.signal), {
        label: value === undefined ? "인출" : "담보 충전",
        functionName: value === undefined ? "withdraw" : "depositCollateral",
        args: [], value, proofs: 0,
        ...(value === undefined ? { authorize } : {}),
        duty: async (readGate) => (await reader.bigintView("credits", [w.address], undefined, readGate)) !== before ? "recorded" : "open"
      });
      const { text, tone } = describeOutcome(result);
      if (gate.ready?.()) this.#say(text, tone);
      return client.status();
    });
  }

  async withdrawSettlement(matchId: Hex): Promise<void> {
    await this.#runMatching("transaction", async (client, w, gate) => {
      const { reader, deployment } = this.#services;
      const version = await reader.call("seriesWithdrawalVersion", [], undefined, gate).catch(() => undefined);
      const combined = version === 1 || version === 1n;
      const recovery = await readGameRecovery(deployment.admissionUrl, matchId, gate).catch(() => undefined);
      if (recovery && recovery.state !== "idle") {
        if (gate.ready?.()) this.#say("게임을 복구하는 동안 정산을 기다려 주세요.", "info");
        return client.status();
      }
      const relayed = recovery?.tracked === true;
      const deps = this.#session.writeDeps(reader, w, gate.ready, gate.signal);
      if (relayed) deps.relaySend = (_data, sendGate) =>
        submitRelay(deployment.admissionUrl, "finalize-close", { matchId }, sendGate);
      let result = await writeTable(deps, {
        label: combined && !relayed ? "정산금 인출" : "정산 확정",
        functionName: combined && !relayed ? "withdrawSeries" : "finalizeClose",
        args: [matchId], proofs: 0,
        authorize: async () => {
          const head = await reader.head(gate);
          const latest = await reader.bigintView("credits", [w.address], head.number, gate);
          const balance = await confirmedCollateral(reader, w.address, latest, head, gate);
          if (balance?.confirmed && (await readPendingSettlement(reader, w.address, matchId, head, balance.safe, gate))?.ready) {
            return undefined;
          }
          return "정산금이 인출 가능한 상태가 될 때까지 기다려 주세요.";
        },
        duty: async (readGate) => {
          const closing = await reader.call("showdownState", [matchId], undefined, readGate);
          return Array.isArray(closing) && closing[1] === 0n ? "recorded" : "open";
        }
      });
      if (relayed && combined && result.status === "mined" && gate.ready?.()) {
        const credits = await reader.bigintView("credits", [w.address], undefined, gate);
        if (credits > 0n) result = await writeTable(this.#session.writeDeps(reader, w, gate.ready, gate.signal), {
          label: "정산금 인출", functionName: "withdraw", args: [], proofs: 0,
          duty: async (readGate) => (await reader.bigintView("credits", [w.address], undefined, readGate)) < credits ? "recorded" : "open"
        });
      }
      const { text, tone } = describeOutcome(result);
      if (gate.ready?.()) this.#say(text, tone);
      return client.status();
    });
  }

  async createMatch(proposal: Proposal): Promise<void> {
    if (proposal.state !== "ready" || this.state.submittedProposal === proposal.proposalId) return;
    if (this.state.sessionRelay) return;
    await this.#runMatching("transaction", async (client, w, gate) => {
      const { reader } = this.#services;
      const ready = await client.status();
      if (ready.state !== "ready" || ready.proposalId !== proposal.proposalId ||
          ready.wallets[0] !== w.address || !ready.approvals || !ready.issuerSignature) return ready;
      const recorded = async (readGate?: SendGate) => (await reader.call("usedNonces", [ready.proposalId], undefined, readGate)) === true;
      if (await recorded(gate)) {
        this.#set({ submittedProposal: ready.proposalId });
        return ready;
      }
      const outcome = await writeTable(this.#session.writeDeps(reader, w, gate.ready, this.#life.signal), {
        label: "매치 생성",
        functionName: "createMatchedGame",
        args: [ready.proposalId, ready.wallets, ready.maxWeis, BigInt(ready.expiresAt), ready.approvals, ready.issuerSignature],
        proofs: 0,
        duty: async (readGate) => (await recorded(readGate)) ? "recorded" : "open",
        valid: () => Date.now() / 1000 < ready.expiresAt
      });
      if (!gate.ready?.()) return ready;
      const d = describeOutcome(outcome);
      this.#say(d.text, d.tone);
      if (outcome.status === "mined" || (outcome.status === "unconfirmed" && outcome.hash))
        this.#set({ submittedProposal: ready.proposalId, submittedProposalTx: outcome.hash });
      return ready;
    });
  }

  dismissUnselected(): void {
    this.#set({ unselected: undefined });
  }

  /**
   * Local Anvil only (demo infrastructure, shown in development builds): mine
   * just enough empty blocks for the waiting round's seed block to pass, so
   * the draw can be finalized without a terminal command.
   */
  async devAdvanceToDraw(): Promise<void> {
    const t = this.state.target;
    const head = this.state.epoch?.head;
    if (!t || head === undefined) return;
    const need = t.seedBlock + 1n - head;
    await this.devMine(Number(need > 0n ? (need > 64n ? 64n : need) : 1n));
  }

  /** Local Anvil only: mine empty blocks so a queue's seed block passes (developer drawer). */
  async devMine(blocks = 8): Promise<void> {
    if (this.#services.deployment.chainId !== 31337 || !this.#services.deployment.devAccounts) return;
    try {
      await this.#services.rpc.request({ method: "anvil_mine", params: ["0x" + blocks.toString(16)] }, { signal: this.#life.signal });
    } catch {
      this.#say("로컬 노드에서 블록을 만들지 못했습니다.", "warn");
    }
    void this.refresh();
  }

  // ---- FS-18 key cleanup (same algorithm as the audited lobby) ---------------

  #cancelCleanupRetry(): void {
    if (this.#cleanupRetry !== undefined) clearTimeout(this.#cleanupRetry);
    this.#cleanupRetry = undefined;
  }

  #scheduleCleanup(c: CleanupState, delayMs: number): void {
    if (this.#cleanupRetry !== undefined) return;
    this.#cleanupRetry = setTimeout(() => {
      this.#cleanupRetry = undefined;
      if (!this.#stopped && this.#cleanup === c && this.#session.wallet === c.wallet) this.#startCleanup(c);
    }, Math.max(0, delayMs));
  }

  #startCleanup(c: CleanupState): void {
    this.#cancelCleanupRetry();
    const w = c.wallet;
    c.running = true;
    c.dirty = false;
    c.at = Date.now();
    let again = false;
    void eraseFinalizedKeys({
      reader: this.#services.reader,
      wallet: w.address,
      matches: [...c.known.values()],
      vault: this.#services.vault,
      signal: this.#life.signal,
      ready: () => !this.#stopped && this.#cleanup === c && this.#session.wallet === w,
      ...(this.#services.vaultDeadlineMs !== undefined ? { deadlineMs: this.#services.vaultDeadlineMs } : {})
    })
      .then((r) => {
        again = r.pending;
        if (this.#stopped || this.#session.wallet !== w || this.#cleanup !== c || r.erased.length === 0) return;
        this.#set({ keysErased: this.state.keysErased + r.erased.length });
      })
      .catch(() => {
        again = true;
      })
      .finally(() => {
        c.running = false;
        if (this.#stopped || this.#session.wallet !== w || this.#cleanup !== c) return;
        if (again) this.#scheduleCleanup(c, LOBBY_CLEANUP_MS);
        else if (c.dirty) this.#scheduleCleanup(c, c.at + LOBBY_CLEANUP_MS - Date.now());
      });
  }

  #cleanKeys(w: WalletSession, found: readonly { matchId: Hex }[]): void {
    if (this.#stopped) return;
    if (!this.#cleanup || this.#cleanup.wallet !== w) {
      this.#cancelCleanupRetry();
      this.#cleanup = { wallet: w, known: new Map(), at: 0, running: false, dirty: false };
    }
    const c = this.#cleanup;
    let added = false;
    for (const m of found) {
      const k = m.matchId.toLowerCase();
      if (!c.known.has(k)) {
        c.known.set(k, { matchId: m.matchId });
        added = true;
      }
    }
    if (c.known.size === 0) return;
    if (c.running) {
      if (added) c.dirty = true;
      return;
    }
    const wait = c.at + LOBBY_CLEANUP_MS - Date.now();
    if (wait > 0) {
      if (added) {
        c.dirty = true;
        this.#scheduleCleanup(c, wait);
      }
      return;
    }
    this.#startCleanup(c);
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#life.abort();
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#cancelCleanupRetry();
    this.#unsubscribe();
    this.#listeners.clear();
  }
}
