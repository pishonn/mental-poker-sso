// Classification of reverted proof submissions for the proof UX.
//
// A revert rolls back the whole transaction, so a reverted submission never
// records a forfeiture: the contracts attribute a failed proof only when the
// verifier returns false inside a successful transaction (ProtocolAborted).
// What differs between reverts is what the player should do next. The error
// table mirrors the custom errors on the proof path in contracts/src
// (Groth16Proofs, PokerProofStatements, PokerCommitments, PokerBabyJub,
// PokerShareBatch, PokerShareRound);
// test/reverts.test.ts fails if those declarations drift from this table.
//
// Classification is decided from complete raw revert bytes only. viem's
// simulateContract replaces the bytes with a decoded form that cannot show
// trailing data, so that form is never classified; the caller re-reads the raw
// bytes with a plain eth_call instead (classifySubmissionFailure).
//
// Revert data is trusted only from the client's own pre-send simulation.
// Errors from the wallet send are never classified as reverts, whatever hex
// they carry; they are "unconfirmed" until a receipt or the table state says
// otherwise (SubmissionStage, checkUnconfirmedSubmission).
import { decodeAbiParameters, encodeAbiParameters, keccak256, toHex, type AbiParameter, type Address, type Hex } from "viem";

export type RevertDisposition =
  /** Not enough gas left for the verifier call; resend with a higher limit. */
  | "retry-more-gas"
  /** The contract rejected the submitted encoding before verification. */
  | "rejected-input"
  /** The submission no longer matches table state (already recorded, phase moved). */
  | "stale-state"
  /** A contract-side arithmetic or invariant check failed. */
  | "contract-fault"
  /** No data, incomplete data, or an error this client does not know. */
  | "unexplained";

interface KnownError {
  signature: string;
  disposition: RevertDisposition;
}

export const PROOF_PATH_ERRORS: readonly KnownError[] = [
  { signature: "InsufficientVerificationGas()", disposition: "retry-more-gas" },
  { signature: "MalformedProofLength(uint256)", disposition: "rejected-input" },
  { signature: "NonCanonicalProofCoordinate(uint256)", disposition: "rejected-input" },
  { signature: "NonCanonicalCoordinate(uint256)", disposition: "rejected-input" },
  { signature: "InvalidDeckPosition(uint8)", disposition: "rejected-input" },
  { signature: "NonCanonicalDeckCoordinate(uint256)", disposition: "rejected-input" },
  // PokerShareBatch (8th round): the submitted index set is not exactly the
  // positions owed now (missing, duplicate or not publishable).
  { signature: "InvalidShareBatchPositions()", disposition: "rejected-input" },
  // The table derived a duty with no positions (e.g. a folded seat at
  // showdown); the client's view of the phase is stale.
  { signature: "InvalidShareDuty()", disposition: "stale-state" },
  // PokerShareRound (9th round): this seat's share for the position is already
  // recorded (e.g. a duplicate of a mined submission), or the round's seat
  // count / deck root differs from the accepted one.
  { signature: "ShareAlreadyRecorded(uint8)", disposition: "stale-state" },
  { signature: "ShareRoundMismatch()", disposition: "stale-state" },
  { signature: "InvalidPoint()", disposition: "contract-fault" },
  { signature: "InvalidPointCount()", disposition: "contract-fault" },
  { signature: "InvalidProjectivePoint()", disposition: "contract-fault" },
  { signature: "InversionFailed()", disposition: "contract-fault" },
  { signature: "UnknownCard()", disposition: "contract-fault" }
];

// Solidity built-ins; also positive controls for the selector computation.
const BUILTIN_ERRORS: readonly KnownError[] = [
  { signature: "Error(string)", disposition: "unexplained" },
  { signature: "Panic(uint256)", disposition: "contract-fault" }
];

export function errorSelector(signature: string): Hex {
  return keccak256(toHex(signature)).slice(0, 10) as Hex;
}

const BY_SELECTOR = new Map(
  [...PROOF_PATH_ERRORS, ...BUILTIN_ERRORS].map((entry) => {
    const open = entry.signature.indexOf("(");
    return [
      errorSelector(entry.signature),
      { ...entry, name: entry.signature.slice(0, open), params: entry.signature.slice(open + 1, -1) }
    ] as const;
  })
);

export interface RevertInfo {
  disposition: RevertDisposition;
  /** Custom error name, or undefined when the data is empty or unknown. */
  errorName?: string;
  /** Decoded numeric arguments as decimal strings (never free text). */
  args: string[];
  /** Always false: a reverted transaction changes no state. */
  forfeited: false;
  message: string;
}

const MESSAGES: Record<RevertDisposition, string> = {
  "retry-more-gas":
    "검증에 쓸 가스가 부족해 트랜잭션이 되돌려졌습니다. 상태와 예치금은 그대로이며 몰수는 없습니다. 기한 안에 가스 한도를 늘려 다시 보내세요.",
  "rejected-input":
    "계약이 제출 형식을 검증 전에 거부해 트랜잭션이 되돌려졌습니다. 몰수는 없습니다. 같은 데이터로 다시 보내지 마세요. 브라우저 검사를 통과한 값이 거부되었다면 클라이언트와 계약의 인코딩이 어긋난 것입니다.",
  "stale-state":
    "이 조각이 이미 기록되었거나 테이블 단계가 바뀌어 트랜잭션이 되돌려졌습니다. 몰수는 없습니다. 같은 데이터로 다시 보내지 말고 테이블 상태를 다시 읽으세요.",
  "contract-fault":
    "계약 내부 조건이 실패해 트랜잭션이 되돌려졌습니다. 몰수는 없습니다. 테이블 상태를 다시 읽고 검증 패널을 확인하세요.",
  unexplained:
    "트랜잭션이 되돌려졌지만 원인을 알 수 없습니다. 몰수는 없습니다. 가스 한도, 순번과 기한이 바뀌었는지 확인한 뒤 다시 시도하세요."
};

const HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const INTEGER_TYPE = /^(u?)int(\d*)$/;

/** True for non-integer ABI types, or an integer value within its declared width. */
function fitsIntegerType(type: string, value: unknown): boolean {
  const match = INTEGER_TYPE.exec(type);
  if (!match) return true;
  const bits = BigInt(match[2] === "" ? 256 : Number(match[2]));
  let big: bigint;
  if (typeof value === "bigint") big = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) big = BigInt(value);
  else return false;
  if (match[1] === "u") return big >= 0n && big < 1n << bits;
  return big >= -(1n << (bits - 1n)) && big < 1n << (bits - 1n);
}

/** Classifies raw revert data (`0x` + 4-byte selector + ABI arguments). */
export function classifyRevert(data: unknown): RevertInfo {
  const unexplained: RevertInfo = { disposition: "unexplained", args: [], forfeited: false, message: MESSAGES.unexplained };
  if (typeof data !== "string" || !HEX.test(data) || data.length < 10) return unexplained;
  const known = BY_SELECTOR.get(data.slice(0, 10).toLowerCase() as Hex);
  if (!known) return unexplained;
  let args: string[] = [];
  if (known.params !== "") {
    try {
      const params: AbiParameter[] = known.params.split(",").map((type) => ({ type }));
      const body = ("0x" + data.slice(10)) as Hex;
      const decoded = decodeAbiParameters(params, body);
      // viem 2.21 decodes and re-encodes integers as whole 32-byte words
      // without checking the declared width, and the decoder ignores trailing
      // bytes. Only the canonical encoding is accepted: every integer must fit
      // its declared type (rejects a uint8 word of 256 or dirty high bits) and
      // re-encoding must reproduce the bytes exactly (rejects trailing data).
      if (!params.every((param, i) => fitsIntegerType(param.type, decoded[i]))) return unexplained;
      if (encodeAbiParameters(params, [...decoded]).toLowerCase() !== body.toLowerCase()) {
        return unexplained;
      }
      // Error(string) carries contract-chosen text; it is not echoed to the UI.
      args = decoded.map((value) => (typeof value === "bigint" || typeof value === "number" ? String(value) : ""));
      if (known.name === "Error") args = [];
    } catch {
      return unexplained;
    }
  } else if (data.length !== 10) {
    return unexplained;
  }
  return {
    disposition: known.disposition,
    errorName: known.name,
    args,
    forfeited: false,
    message: MESSAGES[known.disposition]
  };
}

const isRawRevert = (value: unknown): value is Hex => typeof value === "string" && HEX.test(value) && value.length >= 10;
const SELECTOR = /^0x[0-9a-fA-F]{8}$/;

const MAX_DEPTH = 8;

/** Depth-limited walk over `error`, `error.cause`, ...; never reads messages. */
function* errorChain(error: unknown): Generator<Record<string, unknown>> {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_DEPTH && current !== null && typeof current === "object"; depth++) {
    const record = current as Record<string, unknown>;
    yield record;
    current = record.cause;
  }
}

/**
 * Finds complete raw revert bytes in a wallet/RPC error. EIP-1193 providers
 * nest them as `data`, `data.data`, `raw` or `cause.*`; viem's `call` keeps them
 * on the RPC error at the end of its cause chain.
 *
 * viem 2.21 `simulateContract` (ContractFunctionRevertedError) keeps only a
 * decoded `data = { abiItem, errorName, args }` or a 4-byte `signature`. Both
 * forms hide trailing bytes and out-of-width words, so they are not revert data
 * and this function returns undefined for them (see revertDataLost and
 * classifySubmissionFailure).
 */
export function extractRevertData(error: unknown): Hex | undefined {
  for (const record of errorChain(error)) {
    const nested = record.data !== null && typeof record.data === "object" ? (record.data as Record<string, unknown>).data : undefined;
    for (const candidate of [record.raw, record.data, nested]) {
      if (isRawRevert(candidate)) return candidate;
    }
  }
  return undefined;
}

interface DecodedRevert {
  /** Selector of the error viem decoded, or undefined if it cannot be rebuilt. */
  selector?: Hex;
}

/** The selector-bearing shape viem leaves after dropping raw bytes, if any. */
function findDecodedRevert(error: unknown): DecodedRevert | undefined {
  for (const record of errorChain(error)) {
    const signature = record.signature;
    if (typeof signature === "string" && SELECTOR.test(signature)) {
      return { selector: signature.toLowerCase() as Hex };
    }
    const data = record.data;
    if (data === null || typeof data !== "object") continue;
    const { abiItem, errorName } = data as Record<string, unknown>;
    if (typeof errorName !== "string") continue;
    const item = (abiItem ?? {}) as { type?: unknown; name?: unknown; inputs?: unknown };
    const inputs = Array.isArray(item.inputs) ? (item.inputs as unknown[]) : undefined;
    const types = inputs?.map((input) => (input as { type?: unknown } | null)?.type);
    if (item.type !== "error" || item.name !== errorName || !types || !types.every((t) => typeof t === "string" && !t.startsWith("tuple"))) {
      return {};
    }
    return { selector: errorSelector(`${errorName}(${types.join(",")})`) };
  }
  return undefined;
}

/**
 * True when the error says the call reverted but only viem's decoded form
 * survived, so the raw bytes must be re-read before classification.
 */
export function revertDataLost(error: unknown): boolean {
  return extractRevertData(error) === undefined && findDecodedRevert(error) !== undefined;
}

/** The submission's eth_call parameters (same sender, calldata and gas limit). */
export interface RevertCall {
  to: Address;
  data: Hex;
  account?: Address;
  gas?: bigint;
}

/** A plain eth_call that rejects with the RPC error, e.g. `(r) => publicClient.call(r)`. */
export type RevertCallFn = (request: RevertCall) => Promise<unknown>;

/**
 * Re-runs the submission as a plain eth_call and returns the complete raw
 * revert bytes, or undefined if it no longer reverts or carries no raw data.
 * The re-read executes against current state; for InsufficientVerificationGas
 * the original gas limit must be passed or the node's default limit applies.
 */
export async function rereadRevertData(call: RevertCallFn, request: RevertCall): Promise<Hex | undefined> {
  try {
    await call(request);
  } catch (error) {
    return extractRevertData(error);
  }
  return undefined;
}

export type RevertSource =
  /** Raw bytes were present in the submission error. */
  | "raw"
  /** Raw bytes were re-read with eth_call and match viem's decoded selector. */
  | "reread"
  /** Only viem's decoded form exists and no matching raw bytes were obtained. */
  | "lost";

/**
 * A failure that carried revert evidence (raw bytes or viem's decoded form).
 * Both come from eth_call / eth_estimateGas executions that run BEFORE a
 * transaction is broadcast, so nothing was recorded and nothing was forfeited.
 */
export interface RevertedSubmission extends RevertInfo {
  outcome: "reverted";
  source: RevertSource;
}

/**
 * A failure with no revert evidence (lost response, wallet or network error).
 * Whether the transaction was broadcast is unknown: it may be pending or even
 * mined. Neither a revert nor the absence of a forfeiture is claimed; the
 * caller must run `checkUnconfirmedSubmission` before offering a resend
 * (round-9 peer finding).
 */
export interface UnconfirmedSubmission {
  outcome: "unconfirmed";
  source: "none";
  disposition: "unconfirmed";
  errorName?: undefined;
  args: [];
  forfeited: "unknown";
  message: string;
}

export type SubmissionFailure = RevertedSubmission | UnconfirmedSubmission;

export const UNCONFIRMED_MESSAGE =
  "전송 결과를 확인할 수 없습니다. 트랜잭션이 전송되었는지, 블록에 포함되었는지 아직 모릅니다. 영수증과 테이블 상태를 확인하기 전에는 다시 보내지 마세요.";

/**
 * Where the failing call ran. The provenance of the error is decided by the
 * caller's own control flow, never by the error's shape (round-10 peer finding):
 *
 * - "simulation": the client's own `simulateContract` / `call` /
 *   `estimateGas`, executed BEFORE the client invoked any wallet send. Nothing
 *   was broadcast by this attempt, so revert data here is a genuine pre-send
 *   revert and `forfeited: false` is truthful.
 * - "broadcast": the wallet send itself (`writeContract`, `sendTransaction`,
 *   EIP-1193 `eth_sendTransaction`). A wallet or RPC may attach arbitrary hex
 *   `data` (e.g. a 32-byte transaction hash on a -32603 internal error) and may
 *   already have broadcast the transaction, so the error is never read as a
 *   revert. The outcome is always `unconfirmed`; a revert is established only
 *   by a receipt (`checkUnconfirmedSubmission` -> "mined-reverted").
 */
export type SubmissionStage =
  | { stage: "simulation"; reread?: { call: RevertCallFn; request: RevertCall } }
  | { stage: "broadcast" };

const unconfirmed = (): UnconfirmedSubmission => ({
  outcome: "unconfirmed",
  source: "none",
  disposition: "unconfirmed",
  args: [],
  forfeited: "unknown",
  message: UNCONFIRMED_MESSAGE
});

/**
 * Classifies a failed submission. Errors from the "broadcast" stage are always
 * `unconfirmed` (see SubmissionStage). For the "simulation" stage the class is
 * decided from complete raw bytes only. When viem kept just its decoded form,
 * the raw bytes are re-read with `reread`; the result is used only if its
 * selector equals the one viem decoded (otherwise the state changed in between
 * and the outcome stays unexplained). Without raw bytes the result is always
 * unexplained, never inferred from the decoded name. Without any revert
 * evidence the result is `unconfirmed`, not a revert. A missing or
 * unrecognised stage is treated as "broadcast" (fail closed).
 */
export async function classifySubmissionFailure(error: unknown, context: SubmissionStage): Promise<SubmissionFailure> {
  if (context === null || typeof context !== "object" || context.stage !== "simulation") return unconfirmed();
  const reread = context.reread;
  const reverted = (info: RevertInfo, source: RevertSource): RevertedSubmission => ({ ...info, outcome: "reverted", source });
  const raw = extractRevertData(error);
  if (raw !== undefined) return reverted(classifyRevert(raw), "raw");
  const decoded = findDecodedRevert(error);
  if (decoded === undefined) return unconfirmed();
  if (reread === undefined || decoded.selector === undefined) return reverted(classifyRevert(undefined), "lost");
  const data = await rereadRevertData(reread.call, reread.request);
  if (data === undefined || data.slice(0, 10).toLowerCase() !== decoded.selector) {
    return reverted(classifyRevert(undefined), "lost");
  }
  return reverted(classifyRevert(data), "reread");
}

/** Read-only probes for resolving an unconfirmed submission. */
export interface SubmissionProbe {
  /** Transaction hash, if the wallet returned one before the failure. */
  hash?: Hex;
  /** Receipt status for `hash`; undefined while no receipt exists. */
  receiptStatus?: (hash: Hex) => Promise<"success" | "reverted" | undefined>;
  /**
   * The sender's nonces; pending > latest means a sent transaction is not mined
   * yet. Required: without it a pending transaction cannot be ruled out, so no
   * resend is ever allowed (round-10 peer finding). It must query the node the
   * wallet broadcasts to; another node may not have seen the transaction yet.
   */
  nonces?: () => Promise<{ latest: number | bigint; pending: number | bigint }>;
  /**
   * Table state for THIS submission at its expected seq (getMatch phase, seq,
   * pendingMask): still owed, already recorded, or the phase/seq moved on.
   */
  duty: () => Promise<"open" | "recorded" | "moved">;
}

export type SubmissionCheckStatus =
  /** The receipt shows success; display the on-chain result. */
  | "mined"
  /** The receipt shows a revert: nothing recorded, no forfeiture. */
  | "mined-reverted"
  /** A sent transaction is not mined yet; wait and check again. */
  | "pending"
  /** The table already records this duty as done. */
  | "recorded"
  /** The phase or seq moved on; the prepared submission is stale. */
  | "moved"
  /** No transaction is pending and the duty is still owed at the same seq. */
  | "resend-allowed"
  /** A probe failed; nothing is known yet. */
  | "unknown";

export interface SubmissionCheck {
  status: SubmissionCheckStatus;
  /** True only for "resend-allowed". */
  mayResend: boolean;
  message: string;
}

const CHECK_MESSAGES: Record<SubmissionCheckStatus, string> = {
  mined: "트랜잭션이 블록에 포함되었습니다. 결과는 온체인 이벤트로 표시합니다. 다시 보내지 마세요.",
  "mined-reverted":
    "트랜잭션이 블록에 포함됐지만 되돌려졌습니다. 기록된 것이 없고 몰수도 없습니다. 테이블 상태를 다시 읽은 뒤 다시 시도하세요.",
  pending: "전송된 트랜잭션이 아직 블록에 포함되지 않았습니다. 다시 보내지 말고 잠시 후 다시 확인하세요.",
  recorded: "테이블에 이 제출이 이미 기록되어 있습니다. 다시 보내지 마세요.",
  moved: "테이블 단계나 순번이 바뀌었습니다. 준비한 제출은 더 이상 유효하지 않으니 상태를 다시 읽으세요.",
  "resend-allowed":
    "대기 중인 트랜잭션이 없고 의무가 같은 순번에서 아직 남아 있습니다. 기한 안에 다시 보낼 수 있습니다.",
  unknown: "상태를 확인하지 못했습니다. 다시 보내지 말고 확인을 다시 시도하세요."
};

const check = (status: SubmissionCheckStatus): SubmissionCheck => ({
  status,
  mayResend: status === "resend-allowed",
  message: CHECK_MESSAGES[status]
});

/**
 * repair_stability round 10 (FS-08): a possibly broadcast submission that was
 * deliberately not probed (its screen was left). Nothing is known: "unknown",
 * never a resend.
 */
export function unresolvedCheck(): SubmissionCheck {
  return check("unknown");
}

/**
 * Resolves an unconfirmed submission before any resend is offered:
 * receipt (if a hash is known) -> pending nonces -> table duty. Any probe
 * failure or unexpected answer yields "unknown" (no resend). Without a nonce
 * probe a pending transaction cannot be ruled out: a known hash without a
 * receipt is "pending", otherwise the table duty may still report "recorded"
 * or "moved", but an open duty is "unknown", never "resend-allowed". A resend
 * is allowed only when the nonce probe shows nothing pending and the duty is
 * still owed at the expected seq; every table write binds that seq, so if an
 * earlier copy lands first the resend reverts as stale state instead of acting
 * twice.
 */
export async function checkUnconfirmedSubmission(probe: SubmissionProbe): Promise<SubmissionCheck> {
  try {
    if (probe.hash !== undefined && typeof probe.receiptStatus === "function") {
      const status = await probe.receiptStatus(probe.hash);
      if (status === "success") return check("mined");
      if (status === "reverted") return check("mined-reverted");
      if (status !== undefined) return check("unknown");
    }
    let nothingPending = false;
    if (typeof probe.nonces === "function") {
      const { latest, pending } = await probe.nonces();
      const l = BigInt(latest);
      const p = BigInt(pending);
      if (l < 0n || p < l) return check("unknown");
      if (p > l) return check("pending");
      nothingPending = true;
    } else if (probe.hash !== undefined) {
      return check("pending");
    }
    const duty = await probe.duty();
    if (duty === "recorded") return check("recorded");
    if (duty === "moved") return check("moved");
    if (duty === "open" && nothingPending) return check("resend-allowed");
    return check("unknown");
  } catch {
    return check("unknown");
  }
}

/**
 * Contract constant: Groth16Proofs reverts with InsufficientVerificationGas
 * when gasleft() < VERIFIER_GAS + CALL_HEADROOM before each verifier call.
 * test/reverts.test.ts reads both constants from the Solidity source.
 */
export const VERIFIER_GAS_FLOOR = 420_000n;

/**
 * Gas limit for a proof submission: the node's estimate plus 25 %, and never
 * below one verifier floor per proof plus the batch failure reserve.
 * PokerShareBatch requires `gasleft() >= 420,000 + failureGasReserve` before
 * every proof, so the last proof of a batch needs at least that much left.
 * The table's reserve is not fixed yet (BE-7a); it defaults to 0 here.
 * Provisional; not yet calibrated against measured Anvil or Arbitrum Sepolia
 * receipts.
 */
export function submissionGasLimit(estimate: bigint, proofCount: number, failureGasReserve: bigint = 0n): bigint {
  if (typeof estimate !== "bigint" || estimate <= 0n) throw new RangeError("Gas estimate must be a positive bigint");
  if (!Number.isInteger(proofCount) || proofCount < 1 || proofCount > 64) throw new RangeError("Proof count out of range");
  if (typeof failureGasReserve !== "bigint" || failureGasReserve < 0n) throw new RangeError("Gas reserve must be a non-negative bigint");
  const padded = (estimate * 125n + 99n) / 100n;
  const floor = VERIFIER_GAS_FLOOR * BigInt(proofCount) + failureGasReserve;
  return padded > floor ? padded : floor;
}
