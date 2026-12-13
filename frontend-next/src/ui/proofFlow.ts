// Pure state machine and copy for the proof progress UI. Rendering lives in
// proofPanel.ts so this logic is testable without a DOM.
import type { ProverErrorKind } from "../prover/errors";
import { STAGES, type Stage } from "../prover/messages";

export type StageState = "pending" | "active" | "done" | "failed";

export interface FlowState {
  status: "idle" | "running" | "done" | "failed" | "cancelled";
  stages: Record<Stage, StageState>;
  errorKind?: ProverErrorKind;
  summary?: string;
}

export type FlowEvent =
  | { type: "start" }
  | { type: "stage"; stage: Stage }
  | { type: "done"; summary: string }
  | { type: "error"; kind: ProverErrorKind };

const allStages = (state: StageState): Record<Stage, StageState> =>
  Object.fromEntries(STAGES.map((s) => [s, state])) as Record<Stage, StageState>;

export const initialFlow: FlowState = { status: "idle", stages: allStages("pending") };

export const STAGE_LABEL: Record<Stage, string> = {
  artifacts: "회로 파일 무결성 확인",
  witness: "witness 계산",
  prove: "증명 생성",
  verify: "로컬 검증"
};

export const ERROR_TEXT: Record<ProverErrorKind, string> = {
  configuration: "증명기 설정이 올바르지 않아 시작하지 않았습니다.",
  manifest: "회로 매니페스트가 이 빌드에 고정된 값과 다릅니다. 증명 기능을 멈췄습니다.",
  "artifact-unavailable": "회로 파일을 불러오지 못했습니다. 네트워크나 게이트웨이를 확인하세요.",
  "artifact-integrity": "회로 파일의 SHA-256이 매니페스트와 다릅니다. 증명 기능을 멈췄습니다.",
  "unsound-setup": "검증 키가 위조 가능한 설정(δ=γ 등)이라 증명과 검증을 모두 멈췄습니다. 회로를 다시 빌드해야 합니다.",
  "invalid-statement": "현재 상태로는 만들 수 없는 증명입니다. 아무것도 전송하지 않았습니다.",
  witness: "입력이 회로 제약을 만족하지 않아 증명을 만들지 않았습니다.",
  prove: "증명 생성 중 오류가 났습니다. 아무것도 전송하지 않았습니다.",
  "statement-mismatch": "증명의 공개 입력이 요청한 내용과 달라 버렸습니다. 전송하지 않았습니다.",
  "local-verify": "로컬 검증에 실패해 전송하지 않았습니다. 잘못된 증명을 보내면 담보를 잃을 수 있습니다.",
  "out-of-memory": "브라우저 메모리가 부족합니다. 다른 탭을 닫고 다시 시도하세요.",
  cancelled: "증명을 취소했습니다. 아무것도 전송하지 않았습니다.",
  timeout: "증명기가 제한 시간 안에 응답하지 않아 멈추고 다시 시작합니다. 아무것도 전송하지 않았습니다. 다시 시도할 수 있습니다.",
  internal: "증명기가 예기치 않게 멈췄습니다. 아무것도 전송하지 않았습니다."
};

export function reduceFlow(state: FlowState, event: FlowEvent): FlowState {
  switch (event.type) {
    case "start":
      return { status: "running", stages: { ...allStages("pending"), [STAGES[0]]: "active" } };
    case "stage": {
      if (state.status !== "running") return state;
      const target = STAGES.indexOf(event.stage);
      const stages = { ...state.stages };
      STAGES.forEach((s, i) => {
        if (i < target) stages[s] = "done";
        else if (i === target) stages[s] = "active";
      });
      return { ...state, stages };
    }
    case "done":
      if (state.status !== "running") return state;
      return { status: "done", stages: allStages("done"), summary: event.summary };
    case "error": {
      if (state.status !== "running") return state;
      const stages = { ...state.stages };
      for (const s of STAGES) {
        if (stages[s] === "active") stages[s] = event.kind === "cancelled" ? "pending" : "failed";
      }
      return { status: event.kind === "cancelled" ? "cancelled" : "failed", stages, errorKind: event.kind };
    }
  }
}

export function activeStage(state: FlowState): Stage | undefined {
  return STAGES.find((s) => state.stages[s] === "active");
}

export function statusText(state: FlowState): string {
  switch (state.status) {
    case "idle":
      return "대기 중";
    case "running": {
      const stage = activeStage(state);
      return stage ? `${STAGE_LABEL[stage]} 중…` : "진행 중…";
    }
    case "done":
      return state.summary ?? "완료";
    case "failed":
    case "cancelled":
      return ERROR_TEXT[state.errorKind ?? "internal"];
  }
}

export interface DeadlineView {
  remainingSeconds: number;
  tone: "ok" | "tight" | "expired";
  text: string;
}

function clock(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Deadlines come from the contract and are compared with the latest
 * block.timestamp, never the local clock. Submission is allowed only while
 * block.timestamp < deadline.
 */
export function describeDeadline(chainNow: bigint, deadline: bigint, estimateSeconds?: number): DeadlineView {
  const remaining = deadline - chainNow;
  if (remaining <= 0n) {
    return { remainingSeconds: 0, tone: "expired", text: "기한이 지났습니다. 이 증명은 제출하지 않습니다." };
  }
  const seconds = remaining > 86_400n ? 86_400 : Number(remaining);
  const tight = estimateSeconds !== undefined && seconds < estimateSeconds * 1.5;
  return {
    remainingSeconds: seconds,
    tone: tight ? "tight" : "ok",
    text: tight
      ? `체인 기준 남은 시간 ${clock(seconds)} · 예상 증명 시간보다 여유가 적습니다`
      : `체인 기준 남은 시간 ${clock(seconds)}`
  };
}
