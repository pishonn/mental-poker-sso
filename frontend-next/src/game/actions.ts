// Builds table writes for the current duty. Every proof is produced by the
// Worker, verified locally there, and its public inputs are compared with the
// statement rebuilt here before anything is sent; the table state is re-read
// right before the send (phase, seq, pending bit, chain-time deadline).
//
// Secrets: the per-match key comes from the vault through prepareMatchKey and
// is handed to the Worker inside a prove request only. Shuffle permutations
// and nonces are drawn inside the Worker. Own hole shares are refused by
// assertMayPublish before a proof is even requested.
import { getAddress, type Address, type Hex } from "viem";
import { contextField } from "../crypto/context";
import { toDecimal, type Decimal } from "../crypto/field";
import { assertMayPublish, boardPositions, type BoardStreet, type ShareDuty } from "../crypto/positions";
import type { Ciphertext, PointDec, ProtocolMath } from "../crypto/protocol";
import { expectedKeySignals, expectedShareSignals, expectedShuffleSignals, signalsEqual } from "../crypto/statements";
import type { ManifestSummary, ProofResult, ProveStatement, Stage } from "../prover/messages";
import { prepareMatchKey, type MatchKeyState } from "../secrets/matchKey";
import type { SecretScope, SecretVault } from "../secrets/vault";
import { has, NONE, PHASE, STATUS, type MatchView } from "../chain/matchView";
import type { BlockHead, TableReader, WriteRequest } from "../chain/tableClient";
import type { SendGate } from "../chain/rpc";
import {
  CHECKPOINT_MESSAGES,
  CheckpointError,
  SHOWDOWN_UNSUPPORTED_DEPOSIT,
  type ShowdownAuthority,
  type ShowdownCheckpoint
} from "../chain/checkpoint";
import { RELEASE_MESSAGES, ReleaseError, verifyRelease, verifyWorkerManifest } from "../chain/release";
import { deckToWords, type Ledger, type LoggedPhase } from "./ledger";
import { VAULT_DEADLINE_MS, withDeadline } from "../util/deadline";

export interface Prover {
  prove(statement: ProveStatement, options?: { onStage?: (stage: Stage) => void; signal?: AbortSignal }): Promise<ProofResult>;
  proveShares?(statements: readonly Extract<ProveStatement, { circuit: "decryptShare" }>[],
    options?: { onStage?: (stage: Stage) => void; signal?: AbortSignal }): Promise<ProofResult[]>;
  /**
   * The Worker's verified manifest (ProverClient.manifest). Required for a
   * deposit (FS-02, fundGate); a prover without it blocks deposits. FS-08
   * (round-2 review): the screen's signal cancels the request.
   */
  manifest?(options?: { signal?: AbortSignal }): Promise<ManifestSummary>;
}

export interface ActionContext {
  reader: TableReader;
  matchId: Hex;
  me: Address;
  seat: number;
  view: MatchView;
  ledger: Ledger;
  math: ProtocolMath;
  prover: Prover;
  /**
   * The vault, or a lazy opener (FS-09): only writes that need the match key
   * (register, shares, reveal) open it, so a failing or hanging IndexedDB
   * never blocks check/call/fold or a public claim.
   */
  vault: SecretVault | (() => Promise<SecretVault>);
  /** FS-09: deadline of each vault operation (default VAULT_DEADLINE_MS). */
  vaultDeadlineMs?: number;
  /**
   * FS-08: aborted when the screen that started the write is left. Checked
   * between every preparation step and passed to every Worker request, so no
   * proof, checkpoint request, re-read or wallet request follows a route change.
   */
  signal?: AbortSignal;
  onStage?: (stage: Stage) => void;
  confirmHoleShareFunding?(): Promise<string | undefined>;
  /**
   * Authenticated showdown state (chain/checkpoint.ts). Required for a reveal;
   * absent (no signer configured, other chain) means reveals are blocked.
   */
  showdown?: ShowdownAuthority;
}

export class ActionError extends Error {
  constructor(
    readonly reason: "stale" | "expired" | "key" | "unverified" | "mismatch" | "state" | "checkpoint" | "checkpoint-wait" | "release" | "cancelled" | "vault",
    readonly detail?: string
  ) {
    super(reason);
    this.name = "ActionError";
  }
}

export const VAULT_UNAVAILABLE =
  "이 브라우저의 경기 키 저장소(IndexedDB)를 열지 못했습니다. 키가 필요한 제출은 만들지 않았습니다. 베팅·청구·인출은 계속할 수 있습니다.";
export const VAULT_UNAVAILABLE_DEPOSIT =
  "이 브라우저의 경기 키 저장소를 열거나 쓸 수 없어 예치하지 않았습니다. 예치하면 키 등록과 조각 의무를 이 브라우저에서 이행할 수 없어 담보를 잃을 수 있습니다.";

export const ACTION_MESSAGES: Record<ActionError["reason"], string> = {
  cancelled: "화면을 떠나 준비를 취소했습니다. 아무것도 전송하지 않았습니다.",
  vault: VAULT_UNAVAILABLE,
  stale: "준비하는 동안 테이블 단계나 순번이 바뀌었습니다. 아무것도 전송하지 않았습니다.",
  expired: "체인 시각 기준으로 기한이 지나 전송하지 않았습니다.",
  key: "이 매치의 비밀키를 사용할 수 없어 증명을 만들지 않았습니다.",
  unverified: "로그 검증에 실패한 테이블이라 쓰기를 막았습니다.",
  mismatch: "증명의 공개 입력이 테이블 상태로 다시 만든 문장과 달라 전송하지 않았습니다.",
  state: "테이블 상태가 이 제출의 전제와 맞지 않습니다. 아무것도 전송하지 않았습니다.",
  "checkpoint-wait": "안전 블록에 쇼다운이 반영될 때까지 기다립니다.",
  checkpoint: "인증된 쇼다운 상태를 확인하지 못해 홀카드 조각을 만들거나 보내지 않았습니다.",
  release: "배포 신원을 확인하지 못해 전송하지 않았습니다."
};

/** Message for an ActionError, with the specific checkpoint/release cause when known. */
export function actionMessage(error: ActionError): string {
  return error.detail ?? ACTION_MESSAGES[error.reason];
}

/**
 * FS-02: deposits and proof writes are authorised only after the deployed
 * table, verifiers, Poseidon contracts and linked libraries match the pinned
 * release (chain/release.ts). Runs before the calldata reaches any RPC.
 */
export function releaseGate(reader: TableReader, signal?: AbortSignal): NonNullable<WriteRequest["authorize"]> {
  return async (stage) => {
    if (stage !== "simulation") return undefined;
    if (signal?.aborted) return ACTION_MESSAGES.cancelled;
    try {
      // FS-08 (round-4 peer review): the screen's signal reaches every
      // deployment read (block, head, codes, getters) and the RPC queue.
      await verifyRelease(reader, signal ? { signal } : undefined);
      return undefined;
    } catch (error) {
      if (signal?.aborted || (error instanceof ReleaseError && error.reason === "cancelled")) return ACTION_MESSAGES.cancelled;
      return error instanceof ReleaseError ? RELEASE_MESSAGES[error.reason] : RELEASE_MESSAGES.rpc;
    }
  };
}

/**
 * Deposit gate, all at the simulation stage before the value or calldata
 * reaches any RPC:
 *   1. FS-01 (round-2 peer finding): this page has an authenticated showdown
 *      authority for the match (`showdown`); without one the seat could never
 *      reveal and would forfeit at the showdown deadline;
 *   2. FS-02: the prover Worker's own manifest check (digest = release);
 *   3. FS-02: the deployed identity (releaseGate).
 */
export function fundGate(
  reader: TableReader,
  prover: Pick<Prover, "manifest"> | undefined,
  showdown?: ShowdownAuthority,
  vault?: ActionContext["vault"],
  signal?: AbortSignal,
  vaultDeadlineMs: number = VAULT_DEADLINE_MS
): NonNullable<WriteRequest["authorize"]> {
  const release = releaseGate(reader, signal);
  // FS-08 (round-2 review): the screen's signal reaches every step; once it is
  // aborted no further Worker request or deployment read is started.
  const cancelled = () => signal?.aborted === true;
  return async (stage) => {
    if (stage !== "simulation") return undefined;
    if (cancelled()) return ACTION_MESSAGES.cancelled;
    if (!showdown) return SHOWDOWN_UNSUPPORTED_DEPOSIT;
    if (showdown.ready) {
      try { await showdown.ready(signal); } catch (error) {
        if (cancelled()) return ACTION_MESSAGES.cancelled;
        return error instanceof CheckpointError && error.reason === "node-unavailable"
          ? CHECKPOINT_MESSAGES[error.reason] : SHOWDOWN_UNSUPPORTED_DEPOSIT;
      }
      if (cancelled()) return ACTION_MESSAGES.cancelled;
    } else if (reader.deployment.chainId === 421614) return SHOWDOWN_UNSUPPORTED_DEPOSIT;
    // FS-09: the seat will need its match key for every later duty. A vault
    // that cannot be opened, or opened but cannot persist, blocks the deposit
    // (no RPC carries the value). Fail-closed when no vault is given.
    // Round-2 review: the probe of an OPENED vault has a deadline as well.
    if (!vault) return VAULT_UNAVAILABLE_DEPOSIT;
    try {
      const opened = await openVault(vault);
      if (cancelled()) return ACTION_MESSAGES.cancelled;
      await withDeadline(opened.probe(), vaultDeadlineMs, signal);
    } catch {
      return cancelled() ? ACTION_MESSAGES.cancelled : VAULT_UNAVAILABLE_DEPOSIT;
    }
    if (cancelled()) return ACTION_MESSAGES.cancelled;
    try {
      await verifyWorkerManifest(
        prover?.manifest ? () => prover.manifest!(signal ? { signal } : undefined) : undefined,
        reader.deployment
      );
    } catch (error) {
      if (cancelled()) return ACTION_MESSAGES.cancelled;
      return error instanceof ReleaseError ? RELEASE_MESSAGES[error.reason] : RELEASE_MESSAGES.manifest;
    }
    if (cancelled()) return ACTION_MESSAGES.cancelled;
    const refused = await release(stage);
    return cancelled() ? ACTION_MESSAGES.cancelled : refused;
  };
}

const bitOf = (mask: number, seat: number) => (mask & (1 << seat)) !== 0;

/**
 * FS-01: the signed canonical state must be the river showdown this browser
 * verified from the logs: same seat, seq, hand, deck root, deadline and folds,
 * this seat still pending, and no seat pending that the logs already cleared.
 */
export function assertCheckpointMatches(
  ctx: Pick<ActionContext, "view" | "ledger" | "seat" | "math">,
  cp: ShowdownCheckpoint
): void {
  const { view, ledger, seat, math } = ctx;
  const at = ledger.latest;
  let folded = 0;
  for (const s of ledger.folded) folded |= 1 << s;
  if (
    !at ||
    at.phase !== PHASE.Showdown ||
    cp.seat !== seat ||
    cp.seq !== view.seq ||
    cp.seq !== at.seq ||
    cp.handId !== view.handId ||
    cp.handId !== at.handId ||
    cp.deadline !== view.deadline ||
    cp.deadline !== at.deadline ||
    cp.deckRoot !== view.deckRoot ||
    toDecimal(cp.deckRoot) !== math.deckRoot(ledger.deck) ||
    cp.foldedMask !== folded ||
    cp.foldedMask !== view.foldedMask ||
    !bitOf(cp.pendingMask, seat) ||
    (cp.pendingMask & ~at.pendingMask) !== 0
  ) {
    throw new ActionError("checkpoint", CHECKPOINT_MESSAGES.mismatch);
  }
}

async function obtainShowdown(ctx: ActionContext): Promise<ShowdownCheckpoint> {
  if (!ctx.showdown) throw new ActionError("checkpoint", CHECKPOINT_MESSAGES.unsupported);
  checkCancelled(ctx);
  let cp: ShowdownCheckpoint;
  try {
    // FS-08 (round 4): the screen's signal reaches the signer fetch and the block-hash read.
    cp = await ctx.showdown.obtain(ctx.signal ? { signal: ctx.signal } : undefined);
  } catch (error) {
    checkCancelled(ctx);
    if (error instanceof CheckpointError && (error.reason === "awaiting-safe" || error.reason === "awaiting-signatures"))
      throw new ActionError("checkpoint-wait", CHECKPOINT_MESSAGES[error.reason]);
    throw new ActionError("checkpoint", error instanceof CheckpointError ? CHECKPOINT_MESSAGES[error.reason] : CHECKPOINT_MESSAGES.unavailable);
  }
  checkCancelled(ctx);
  assertCheckpointMatches(ctx, cp);
  return cp;
}

/**
 * Release identity first (simulation stage), then, for a reveal, a valid
 * checkpoint matching the verified ledger right before EVERY request that
 * carries the shares: simulation, estimate, diagnostic re-read and send. An
 * expired checkpoint is renewed (new nonce) or the write is blocked.
 */
export function proofGate(ctx: ActionContext, reveal: boolean): NonNullable<WriteRequest["authorize"]> {
  const release = releaseGate(ctx.reader, ctx.signal);
  // FS-08 (round-3 peer review): a screen left while the deployment identity
  // was read starts no checkpoint request (and no further gate step).
  // Round-4 peer review: nor any further deployment read (releaseGate signal).
  const cancelled = () => ctx.signal?.aborted === true;
  return async (stage) => {
    if (cancelled()) return ACTION_MESSAGES.cancelled;
    const refused = await release(stage);
    if (cancelled()) return ACTION_MESSAGES.cancelled;
    if (refused !== undefined || !reveal) return refused;
    try {
      await obtainShowdown(ctx);
      return undefined;
    } catch (error) {
      return error instanceof ActionError ? actionMessage(error) : CHECKPOINT_MESSAGES.unavailable;
    }
  };
}

/**
 * Synchronous validity of the showdown checkpoint that authorised a reveal
 * (rpc.ts SendGate). No authority, or one that cannot tell, is invalid: the
 * reveal is sent only while an unexpired checkpoint is known.
 */
export function showdownValid(ctx: Pick<ActionContext, "showdown">): () => boolean {
  return () => {
    const authority = ctx.showdown;
    if (!authority?.valid) return false;
    try {
      return authority.valid() === true;
    } catch {
      return false;
    }
  };
}

export function scopeFor(ctx: Pick<ActionContext, "reader" | "matchId" | "me">): SecretScope {
  return { chainId: ctx.reader.deployment.chainId, contract: ctx.reader.table, matchId: ctx.matchId, wallet: ctx.me };
}

const decPoint = (p: readonly [bigint, bigint]): PointDec => [toDecimal(p[0]), toDecimal(p[1])];

function contextOf(ctx: ActionContext): Decimal {
  const v = ctx.view;
  return contextField({
    chainId: ctx.reader.deployment.chainId,
    table: ctx.reader.table,
    matchId: ctx.matchId,
    handId: v.handId,
    phase: v.phase,
    seq: v.seq,
    actor: ctx.me
  });
}

/** The duty must still be open at the same (phase, seq) and before the chain-time deadline. */
async function assertFresh(ctx: ActionContext): Promise<void> {
  // FS-08 (round-6 peer review): the freshness reads carry the screen's
  // signal; a read still queued for an RPC slot when the screen is left is
  // withdrawn (nothing sent) and the preparation ends as "cancelled".
  checkCancelled(ctx);
  const gate = ctx.signal ? { signal: ctx.signal } : undefined;
  let now: MatchView;
  let head: BlockHead;
  try {
    [now, head] = await Promise.all([ctx.reader.getMatch(ctx.matchId, undefined, gate), ctx.reader.head(gate)]);
  } catch (error) {
    checkCancelled(ctx);
    throw error;
  }
  checkCancelled(ctx);
  const v = ctx.view;
  if (now.status !== v.status || now.phase !== v.phase || now.seq !== v.seq || !has(now.pendingMask, ctx.seat)) {
    throw new ActionError("stale");
  }
  if (now.actorSeat !== v.actorSeat) throw new ActionError("stale");
  if (head.timestamp >= now.deadline) throw new ActionError("expired");
}

/** "open" while the seat still owes at the same seq; used for unconfirmed sends. */
export function dutyProbe(
  ctx: Pick<ActionContext, "reader" | "matchId" | "seat" | "view">
): (gate?: SendGate) => Promise<"open" | "recorded" | "moved"> {
  const { phase, seq, status } = ctx.view;
  // Round 11 (FS-08): `gate` (the screen's signal, from resolveUnconfirmed)
  // goes to the RPC; without it the read is sent as before.
  return async (gate?: SendGate) => {
    const now = await ctx.reader.getMatch(ctx.matchId, undefined, gate);
    if (now.status !== status || now.phase !== phase || now.seq !== seq) return "moved";
    return has(now.pendingMask, ctx.seat) ? "open" : "recorded";
  };
}

/** Resolves a vault handle (instance or lazy opener). */
export async function openVault(vault: ActionContext["vault"]): Promise<SecretVault> {
  return typeof vault === "function" ? vault() : vault;
}

/** FS-08: stops a preparation as soon as its screen is gone. */
function checkCancelled(ctx: Pick<ActionContext, "signal">): void {
  if (ctx.signal?.aborted) throw new ActionError("cancelled");
}

async function matchKey(ctx: ActionContext, registered: boolean): Promise<MatchKeyState> {
  const pk = ctx.view.playerPks[ctx.seat];
  let vault: SecretVault;
  try {
    vault = await openVault(ctx.vault);
  } catch {
    throw new ActionError("vault");
  }
  checkCancelled(ctx);
  // FS-09 (round-2 review): a key read or creation on an opened vault that
  // never answers is released by the deadline; the screen leaves `busy`.
  let key: MatchKeyState;
  try {
    key = await withDeadline(
      prepareMatchKey({
        vault,
        scope: scopeFor(ctx),
        publicKey: (secret) => ctx.math.publicKey(secret),
        registered: registered ? decPoint(pk) : undefined
      }),
      ctx.vaultDeadlineMs ?? VAULT_DEADLINE_MS,
      ctx.signal
    );
  } catch (error) {
    checkCancelled(ctx);
    if (error instanceof DOMException && error.name === "TimeoutError") throw new ActionError("vault");
    throw error;
  }
  checkCancelled(ctx);
  return key;
}

const proveOptions = (ctx: ActionContext) => (ctx.signal ? { onStage: ctx.onStage, signal: ctx.signal } : { onStage: ctx.onStage });

function requireVerified(ctx: ActionContext): void {
  if (ctx.ledger.problems.length > 0) throw new ActionError("unverified");
}

/**
 * The duty must follow from the VERIFIED LOGS (ledger.latest), not only from
 * getMatch: same phase, seq, hand, street and actor, and this seat still
 * pending in both. getMatch alone is an RPC claim, and a write's calldata goes
 * to the RPC already at simulation (eth_call), so a share must never be proved
 * for a phase the logs do not support.
 */
function assertLogged(ctx: ActionContext, phase: number): LoggedPhase {
  const { view, ledger, seat } = ctx;
  const at = ledger.latest;
  if (
    view.status !== STATUS.Active ||
    !at ||
    at.phase !== phase ||
    view.phase !== phase ||
    at.seq !== view.seq ||
    at.handId !== view.handId ||
    at.street !== view.street ||
    at.actorSeat !== view.actorSeat ||
    (at.actorSeat !== NONE && at.actorSeat !== seat) ||
    !has(at.pendingMask, seat) ||
    !has(view.pendingMask, seat)
  ) {
    throw new ActionError("state");
  }
  return at;
}

const DUTY_PHASE: Record<ShareDuty["phase"], number> = { hole: PHASE.HoleShares, board: PHASE.BoardShares, showdown: PHASE.Showdown };

/**
 * Share-specific preconditions from verified records. Showdown (own hole
 * shares, the only secret-revealing write) additionally needs: this seat has
 * not folded in the logs or the state, the logged phase is the river showdown,
 * and every board card was opened from audited shares of all seats — which the
 * table cannot reach without every seat's real board-share proofs.
 */
function assertShareDuty(ctx: ActionContext, duty: ShareDuty): void {
  const { view, ledger, seat } = ctx;
  const at = assertLogged(ctx, DUTY_PHASE[duty.phase]);
  const n = view.seatCount;
  const opened = (street: BoardStreet) => boardPositions(n, street).every((i) => ledger.openings.has(i));
  if (duty.phase === "board") {
    if (at.street !== duty.street) throw new ActionError("state");
    for (let s = 1; s < duty.street; s++) if (!opened(s as BoardStreet)) throw new ActionError("state");
  }
  if (duty.phase === "showdown") {
    if (!duty.eligible || ledger.folded.has(seat) || has(view.foldedMask, seat) || at.street !== 3) throw new ActionError("state");
    if (!opened(1) || !opened(2) || !opened(3)) throw new ActionError("state");
  }
}

export async function registerKeyRequest(ctx: ActionContext): Promise<WriteRequest> {
  requireVerified(ctx);
  if (ctx.view.phase !== PHASE.KeyReg) throw new ActionError("state");
  assertLogged(ctx, PHASE.KeyReg);
  const key = await matchKey(ctx, false);
  if (key.status !== "ready") throw new ActionError("key");
  const c = contextOf(ctx);
  const proof = await ctx.prover.prove({ circuit: "keyOwnership", ctx: c, secret: key.secret }, proveOptions(ctx));
  checkCancelled(ctx);
  if (!signalsEqual(proof.publicSignals, expectedKeySignals(ctx.math, { ctx: c, pk: key.publicKey }))) throw new ActionError("mismatch");
  await assertFresh(ctx);
  checkCancelled(ctx);
  return {
    label: "키 등록",
    functionName: "registerKey",
    args: [ctx.matchId, ctx.view.seq, [BigInt(key.publicKey[0]), BigInt(key.publicKey[1])], proof.calldata],
    proofs: 1,
    duty: dutyProbe(ctx),
    authorize: proofGate(ctx, false)
  };
}

export async function shuffleRequest(ctx: ActionContext): Promise<WriteRequest> {
  requireVerified(ctx);
  const { view, ledger, math } = ctx;
  if (view.phase !== PHASE.Shuffle || view.actorSeat !== ctx.seat || ledger.shuffles !== ctx.seat) throw new ActionError("state");
  assertLogged(ctx, PHASE.Shuffle);
  if (math.deckRoot(ledger.deck) !== toDecimal(view.deckRoot)) throw new ActionError("state");
  const joint = ledger.jointPk;
  if (!joint || joint[0] !== toDecimal(view.jointPk[0]) || joint[1] !== toDecimal(view.jointPk[1])) throw new ActionError("state");
  const c = contextOf(ctx);
  const key = ledger.keyedShuffle ? await matchKey(ctx, true) : undefined;
  if (key && (key.status !== "resumed" ||
    ledger.keys[ctx.seat]?.[0] !== key.publicKey[0] || ledger.keys[ctx.seat]?.[1] !== key.publicKey[1])) {
    throw new ActionError("key");
  }
  checkCancelled(ctx);
  const proof = await ctx.prover.prove({ circuit: "shuffle", ctx: c, oldDeck: ledger.deck, jointPk: joint,
    ...(key && { secret: key.secret }) }, proveOptions(ctx));
  checkCancelled(ctx);
  const next = proof.newDeck;
  if (!next || next.length !== 52) throw new ActionError("mismatch");
  const expected = expectedShuffleSignals(math, {
    ctx: c, prevDeck: ledger.deck, nextDeck: next, jointPk: joint, shufflerKey: key?.publicKey
  });
  if (!signalsEqual(proof.publicSignals, expected)) throw new ActionError("mismatch");
  await assertFresh(ctx);
  checkCancelled(ctx);
  return {
    label: "셔플 제출",
    functionName: "submitShuffle",
    args: [ctx.matchId, view.seq, deckToWords(next), proof.calldata],
    proofs: 1,
    duty: dutyProbe(ctx),
    authorize: proofGate(ctx, false)
  };
}

type ShareSubmission = { index: number; ciphertext: bigint[]; share: [bigint, bigint]; proof: Hex };

function checkSharePositions(ctx: ActionContext, duty: ShareDuty, positions: readonly number[]): void {
  requireVerified(ctx);
  const { view, ledger, math } = ctx;
  if (ledger.shuffles !== view.seatCount || math.deckRoot(ledger.deck) !== toDecimal(view.deckRoot)) throw new ActionError("state");
  for (const index of positions) assertMayPublish(view.seatCount, ctx.seat, duty, index);
}

async function shareKey(ctx: ActionContext, duty: ShareDuty) {
  const key = await matchKey(ctx, true);
  if (key.status !== "resumed") throw new ActionError("key");
  assertShareDuty(ctx, duty);
  return key;
}

async function prepareShares(ctx: ActionContext, key: Awaited<ReturnType<typeof shareKey>>, positions: readonly number[],
  parallel = false): Promise<ShareSubmission[]> {
  const c = contextOf(ctx);
  const { ledger, math } = ctx;
  const submissions: ShareSubmission[] = [];
  const statements = positions.map((index) => ({ circuit: "decryptShare" as const, ctx: c, deck: ledger.deck, index, secret: key.secret }));
  checkCancelled(ctx);
  const proofs = parallel && ctx.prover.proveShares ? await ctx.prover.proveShares(statements, proveOptions(ctx)) : undefined;
  for (const [offset, index] of positions.entries()) {
    checkCancelled(ctx);
    const proof = proofs ? proofs[offset] : await ctx.prover.prove(statements[offset], proveOptions(ctx));
    checkCancelled(ctx);
    const share: PointDec = [proof.publicSignals[9], proof.publicSignals[10]];
    const expected = expectedShareSignals(math, { ctx: c, deck: ledger.deck, index, pk: key.publicKey, share });
    if (!signalsEqual(proof.publicSignals, expected)) throw new ActionError("mismatch");
    const ct: Ciphertext = ledger.deck[index];
    submissions.push({ index, ciphertext: ct.map((v) => BigInt(v)), share: [BigInt(share[0]), BigInt(share[1])], proof: proof.calldata });
  }
  return submissions;
}

export type PreparedShowdown = {
  readonly context: Decimal;
  readonly root: bigint;
  readonly key: readonly [bigint, bigint];
  readonly submissions: readonly ShareSubmission[];
};

/** Prepares the proof in the local Worker while the browsers certify the showdown. */
export async function prepareShowdownShares(ctx: ActionContext, positions: readonly number[]): Promise<PreparedShowdown> {
  const duty = { phase: "showdown", eligible: true } as const;
  checkSharePositions(ctx, duty, positions);
  const submissions = await prepareShares(ctx, await shareKey(ctx, duty), positions);
  return { context: contextOf(ctx), root: ctx.view.deckRoot, key: ctx.view.playerPks[ctx.seat], submissions };
}

export async function shareRequest(
  ctx: ActionContext, duty: ShareDuty, positions: readonly number[], prepared?: Promise<PreparedShowdown | undefined>
): Promise<WriteRequest> {
  checkSharePositions(ctx, duty, positions);
  const { view } = ctx;
  const reveal = duty.phase === "showdown";
  const localKey = prepared ? undefined : await shareKey(ctx, duty);
  // No action carrying a share exists until the authenticated showdown opens
  // the gate. It is checked again before simulation and every outbound request.
  if (reveal) {
    assertShareDuty(ctx, duty);
    await obtainShowdown(ctx);
  }
  const cached = reveal ? await prepared : undefined;
  const key = view.playerPks[ctx.seat];
  const submissions = cached && cached.context === contextOf(ctx) && cached.root === view.deckRoot &&
      cached.key[0] === key[0] && cached.key[1] === key[1] &&
      cached.submissions.length === positions.length && cached.submissions.every((s, i) => s.index === positions[i])
    ? cached.submissions : await prepareShares(ctx, localKey ?? await shareKey(ctx, duty), positions, duty.phase === "hole");
  await assertFresh(ctx);
  checkCancelled(ctx);
  const authorize = proofGate(ctx, reveal);
  const confirmFunding = duty.phase === "hole" ? ctx.confirmHoleShareFunding : undefined;
  return {
    label: reveal ? "쇼다운 공개" : duty.phase === "hole" ? "홀카드 조각 게시" : "보드 조각 게시",
    functionName: reveal ? "reveal" : "postShares",
    args: [ctx.matchId, view.seq, submissions],
    proofs: submissions.length,
    duty: dutyProbe(ctx),
    authorize: confirmFunding
      ? async (stage) => (await confirmFunding()) ?? authorize(stage)
      : authorize,
    // FS-01/FS-08 (round-2 review): a reveal whose checkpoint expired while the
    // request waited for an RPC slot is withdrawn right before the wire.
    ...(reveal ? { valid: showdownValid(ctx) } : {})
  };
}

export async function actRequest(ctx: ActionContext, kind: number, amount: bigint): Promise<WriteRequest> {
  requireVerified(ctx);
  if (ctx.view.phase !== PHASE.Bet || ctx.view.actorSeat !== ctx.seat) throw new ActionError("state");
  assertLogged(ctx, PHASE.Bet);
  checkCancelled(ctx);
  await assertFresh(ctx);
  checkCancelled(ctx);
  return {
    label: ["체크", "벳", "콜", "레이즈", "폴드"][kind] ?? "행동",
    functionName: "act",
    args: [ctx.matchId, ctx.view.seq, kind, amount],
    proofs: 0,
    duty: dutyProbe(ctx)
  };
}

export function fundRequest(
  ctx: Pick<ActionContext, "reader" | "matchId" | "seat" | "view" | "prover" | "showdown"> & {
    vault?: ActionContext["vault"];
    signal?: AbortSignal;
    vaultDeadlineMs?: number;
  }
): WriteRequest {
  return {
    label: "예치",
    functionName: "fundMatch",
    args: [ctx.matchId],
    value: ctx.view.stakeWei,
    proofs: 0,
    duty: dutyProbe(ctx),
    // FS-01: no value without a showdown authority for this match and wallet.
    // FS-02: no value reaches a table whose identity differs from the release,
    // nor before this page's Worker accepted the release's circuit manifest.
    // FS-09: nor from a profile whose key storage cannot open and persist.
    // FS-08 (round-2 review): the screen's signal cancels the manifest request and later reads.
    authorize: fundGate(ctx.reader, ctx.prover, ctx.showdown, ctx.vault, ctx.signal, ctx.vaultDeadlineMs)
  };
}

const settledProbe = (reader: TableReader, matchId: Hex, status: number) => async (gate?: SendGate) =>
  (await reader.getMatch(matchId, undefined, gate)).status === status ? ("open" as const) : ("moved" as const);

export function settleRequest(reader: TableReader, matchId: Hex, view: MatchView): WriteRequest {
  return { label: "정산", functionName: "settle", args: [matchId], proofs: 0, duty: settledProbe(reader, matchId, view.status) };
}

/**
 * claimTimeout. In Bet it is an automatic fold (v1.2): the match stays Active
 * and only `seq` advances, so an unconfirmed claim is resolved by status AND
 * seq — a status-only probe would report a landed auto-fold as still open.
 */
export function timeoutRequest(reader: TableReader, matchId: Hex, view: MatchView): WriteRequest {
  return {
    label: view.status === STATUS.Active && view.phase === PHASE.Bet ? "자동 폴드 청구" : "시간 초과 청구",
    functionName: "claimTimeout",
    args: [matchId],
    proofs: 0,
    duty: async (gate?: SendGate) => {
      const now = await reader.getMatch(matchId, undefined, gate);
      return now.status === view.status && now.seq === view.seq ? "open" : "moved";
    }
  };
}

export function withdrawRequest(reader: TableReader, me: Address): WriteRequest {
  return {
    label: "인출",
    functionName: "withdraw",
    args: [],
    proofs: 0,
    duty: async (gate?: SendGate) => ((await reader.bigintView("credits", [getAddress(me)], undefined, gate)) > 0n ? "open" : "recorded")
  };
}
