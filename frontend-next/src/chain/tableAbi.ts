// The subset of the PokerTable ABI the browser uses. Written out by hand so
// the bundle does not depend on build output, and compared item by item with
// contracts/out/PokerTable.sol/PokerTable.json in test/tableAbi.test.ts
// (signature, outputs, mutability, indexed flags). Typed as the wide `Abi` on
// purpose: every decoded value is re-validated by matchView.ts / events.ts
// instead of trusting static types for RPC data.
import { keccak256, stringToHex, type Abi, type AbiParameter, type Hex } from "viem";

const p = (type: string, name = ""): AbiParameter => ({ type, name });
const idx = (type: string, name: string) => ({ type, name, indexed: true });
const ev = (type: string, name: string) => ({ type, name, indexed: false });

const ADMISSION: AbiParameter = {
  type: "tuple",
  name: "a",
  components: [
    p("address", "wallet"),
    p("bytes32", "accountTag"),
    p("uint64", "epoch"),
    p("uint256", "maxWei"),
    p("bytes32", "nonce"),
    p("uint64", "expiresAt")
  ]
};

const SHARE_SUBMISSIONS: AbiParameter = {
  type: "tuple[]",
  name: "submissions",
  components: [p("uint8", "index"), p("uint256[4]", "ciphertext"), p("uint256[2]", "share"), p("bytes", "proof")]
};

export const MATCH_VIEW_FIELDS = [
  ["uint8", "status"],
  ["uint16", "rulesId"],
  ["uint8", "policyId"],
  ["uint8", "seatCount"],
  ["uint64", "epoch"],
  ["uint256", "stakeWei"],
  ["address[]", "seats"],
  ["uint16", "fundedMask"],
  ["uint32", "handId"],
  ["uint8", "phase"],
  ["uint32", "seq"],
  ["uint64", "deadline"],
  ["uint16", "pendingMask"],
  ["uint16", "foldedMask"],
  ["uint8", "actorSeat"],
  ["uint256", "deckRoot"],
  ["uint256[2]", "jointPk"],
  ["uint256[2][]", "playerPks"],
  ["uint256", "pot"],
  ["uint256[]", "stacks"],
  ["uint256[]", "committed"],
  ["uint8[]", "openedCards"],
  ["uint8", "street"],
  ["uint256", "buyInWei"],
  ["uint16", "buyInMask"]
] as const;

const MATCH_VIEW: AbiParameter = {
  type: "tuple",
  name: "",
  components: MATCH_VIEW_FIELDS.map(([type, name]) => p(type, name))
};

const fn = (
  name: string,
  inputs: AbiParameter[],
  outputs: AbiParameter[] = [],
  stateMutability: "view" | "pure" | "nonpayable" | "payable" = "nonpayable"
) => ({ type: "function" as const, name, inputs, outputs, stateMutability });

export const TABLE_ABI: Abi = [
  // Matching (PokerMatchmaking)
  fn("issuer", [], [p("address")], "view"),
  fn("seatCount", [], [p("uint8")], "view"),
  fn("epochBlocks", [], [p("uint64")], "view"),
  fn("currentEpoch", [], [p("uint64", "epoch"), p("uint64", "closeHeight"), p("uint64", "seedBlock")], "view"),
  fn("epochFinalized", [p("uint64")], [p("bool")], "view"),
  fn("reservedWallets", [p("address")], [p("bool")], "view"),
  fn("bettingMatch", [p("address")], [p("bytes32")], "view"),
  // Matching policy v1.2 (docs/backend/REPAIR_GAME_V1_2.md): bands + lower bound, funding-default retry epoch.
  fn("matchPolicy", [p("uint64")], [p("uint8"), p("bytes")], "view"),
  fn("minimumMaxWei", [], [p("uint256")], "view"),
  fn("fundingRetryEpoch", [p("address")], [p("uint64")], "view"),
  fn("joinQueue", [ADMISSION, p("bytes", "issuerSig")]),
  fn("finalizeMatch", [p("uint64", "epoch")]),
  // Opt-in table variant with off-chain enrollment and signed rosters.
  fn("backendMatchmaking", [], [p("bool")], "pure"),
  fn("sessionRelay", [], [p("address")], "view"),
  fn("seriesRoot", [p("bytes32")], [p("bytes32")], "view"),
  fn("preparedFunding", [p("bytes32")], [p("bytes32"), p("uint64")], "view"),
  fn("seriesState", [p("bytes32")], [p("bytes32"), p("bool"), p("uint256[3]")], "view"),
  fn("seriesWithdrawalVersion", [], [p("uint8")], "view"),
  fn("withdrawSeries", [p("bytes32")], [], "nonpayable"),
  fn("matchHandLimit", [], [p("uint8")], "view"),
  fn("pendingCashouts", [p("address")], [p("bytes32[]")], "view"),
  fn("depositCollateral", [], [], "payable"),
  fn("depositFundingTickets", [p("uint64")], [], "payable"),
  fn("requestFundingExit", [p("uint64")], [], "nonpayable"),
  fn("withdrawFundingTicket", [p("uint64")], [], "nonpayable"),
  fn("usedNonces", [p("bytes32")], [p("bool")], "view"),
  fn("createMatchedGame", [p("bytes32"), p("address[]"), p("uint256[]"), p("uint64"), p("bytes[]"), p("bytes")]),
  // Table
  fn("fundingSeconds", [], [p("uint64")], "view"),
  fn("actionSeconds", [], [p("uint64")], "view"),
  fn("getMatch", [p("bytes32", "matchId")], [MATCH_VIEW], "view"),
  fn("showdownForfeitures", [p("bytes32", "matchId")], [p("uint16")], "view"),
  fn("showdownState", [p("bytes32", "matchId")], [p("bytes32"), p("uint64")], "view"),
  fn("finalizeClose", [p("bytes32", "matchId")], [], "nonpayable"),
  fn("failureGasReserve", [], [p("uint256")], "pure"),
  fn(
    "bettingState",
    [p("bytes32", "matchId")],
    [p("uint256", "target"), p("uint256", "minimumRaise"), p("uint256[]", "paid"), p("bool", "raiseAllowed")],
    "view"
  ),
  fn("credits", [p("address")], [p("uint256")], "view"),
  // Release identity getters (immutables; chain/release.ts compares them with the pinned release).
  fn("hash2", [], [p("address")], "view"),
  fn("hash5", [], [p("address")], "view"),
  fn("keyVerifier", [], [p("address")], "view"),
  fn("shuffleVerifier", [], [p("address")], "view"),
  fn("shareVerifier", [], [p("address")], "view"),
  fn("fundMatch", [p("bytes32", "id")], [], "payable"),
  // The four proof writes return false (after recording the attributed abort)
  // when the verifier rejects; writeTable requires a simulated `true` (FS-02).
  fn("registerKey", [p("bytes32", "id"), p("uint32", "seq"), p("uint256[2]", "pk"), p("bytes", "proof")], [p("bool")]),
  fn("submitShuffle", [p("bytes32", "id"), p("uint32", "seq"), p("uint256[208]", "deck"), p("bytes", "proof")], [p("bool")]),
  fn("postShares", [p("bytes32", "id"), p("uint32", "seq"), SHARE_SUBMISSIONS], [p("bool")]),
  fn("reveal", [p("bytes32", "id"), p("uint32", "seq"), SHARE_SUBMISSIONS], [p("bool")]),
  fn("act", [p("bytes32", "id"), p("uint32", "seq"), p("uint8", "kind"), p("uint256", "amount")]),
  fn("settle", [p("bytes32", "id")]),
  fn("claimTimeout", [p("bytes32", "id")]),
  fn("withdraw", []),
  // Events
  {
    type: "event",
    name: "QueueJoined",
    inputs: [idx("uint64", "epoch"), idx("address", "wallet"), ev("bytes32", "accountTag"), ev("uint256", "maxWei")]
  },
  {
    type: "event",
    name: "MatchFormed",
    inputs: [
      idx("bytes32", "matchId"),
      idx("uint64", "epoch"),
      ev("address[]", "seats"),
      ev("uint256", "stakeWei"),
      ev("uint16", "rulesId"),
      ev("uint8", "policyId"),
      ev("bytes32", "snapshotRoot"),
      ev("uint64", "seedBlock"),
      ev("bytes32", "seedBlockHash"),
      ev("bytes32", "seed")
    ]
  },
  { type: "event", name: "EpochCancelled", inputs: [idx("uint64", "epoch"), ev("uint8", "reason")] },
  {
    type: "event",
    name: "MatchFunded",
    inputs: [idx("bytes32", "matchId"), idx("address", "wallet"), ev("uint256", "amount")]
  },
  { type: "event", name: "MatchCancelled", inputs: [idx("bytes32", "matchId"), ev("uint8", "reason")] },
  {
    type: "event",
    name: "KeyRegistered",
    inputs: [idx("bytes32", "matchId"), idx("address", "player"), ev("uint32", "seq"), ev("uint256", "pkX"), ev("uint256", "pkY")]
  },
  {
    type: "event",
    name: "DeckAccepted",
    inputs: [
      idx("bytes32", "matchId"),
      idx("uint32", "handId"),
      ev("uint32", "seq"),
      ev("uint8", "shufflerSeat"),
      ev("uint256", "prevRoot"),
      ev("uint256", "nextRoot")
    ]
  },
  {
    type: "event",
    name: "DeckPublished",
    inputs: [idx("bytes32", "matchId"), idx("uint32", "handId"), idx("uint32", "seq"), ev("uint256[208]", "deck")]
  },
  {
    type: "event",
    name: "ProofAccepted",
    inputs: [
      idx("bytes32", "matchId"),
      idx("uint32", "handId"),
      idx("uint32", "seq"),
      ev("address", "actor"),
      ev("uint8", "circuitId"),
      ev("uint256[]", "publicSignals"),
      ev("bytes", "proof")
    ]
  },
  {
    type: "event",
    name: "SharesPosted",
    inputs: [
      idx("bytes32", "matchId"),
      idx("uint32", "handId"),
      idx("address", "from"),
      ev("uint32", "seq"),
      ev("uint8[]", "indices"),
      ev("uint256[2][]", "shares")
    ]
  },
  {
    type: "event",
    name: "ActionTaken",
    inputs: [
      idx("bytes32", "matchId"),
      idx("uint32", "handId"),
      idx("address", "player"),
      ev("uint32", "seq"),
      ev("uint8", "kind"),
      ev("uint256", "amount"),
      ev("uint256", "potAfter")
    ]
  },
  {
    type: "event",
    name: "CardOpened",
    inputs: [idx("bytes32", "matchId"), idx("uint32", "handId"), ev("uint32", "seq"), ev("uint8", "index"), ev("uint8", "card")]
  },
  {
    type: "event",
    name: "PhaseAdvanced",
    inputs: [
      idx("bytes32", "matchId"),
      idx("uint32", "handId"),
      ev("uint8", "phase"),
      ev("uint32", "seq"),
      ev("uint64", "deadline"),
      ev("uint16", "pendingMask"),
      ev("uint8", "street"),
      ev("uint8", "actorSeat")
    ]
  },
  {
    type: "event",
    name: "ProtocolAborted",
    inputs: [idx("bytes32", "matchId"), idx("uint32", "handId"), ev("uint8", "reason"), ev("address[]", "violators")]
  },
  {
    // v1.2: a showdown reveal whose verifier returned false. The seat keeps its
    // pendingMask bit (getMatch follows the accepted-proof log) but owes nothing more.
    type: "event",
    name: "ShowdownForfeited",
    inputs: [idx("bytes32", "matchId"), idx("uint32", "handId"), idx("address", "player"), ev("uint32", "seq"), ev("uint8", "reason")]
  },
  {
    type: "event",
    name: "SettlementCredited",
    inputs: [idx("bytes32", "matchId"), idx("address", "to"), ev("uint256", "amount"), ev("uint8", "kind")]
  },
  {
    type: "event",
    name: "ShowdownLocked",
    inputs: [idx("bytes32", "matchId"), ev("bytes32", "checkpoint"), ev("bool", "recovered"), ev("uint64", "deadline")]
  },
  { type: "event", name: "Withdrawn", inputs: [idx("address", "to"), ev("uint256", "amount")] }
];

/** Canonical `name(type,…)` with tuples expanded, as used for selectors and topics. */
export function canonicalType(param: { type: string; components?: readonly unknown[] }): string {
  if (!param.type.startsWith("tuple")) return param.type;
  const inner = (param.components ?? []).map((c) => canonicalType(c as { type: string; components?: readonly unknown[] }));
  return "(" + inner.join(",") + ")" + param.type.slice(5);
}

export function canonicalSignature(item: { name?: string; inputs?: readonly unknown[] }): string {
  const inputs = (item.inputs ?? []).map((i) => canonicalType(i as { type: string; components?: readonly unknown[] }));
  return `${item.name ?? ""}(${inputs.join(",")})`;
}

/** topic0 of a table event, e.g. eventTopic("PhaseAdvanced"). */
export function eventTopic(name: string): Hex {
  const item = TABLE_ABI.find((i) => i.type === "event" && i.name === name);
  if (!item || item.type !== "event") throw new RangeError("Unknown table event " + name);
  return keccak256(stringToHex(canonicalSignature(item)));
}

/**
 * Table-level custom errors without arguments (PokerTable / PokerMatchmaking).
 * Proof-path errors are classified by reverts.ts; these are user messages for
 * the state-machine guards, decoded only from an exact 4-byte revert.
 */
export const TABLE_ERROR_TEXT: Record<string, string> = {
  "InvalidPhase()": "테이블 단계가 바뀌었습니다. 상태를 다시 읽었습니다.",
  "StaleSequence()": "다른 제출이 먼저 기록되어 순번이 바뀌었습니다. 상태를 다시 읽었습니다.",
  "DeadlinePassed()": "기한이 지나 제출할 수 없습니다.",
  "TimeoutNotReady()": "아직 기한 전이라 시간 초과를 청구할 수 없습니다.",
  "IneligibleActor()": "지금은 이 지갑의 차례나 의무가 아닙니다.",
  "InvalidAction()": "현재 베팅 규칙에서 허용되지 않는 행동이나 금액입니다.",
  "InvalidStake()": "예치액이 공통 상한 C와 정확히 같아야 합니다.",
  "NothingToWithdraw()": "인출할 금액이 없습니다.",
  "WithdrawalFailed()": "인출 전송이 실패했습니다. 잔액은 그대로입니다.",
  "ReentrantWithdrawal()": "인출 재진입이 거부되었습니다.",
  "InvalidAdmission()":
    "입장권이 거부되었습니다(만료, 다른 epoch, 이미 사용, 서명자 불일치, 입장 마감, 매칭 범위 밖 최대 베팅액 또는 미예치 후 재입장 제한).",
  "AlreadyReserved()": "이 지갑 또는 계정은 이미 대기열이나 진행 중인 매치에 있습니다.",
  "QueueFull()": "이번 epoch 대기열이 가득 찼습니다.",
  "EpochNotReady()": "시드 블록이 아직 지나지 않았습니다.",
  "EpochAlreadyFinalized()": "이 epoch는 이미 확정되었습니다.",
  "UnsupportedChain()": "지원하지 않는 체인입니다."
};
