// Independent re-verification of a match from its public logs.
//
// Nothing a log claims is shown as fact until the browser has checked it:
//   * every ProofAccepted is audited by the Worker against public inputs that
//     are REBUILT here from trusted state (ctx from chain/table/match/hand/
//     phase/seq/actor, the previous deck recomputed locally, registered keys,
//     the joint key computed locally) — never the log's own signals;
//   * the deck chain starts at the public initial deck and every DeckAccepted
//     root is recomputed from the DeckPublished calldata;
//   * share batches must cover exactly the positions the seat owed then
//     (positions.ts), so a published own-hole share before showdown is flagged;
//   * CardOpened is accepted only if auditOpening recomputes the same card
//     from audited shares, one per seat;
//   * the final state is compared with getMatch.
// Any failure marks the table "검증 실패" and the UI blocks further writes.
import type { Address, Hex } from "viem";
import { contextField } from "../crypto/context";
import { toDecimal, type Decimal } from "../crypto/field";
import { auditOpening, duplicateCards, type AuditedShare } from "../crypto/opening";
import { positionsToPost, type BoardStreet, type ShareDuty } from "../crypto/positions";
import type { Ciphertext, PointDec, ProtocolMath } from "../crypto/protocol";
import type { CircuitName } from "../crypto/spec";
import { expectedKeySignals, expectedShareSignals, expectedShuffleSignals } from "../crypto/statements";
import type { AuditResult } from "../prover/messages";
import { NONE, PHASE, STATUS, seatOf, type MatchView } from "../chain/matchView";
import type { TableEvent } from "../chain/events";

export type AuditFn = (circuit: CircuitName, expected: string[], logged: string[], calldata: Hex) => Promise<AuditResult>;

export interface LedgerInput {
  chainId: number;
  table: Address;
  matchId: Hex;
  view: MatchView;
  /** Sorted by (block, logIndex). */
  events: readonly TableEvent[];
  math: ProtocolMath;
  keyedShuffle?: boolean;
  audit: AuditFn;
  /** Audit verdicts keyed by the full audited content (auditKey), reused across refreshes. */
  cache?: Map<string, AuditResult>;
}

export interface Problem {
  code: string;
  text: string;
}

export interface Ledger {
  problems: Problem[];
  auditedProofs: number;
  /** Exact chain entries whose rebuilt public inputs and proof passed the Worker audit. */
  verifiedProofs?: Ev<"ProofAccepted">[];
  keys: (PointDec | undefined)[];
  jointPk?: PointDec;
  /** Latest accepted deck (after the last verified shuffle). */
  deck: Ciphertext[];
  shuffles: number;
  keyedShuffle?: boolean;
  /** Audited shares per deck position. */
  shares: Map<number, AuditedShare[]>;
  /** Cards opened and re-verified in this browser. */
  openings: Map<number, number>;
  folded: Set<number>;
  /**
   * The phase the logs say is current: the highest-seq PhaseAdvanced, with the
   * seats that already recorded their duty at that seq removed from pending.
   * Writes that publish shares are gated on THIS (actions.ts), not on getMatch.
   */
  latest?: LoggedPhase;
  aborted?: { reason: number; violators: Address[] };
  /**
   * v1.2 showdown forfeitures (ShowdownForfeited) as a seat mask. Accepted only
   * for a live (not folded) seat that was pending at a Showdown seq and had no
   * accepted reveal there. The contract keeps the bit in getMatch.pendingMask;
   * the seat's remaining duty is `pendingMask & ~showdownForfeits`.
   */
  showdownForfeits: number;
  cancelled?: number;
  credits: { to: Address; amount: bigint; kind: number }[];
}

export interface LoggedPhase {
  seq: number;
  phase: number;
  handId: number;
  street: number;
  actorSeat: number;
  deadline: bigint;
  /** PhaseAdvanced.pendingMask minus seats with a KeyRegistered / SharesPosted at this seq. */
  pendingMask: number;
}

type Ev<N extends TableEvent["name"]> = Extract<TableEvent, { name: N }>;

const CIRCUIT_BY_ID: Record<number, CircuitName> = { 1: "keyOwnership", 2: "shuffle", 3: "decryptShare" };

export function deckFromWords(words: readonly bigint[]): Ciphertext[] {
  if (words.length !== 208) throw new RangeError("Expected 208 deck words");
  const deck: Ciphertext[] = [];
  for (let i = 0; i < 52; i++) {
    deck.push(words.slice(4 * i, 4 * i + 4).map(toDecimal) as unknown as Ciphertext);
  }
  return deck;
}

export function deckToWords(deck: readonly Ciphertext[]): bigint[] {
  return deck.flatMap((c) => c.map((v) => BigInt(v)));
}

const point = (p: readonly [bigint, bigint]): PointDec => [toDecimal(p[0]), toDecimal(p[1])];

/** Cache key of one audit: circuit, rebuilt statement, logged statement and proof bytes. */
export function auditKey(circuit: CircuitName, expected: readonly string[], logged: readonly string[], proof: string): string {
  return `${circuit}|${expected.join(",")}|${logged.join(",")}|${proof.toLowerCase()}`;
}

export async function buildLedger(input: LedgerInput): Promise<Ledger> {
  const { view, events } = input;
  // Every share statement needs the deck root; decks are never mutated in
  // place here (each verified shuffle replaces the array), so the root is
  // memoised per deck object for this rebuild.
  const roots = new WeakMap<readonly Ciphertext[], Decimal>();
  const math: ProtocolMath = {
    ...input.math,
    deckRoot: (deck) => {
      let root = roots.get(deck);
      if (root === undefined) {
        root = input.math.deckRoot(deck);
        roots.set(deck, root);
      }
      return root;
    }
  };
  const n = view.seatCount;
  const problems: Problem[] = [];
  const fail = (code: string, text: string) => problems.push({ code, text });

  const ledger: Ledger = {
    problems,
    auditedProofs: 0,
    verifiedProofs: [],
    keys: Array.from({ length: n }, () => undefined),
    deck: math.initialDeck(),
    shuffles: 0,
    keyedShuffle: input.keyedShuffle,
    shares: new Map(),
    openings: new Map(),
    folded: new Set(),
    showdownForfeits: 0,
    credits: []
  };

  // seq -> (phase, handId, street) from PhaseAdvanced; the context of every proof.
  const phases = new Map<number, { phase: number; handId: number; street: number; pendingMask: number }>();
  let last: Ev<"PhaseAdvanced"> | undefined;
  for (const e of events) {
    if (e.name !== "PhaseAdvanced") continue;
    if (phases.has(e.seq)) fail("phase-repeat", `순번 ${e.seq}의 단계 기록이 두 번 있습니다.`);
    if (last ? e.seq !== last.seq + 1 : e.seq !== 1) fail("phase-order", `단계 순번이 ${last?.seq ?? 0} 다음에 ${e.seq}로 이어집니다.`);
    phases.set(e.seq, { phase: e.phase, handId: e.handId, street: e.street, pendingMask: e.pendingMask });
    last = e;
  }
  if (last) {
    let pending = last.pendingMask;
    for (const e of events) {
      if ((e.name === "KeyRegistered" || e.name === "SharesPosted") && e.seq === last.seq) {
        const s = seatOf(view, e.name === "KeyRegistered" ? e.player : e.from);
        if (s !== undefined) pending &= ~(1 << s);
      }
    }
    ledger.latest = {
      seq: last.seq,
      phase: last.phase,
      handId: last.handId,
      street: last.street,
      actorSeat: last.actorSeat,
      deadline: last.deadline,
      pendingMask: pending
    };
  }

  const byTx = new Map<string, TableEvent[]>();
  for (const e of events) {
    const list = byTx.get(e.tx) ?? [];
    list.push(e);
    byTx.set(e.tx, list);
  }

  const ctxFor = (seq: number, handId: number, actor: Address, expectPhase: number): Decimal | undefined => {
    const at = phases.get(seq);
    if (!at || at.handId !== handId || at.phase !== expectPhase) {
      fail("context", `순번 ${seq}의 증명이 기록된 단계와 맞지 않습니다.`);
      return undefined;
    }
    return contextField({ chainId: input.chainId, table: input.table, matchId: input.matchId, handId, phase: at.phase, seq, actor });
  };

  const audit = async (e: Ev<"ProofAccepted">, expected: Decimal[]): Promise<boolean> => {
    const circuit = CIRCUIT_BY_ID[e.circuitId];
    if (!circuit) {
      fail("circuit", "알 수 없는 회로 번호의 증명 기록이 있습니다.");
      return false;
    }
    const logged = e.publicSignals.map(toDecimal);
    // Content-addressed: a later response that reuses the same (tx, logIndex)
    // with different signals or proof bytes (hostile RPC, reorg) is audited
    // again instead of inheriting an earlier "ok".
    const key = auditKey(circuit, expected, logged, e.proof);
    let verdict = input.cache?.get(key);
    if (!verdict) {
      verdict = await input.audit(circuit, expected, logged, e.proof);
      input.cache?.set(key, verdict);
    }
    if (!verdict.ok) {
      fail("proof-" + (verdict.reason ?? "invalid"), `순번 ${e.seq}의 ${circuit} 증명을 이 브라우저에서 검증하지 못했습니다(${verdict.reason}).`);
      return false;
    }
    ledger.auditedProofs++;
    ledger.verifiedProofs?.push(e);
    return true;
  };

  const seatFor = (who: Address): number | undefined => {
    const s = seatOf(view, who);
    if (s === undefined) fail("seat", "좌석에 없는 주소의 기록이 있습니다.");
    return s;
  };

  let nextShuffler = 0;
  const shareCounter = new Map<string, number>();

  for (const e of events) {
    switch (e.name) {
      case "KeyRegistered": {
        const seat = seatFor(e.player);
        if (seat === undefined) break;
        if (ledger.keys[seat]) fail("key-repeat", `좌석 ${seat + 1}의 키가 두 번 등록되었습니다.`);
        const proof = (byTx.get(e.tx) ?? []).find(
          (x): x is Ev<"ProofAccepted"> => x.name === "ProofAccepted" && x.circuitId === 1 && x.seq === e.seq && x.actor === e.player
        );
        const ctx = proof && ctxFor(e.seq, proof.handId, e.player, PHASE.KeyReg);
        if (!proof || !ctx) {
          fail("key-proof", `좌석 ${seat + 1}의 키 소유 증명 기록이 없습니다.`);
          break;
        }
        let expected: Decimal[];
        try {
          expected = expectedKeySignals(math, { ctx, pk: point(e.pk) });
        } catch {
          fail("key-point", `좌석 ${seat + 1}의 공개키가 올바른 점이 아닙니다.`);
          break;
        }
        if (await audit(proof, expected)) ledger.keys[seat] = point(e.pk);
        break;
      }
      case "DeckPublished": {
        const txEvents = byTx.get(e.tx) ?? [];
        const accepted = txEvents.find((x): x is Ev<"DeckAccepted"> => x.name === "DeckAccepted" && x.seq === e.seq);
        const proof = txEvents.find((x): x is Ev<"ProofAccepted"> => x.name === "ProofAccepted" && x.circuitId === 2 && x.seq === e.seq);
        if (!accepted || !proof) {
          fail("deck-record", `순번 ${e.seq}의 셔플 기록이 불완전합니다.`);
          break;
        }
        const seat = seatFor(proof.actor);
        if (seat === undefined) break;
        if (seat !== nextShuffler || accepted.shufflerSeat !== seat) fail("shuffle-order", "셔플 순서가 좌석 순서와 다릅니다.");
        let joint = ledger.jointPk;
        if (!joint) {
          try {
            if (ledger.keys.some((k) => k === undefined)) throw new RangeError("missing key");
            joint = math.jointKey(ledger.keys as PointDec[]);
          } catch {
            fail("joint-key", "등록된 키로 공동키를 계산할 수 없습니다.");
            break;
          }
          ledger.jointPk = joint;
        }
        let next: Ciphertext[];
        try {
          next = deckFromWords(e.deck);
        } catch {
          fail("deck-shape", "공개된 덱 형식이 올바르지 않습니다.");
          break;
        }
        const prevRoot = math.deckRoot(ledger.deck);
        let nextRoot: Decimal;
        try {
          nextRoot = math.deckRoot(next);
        } catch {
          fail("deck-shape", "공개된 덱 형식이 올바르지 않습니다.");
          break;
        }
        if (toDecimal(accepted.prevRoot) !== prevRoot || toDecimal(accepted.nextRoot) !== nextRoot) {
          fail("deck-root", `순번 ${e.seq}의 덱 루트가 공개 덱과 맞지 않습니다.`);
          break;
        }
        const ctx = ctxFor(e.seq, proof.handId, proof.actor, PHASE.Shuffle);
        if (!ctx) break;
        const shufflerKey = ledger.keyedShuffle ? ledger.keys[seat] : undefined;
        if (ledger.keyedShuffle && !shufflerKey) {
          fail("shuffle-key", `좌석 ${seat + 1}의 검증된 공개키가 없습니다.`);
          break;
        }
        const expected = expectedShuffleSignals(math, { ctx, prevDeck: ledger.deck, nextDeck: next, jointPk: joint, shufflerKey });
        if (await audit(proof, expected)) {
          ledger.deck = next;
          ledger.shuffles++;
          nextShuffler++;
        }
        break;
      }
      case "ActionTaken": {
        const seat = seatFor(e.player);
        if (seat !== undefined && e.kind === 4) ledger.folded.add(seat);
        break;
      }
      case "SharesPosted": {
        const seat = seatFor(e.from);
        if (seat === undefined) break;
        const at = phases.get(e.seq);
        if (!at || (at.phase !== PHASE.HoleShares && at.phase !== PHASE.BoardShares && at.phase !== PHASE.Showdown)) {
          fail("share-phase", `순번 ${e.seq}의 조각이 조각 단계 밖에서 기록되었습니다.`);
          break;
        }
        if (ledger.shuffles !== n) fail("share-deck", "모든 셔플이 검증되기 전에 조각이 기록되었습니다.");
        if (at.phase === PHASE.Showdown && (ledger.showdownForfeits & (1 << seat)) !== 0) {
          // PokerTable._duty refuses a forfeited seat; such a record contradicts the contract.
          fail("forfeit-reveal", `쇼다운 귀책으로 기록된 좌석 ${seat + 1}의 공개가 뒤이어 기록되었습니다.`);
          break;
        }
        const duty: ShareDuty =
          at.phase === PHASE.HoleShares
            ? { phase: "hole" }
            : at.phase === PHASE.BoardShares
              ? { phase: "board", street: at.street as BoardStreet }
              : { phase: "showdown", eligible: !ledger.folded.has(seat) };
        let owed: number[];
        try {
          owed = positionsToPost(n, seat, duty);
        } catch {
          fail("share-duty", `순번 ${e.seq}의 조각 의무를 계산할 수 없습니다.`);
          break;
        }
        const posted = [...e.indices].sort((x, y) => x - y);
        if (posted.length !== owed.length || posted.some((v, i) => v !== [...owed].sort((x, y) => x - y)[i])) {
          // Includes an own-hole share published before showdown (hidden-card leak).
          fail("share-positions", `좌석 ${seat + 1}이 그 단계에서 허용되지 않은 위치의 조각을 게시했습니다.`);
          break;
        }
        const proofs = (byTx.get(e.tx) ?? []).filter(
          (x): x is Ev<"ProofAccepted"> => x.name === "ProofAccepted" && x.circuitId === 3 && x.seq === e.seq && x.actor === e.from
        );
        if (proofs.length !== e.indices.length) {
          fail("share-proofs", `순번 ${e.seq}의 조각 수와 증명 수가 다릅니다.`);
          break;
        }
        const pk = ledger.keys[seat];
        if (!pk) {
          fail("share-key", `좌석 ${seat + 1}의 검증된 키가 없습니다.`);
          break;
        }
        const counterKey = `${e.seq}:${seat}`;
        if (shareCounter.has(counterKey)) fail("share-repeat", `좌석 ${seat + 1}이 같은 순번에 조각을 두 번 게시했습니다.`);
        shareCounter.set(counterKey, 1);
        for (let i = 0; i < proofs.length; i++) {
          const index = e.indices[i];
          const share = point(e.shares[i]);
          const ctx = ctxFor(e.seq, proofs[i].handId, e.from, at.phase);
          if (!ctx) break;
          let expected: Decimal[];
          try {
            expected = expectedShareSignals(math, { ctx, deck: ledger.deck, index, pk, share });
          } catch {
            fail("share-point", `위치 ${index}의 조각이 올바른 점이 아닙니다.`);
            continue;
          }
          if (!(await audit(proofs[i], expected))) continue;
          const list = ledger.shares.get(index) ?? [];
          if (list.some((s) => s.seat === seat)) fail("share-repeat", `위치 ${index}에 좌석 ${seat + 1}의 조각이 두 번 있습니다.`);
          else list.push({ seat, share });
          ledger.shares.set(index, list);
        }
        break;
      }
      case "CardOpened": {
        if (e.index >= 52) {
          fail("opening-index", "덱 밖의 위치를 공개했다는 기록이 있습니다.");
          break;
        }
        const result = auditOpening(math, {
          seatCount: n,
          index: e.index,
          ciphertext: ledger.deck[e.index],
          shares: ledger.shares.get(e.index) ?? [],
          claimedCard: e.card
        });
        if (result.status === "opened") ledger.openings.set(e.index, result.card);
        else fail("opening-" + (result.status === "rejected" ? result.reason : "pending"), `위치 ${e.index}의 공개 카드가 검증된 조각과 맞지 않습니다.`);
        break;
      }
      case "ProtocolAborted":
        ledger.aborted = { reason: e.reason, violators: e.violators };
        break;
      case "ShowdownForfeited": {
        const seat = seatFor(e.player);
        if (seat === undefined) break;
        const at = phases.get(e.seq);
        const bit = 1 << seat;
        const revealed = shareCounter.has(`${e.seq}:${seat}`);
        if (
          !at ||
          at.phase !== PHASE.Showdown ||
          at.handId !== e.handId ||
          (at.pendingMask & bit) === 0 ||
          ledger.folded.has(seat) ||
          revealed ||
          (ledger.showdownForfeits & bit) !== 0
        ) {
          fail("forfeit-record", `순번 ${e.seq}의 쇼다운 귀책 기록(좌석 ${seat + 1})이 그 단계의 의무와 맞지 않습니다.`);
          break;
        }
        ledger.showdownForfeits |= bit;
        break;
      }
      case "MatchCancelled":
        ledger.cancelled = e.reason;
        break;
      case "SettlementCredited":
        ledger.credits.push({ to: e.to, amount: e.amount, kind: e.kind });
        break;
      default:
        break;
    }
  }

  // Joint key as soon as every registered key is verified (the contract computes
  // it in the last registerKey, before any deck exists). Not computed for a
  // match cancelled at key registration (identity joint key, reason 2).
  if (!ledger.jointPk && n > 0 && ledger.keys.every((k) => k !== undefined) && ledger.cancelled === undefined) {
    try {
      ledger.jointPk = math.jointKey(ledger.keys as PointDec[]);
    } catch {
      fail("joint-key", "등록된 키로 공동키를 계산할 수 없습니다.");
    }
  }

  // Cross-check with the current contract state.
  const viewJoint = view.jointPk;
  const viewJointZero = viewJoint[0] === 0n && viewJoint[1] === 0n;
  const jointDiffers = ledger.jointPk
    ? toDecimal(viewJoint[0]) !== ledger.jointPk[0] || toDecimal(viewJoint[1]) !== ledger.jointPk[1]
    : !viewJointZero;
  if (view.status !== STATUS.None && jointDiffers) {
    fail("state-joint", "테이블의 공동키가 검증한 등록 키로 계산한 공동키와 다릅니다.");
  }
  if (view.status === STATUS.Active) {
    // getMatch is only a claim; the current phase, seq, pending seats, actor,
    // deadline and folds must follow from the verified logs.
    const at = ledger.latest;
    let folded = 0;
    for (const s of ledger.folded) folded |= 1 << s;
    if (
      !at ||
      at.seq !== view.seq ||
      at.phase !== view.phase ||
      at.handId !== view.handId ||
      at.street !== view.street ||
      at.actorSeat !== view.actorSeat ||
      at.deadline !== view.deadline ||
      at.pendingMask !== view.pendingMask ||
      folded !== view.foldedMask
    ) {
      fail("state-phase", "테이블 상태의 단계·순번·의무 좌석·폴드가 검증한 로그와 다릅니다.");
    }
  }
  for (let s = 0; s < n; s++) {
    const registered = view.playerPks[s];
    const local = ledger.keys[s];
    const zero = registered[0] === 0n && registered[1] === 0n;
    if (local ? toDecimal(registered[0]) !== local[0] || toDecimal(registered[1]) !== local[1] : !zero) {
      fail("state-key", `좌석 ${s + 1}의 등록 키가 로그와 테이블 상태에서 다릅니다.`);
    }
  }
  if (ledger.shuffles > 0 && toDecimal(view.deckRoot) !== math.deckRoot(ledger.deck)) {
    fail("state-deck", "테이블의 덱 루트가 검증한 마지막 덱과 다릅니다.");
  }
  for (const [index, card] of ledger.openings) {
    if (view.openedCards[index] !== card) fail("state-card", `위치 ${index}의 카드가 테이블 상태와 다릅니다.`);
  }
  for (let index = 0; index < 52; index++) {
    if (view.openedCards[index] !== NONE && !ledger.openings.has(index)) {
      fail("state-card", `위치 ${index}의 카드가 테이블 상태에는 있지만 검증된 공개 기록이 없습니다.`);
    }
  }
  if (duplicateCards(ledger.openings).length > 0) fail("duplicate-card", "공개된 카드가 중복됩니다. 셔플 검증이 깨졌을 수 있습니다.");
  return ledger;
}

/** Shares from the other seats for a local own-hole decryption. */
export function otherShares(ledger: Ledger, index: number, seat: number): AuditedShare[] {
  return (ledger.shares.get(index) ?? []).filter((s) => s.seat !== seat);
}
