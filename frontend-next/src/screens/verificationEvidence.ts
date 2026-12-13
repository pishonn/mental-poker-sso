import { formatEther, type Hex } from "viem";
import type { TableEvent } from "../chain/events";
import { NONE } from "../chain/matchView";
import { button, h } from "../ui/h";

type Proof = Extract<TableEvent, { name: "ProofAccepted" }>;

export interface EvidenceRecord {
  event: TableEvent;
  label: string;
  detail?: readonly (readonly [string, string])[];
}

const CIRCUITS: Record<number, string> = { 1: "키 소유", 2: "셔플", 3: "복호화 조각" };

export function evidenceDetails(id: string, summary: HTMLElement, note: HTMLElement, children: (HTMLElement | null)[]): HTMLElement {
  return h("details", { class: "disclosure audit-evidence audit-row-accordion", "data-disclosure": `evidence-${id}` },
    summary, note, h("div", { class: "evidence-body" }, children));
}

export function evidenceTransactions(id: string, records: readonly EvidenceRecord[], proofs: readonly Proof[]): HTMLElement | null {
  const byTransaction = new Map<Hex, EvidenceRecord[]>();
  for (const record of records) {
    const entries = byTransaction.get(record.event.tx) ?? [];
    entries.push(record);
    byTransaction.set(record.event.tx, entries);
  }
  if (!byTransaction.size) return null;
  return h("section", { class: "evidence-source" },
    h("h4", null, "블록체인 원본 거래"),
    h("ul", null, [...byTransaction].map(([hash, entries], i) => {
      const verified = proofs.filter((proof) => proof.tx === hash);
      const { block } = entries[0].event;
      const hashField = h("input", {
        id: `evidence-hash-${id}-${hash}`, readonly: true, class: "mono evidence-hash", value: hash,
        "aria-label": `${i + 1}번째 원본 거래 해시`, onfocus: (event: Event) => (event.target as HTMLInputElement).select()
      });
      const copy = button("복사", { variant: "quiet", onClick: async () => {
        try {
          await navigator.clipboard.writeText(hash);
          copy.textContent = "복사됨";
        } catch {
          hashField.focus();
          hashField.select();
        }
      }});
      copy.setAttribute("aria-label", `${i + 1}번째 원본 거래 해시 복사`);
      return h("li", null,
        h("details", { class: "disclosure evidence-tx", "data-disclosure": `evidence-${id}-${hash}` },
          h("summary", null,
            h("span", null, h("strong", null, entries.map((record) => record.label).join(" · ")),
              h("span", { class: "evidence-block" }, `블록 ${block.toLocaleString("ko-KR")}`,
                verified.length ? ` · 증명 ${verified.length}개 재검증` : ""))),
          h("dl", { class: "evidence-facts" },
            h("dt", null, "거래 해시"),
            h("dd", { class: "evidence-copy" }, hashField, copy),
            entries.flatMap(({ event, detail }) => [
              h("dt", null, "로그 번호"), h("dd", null, String(event.logIndex)),
              ...(detail ?? []).flatMap(([key, value]) => [h("dt", null, key), h("dd", { class: "mono" }, value)])
            ])),
          verified.length ? h("p", null, verified.map((proof) => CIRCUITS[proof.circuitId]).filter(Boolean)
            .reduce<{ name: string; count: number }[]>((counts, name) => {
              const existing = counts.find((entry) => entry.name === name);
              if (existing) existing.count++;
              else counts.push({ name, count: 1 });
              return counts;
            }, []).map(({ name, count }) => `${name} ${count}개`).join(" · "),
            " · 공개 입력 일치",
            h("span", { class: "evidence-proof-logs" }, `증명 로그 ${verified.map((proof) => proof.logIndex).join(", ")}`)) : null));
    })));
}

export function evidenceComparison(leftLabel: string, left: string, rightLabel: string, right: string): HTMLElement {
  return h("dl", { class: "evidence-comparison" },
    h("div", null, h("dt", null, leftLabel), h("dd", { class: "mono" }, left)),
    h("div", null, h("dt", null, rightLabel), h("dd", { class: "mono" }, right)));
}

export function payoutComparison(rows: readonly { seat: number; payout: bigint }[], expected: readonly bigint[]): HTMLElement {
  return h("table", { class: "evidence-payout" },
    h("caption", null, "이번 핸드의 정산 내역"),
    h("thead", null, h("tr", null, h("th", { scope: "col" }, "플레이어"),
      h("th", { scope: "col" }, "브라우저 계산"), h("th", { scope: "col" }, "체인 기록"))),
    h("tbody", null, rows.map(({ seat, payout }) => h("tr", null,
      h("th", { scope: "row" }, `플레이어 ${seat + 1}`),
      h("td", null, `${formatEther(expected[seat])} ETH`),
      h("td", { "data-match": expected[seat] === payout ? "yes" : "no" },
        `${formatEther(payout)} ETH`, expected[seat] === payout ? null : h("span", null, "불일치"))))));
}

export const roundName = (street: number): string =>
  ({ 0: "프리플롭", 1: "플롭", 2: "턴", 3: "리버" })[street as 0 | 1 | 2 | 3] ?? (street === NONE ? "쇼다운" : "베팅");
