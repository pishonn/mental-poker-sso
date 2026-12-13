import { STATUS, STATUS_TEXT } from "../chain/matchView";
import { formatRoute } from "../app/route";
import { listWalletGames, type HistoryTable } from "../app/publicHistory";
import type { Session } from "../app/services";
import { shortAddress } from "../app/helpers";
import { button, fill, h, replaceScreen, spinner } from "../ui/h";

const PAGE_SIZE = 12;

export function mountHistory(root: HTMLElement, session: Session, tables: HistoryTable[]): () => void {
  let selected = 0;
  let page = 0;
  let request: AbortController | undefined;
  const content = h("div", { class: "history-content" });
  const pageBody = h("section", { class: "flow-shell history-page" },
    h("a", { class: "back", href: "#/" }, "‹ 로비"),
    h("header", { class: "flow-heading" }, h("h1", null, "내 게임 기록"),
      h("p", null, "참가했던 게임의 결과와 공개 검증을 다시 볼 수 있습니다.")),
    content);
  fill(root, pageBody);

  const load = async () => {
    request?.abort();
    const wallet = session.wallet;
    const render = (body: HTMLElement) => {
      const tableSelect = tables.length > 1 ? h("label", { class: "history-filter" }, "테이블",
        Object.assign(h("select", { id: "history-table" }, tables.map((table, i) =>
          h("option", { value: String(i) }, `${table.label} · ${shortAddress(table.reader.table)}`))),
          { value: String(selected), onchange: (event: Event) => {
            selected = Number((event.target as HTMLSelectElement).value);
            page = 0;
            void load();
          }})) : null;
      replaceScreen(content, h("div", { class: "flow-panel" }, tableSelect, body));
    };
    if (!wallet) {
      render(h("p", { class: "muted", role: "status" }, "로비에서 지갑을 연결하면 그 주소의 게임 기록을 볼 수 있습니다."));
      return;
    }
    const job = new AbortController();
    request = job;
    const { reader } = tables[selected];
    const gate = { signal: job.signal };
    render(h("p", { class: "inline-status muted", role: "status" }, spinner(), "게임 기록을 읽고 있습니다"));
    try {
      const games = await listWalletGames(reader, wallet.address, gate);
      const example = import.meta.env.VITE_LOCAL_POKER === "1"
        ? await fetch("/sample.json", { cache: "no-store", signal: job.signal }).then(r => r.json()).catch(() => null)
        : null;
      const rows = await Promise.all(games.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(async (game) => ({
        ...game,
        status: await reader.getMatch(game.matchId, undefined, gate).then((view) => view.status, () => undefined)
      })));
      if (job.signal.aborted || session.wallet !== wallet) return;
      const pagination = games.length > PAGE_SIZE ? h("nav", { class: "history-pagination", "aria-label": "기록 페이지" },
        button("이전", { action: "history-prev", disabled: page === 0, onClick: () => { page--; void load(); } }),
        h("span", null, `${page + 1} / ${Math.ceil(games.length / PAGE_SIZE)}`),
        button("다음", { action: "history-next", disabled: (page + 1) * PAGE_SIZE >= games.length, onClick: () => { page++; void load(); } })) : null;
      render(h("div", null,
        rows.length ? h("ul", { class: "history-list" }, rows.map((game) => h("li", null,
          h("span", null, h("strong", null, `${example?.match === game.matchId ? "예시 경기" : "게임"} ${shortAddress(game.matchId)}`),
            h("small", null, game.status === undefined ? "상태 확인 필요" : STATUS_TEXT[game.status])),
          game.status === STATUS.Settled && reader.deployment.chainId === 31337 ? h("a", { class: "btn btn-secondary",
            href: "http://127.0.0.1:9191/save?match=" + game.matchId + "&table=" + reader.table + "&wallet=" + wallet.address }, "내 경기 저장") : null,
          game.status === STATUS.None ? null : h("a", { class: "btn btn-quiet",
            href: formatRoute({ kind: "verify", chainId: reader.deployment.chainId, table: reader.table, matchId: game.matchId }) },
            game.status !== undefined && game.status >= STATUS.Settled ? "결과 및 검증" : "공개 기록")
        ))) : h("p", { class: "muted", role: "status" }, "이 테이블의 게임 기록이 없습니다."),
        pagination));
    } catch {
      if (!job.signal.aborted) render(h("div", null,
        h("p", { class: "msg", "data-tone": "warn", role: "status" }, "체인에서 게임 기록을 읽지 못했습니다."),
        button("다시 읽기", { action: "history-retry", onClick: () => void load() })));
    }
  };
  const unsubscribe = session.subscribe(() => { page = 0; void load(); });
  void load();
  return () => {
    request?.abort();
    unsubscribe();
  };
}
