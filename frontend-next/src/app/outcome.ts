// User-facing text for a table write outcome. Forfeiture is never inferred
// from a revert: only an on-chain ProtocolAborted records one.
import type { WriteOutcome } from "../chain/tableClient";

export function describeOutcome(outcome: WriteOutcome): { text: string; tone: "ok" | "warn" | "error" } {
  switch (outcome.status) {
    case "mined":
      return { text: "트랜잭션이 블록에 포함되었습니다. 결과는 온체인 기록으로 다시 검증합니다.", tone: "ok" };
    case "mined-reverted":
      return { text: "트랜잭션이 블록에 포함됐지만 되돌려졌습니다. 기록된 것이 없고 몰수도 없습니다.", tone: "warn" };
    case "wrong-chain":
      return { text: "지갑이 이 배포의 체인에 있지 않아 보내지 않았습니다.", tone: "error" };
    case "stale-wallet":
      return { text: "준비하는 동안 지갑이 바뀌어 전송하지 않았습니다.", tone: "warn" };
    case "verifier-false":
      return {
        text: "전송 전 시뮬레이션에서 계약의 증명 검증 결과가 true가 아니어서 보내지 않았습니다. 보냈다면 이 좌석의 귀책 종료로 기록되었을 수 있습니다. 배포 verifier와 브라우저 회로가 같은지 확인하세요.",
        tone: "error"
      };
    case "blocked":
      return { text: outcome.reason, tone: "error" };
    case "rejected": {
      const f = outcome.failure;
      const detail = outcome.tableError ?? f.message;
      return { text: `전송 전 시뮬레이션에서 거부되어 보내지 않았습니다. ${detail}`, tone: "warn" };
    }
    case "unconfirmed":
      return { text: `${outcome.failure.message} ${outcome.check.message}`, tone: "warn" };
  }
}
