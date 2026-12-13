// Page frame and hash router. The session (OIDC token, wallet) lives in memory
// for the page; screens are re-mounted on `hashchange`. FS-12: on a shared
// origin only the secret-free verification view is mounted.
import type { Address, Hex } from "viem";
import { connectInjected, devSession, listDevAccounts } from "../chain/wallet";
import { SUPPORTED_CHAINS } from "../chain/guard";
import { STATUS } from "../chain/matchView";
import { BROWSER_RPC_MODE, MANAGED_CHECKPOINT_MODE, SOLO_SETUP } from "../config/deployment";
import { ProverError, type ProverErrorKind } from "../prover/errors";
import type { RequestOptions } from "../prover/client";
import type { ManifestSummary, SelfTestResult } from "../prover/messages";
import { ERROR_TEXT, STAGE_LABEL, initialFlow, reduceFlow, type FlowState } from "../ui/proofFlow";
import { STAGES } from "../prover/messages";
import { FRAMED_TEXT, SHARED_ORIGIN_TEXT } from "./originIsolation";
import { parseRoute, formatRoute, type Route } from "./route";
import { Session, type AppServices } from "./services";
import { LobbyController } from "./lobbyController";
import { TableController } from "./tableController";
import { errorText, same, shortAddress } from "./helpers";
import { mountHome } from "../screens/home";
import { mountTableScreen } from "../screens/table";
import { mountVerifyScreen } from "../screens/verify";
import { mountHistory } from "../screens/history";
import { findVerificationTable, historyTables, type HistoryTable } from "./publicHistory";
import { button, fill, h, spinner } from "../ui/h";
import { MATCH_KEY_MESSAGES } from "../secrets/matchKey";
import { openIndexedDbBackend } from "../secrets/indexedDb";

export interface ShellClient {
  manifest(options?: RequestOptions): Promise<ManifestSummary>;
  selfTest(options?: RequestOptions): Promise<SelfTestResult>;
  cancel(): void;
}

/** Verdicts about the pinned build itself (same set as the audited shell). */
export const FATAL_KINDS: ReadonlySet<ProverErrorKind> = new Set<ProverErrorKind>(["configuration", "manifest", "artifact-integrity", "unsound-setup"]);
export const MANIFEST_CANCEL_RETRIES = 3;

type ManifestCheck = { state: "checking" } | { state: "ready"; summary: ManifestSummary } | { state: "unavailable"; text: string } | { state: "disabled"; text: string };

export interface AppOptions {
  services?: AppServices;
  client: ShellClient;
  configError?: boolean;
  proofLobby?: string;
  win?: Pick<Window, "addEventListener" | "removeEventListener"> & Partial<Pick<Window, "scrollY" | "scrollTo">> &
    { location: { hash: string } };
}

export function mountApp(app: HTMLElement, options: AppOptions): void {
  const { services, client } = options;
  const win = options.win ?? window;
  const session = new Session();
  const left = new Set<string>();
  const archive = services ? historyTables(services) : [];
  let manifest: ManifestCheck = { state: "checking" };
  let drawerOpen = false;
  let flow: FlowState = initialFlow;
  let devLobby: LobbyController | undefined;

  const headerRight = h("div", { class: "masthead-right" });
  const drawer = h("aside", { class: "drawer", id: "dev-drawer", "aria-label": "환경 정보", hidden: true });
  const toggle = button("환경 정보", {
    variant: "quiet",
    action: "dev-drawer",
    onClick: () => {
      drawerOpen = !drawerOpen;
      drawer.hidden = !drawerOpen;
      toggle.setAttribute("aria-expanded", String(drawerOpen));
      renderDrawer();
    }
  });
  toggle.setAttribute("aria-controls", "dev-drawer");
  toggle.setAttribute("aria-expanded", "false");
  const masthead = h(
    "header",
    { class: "masthead" },
    h("a", { class: "brand", href: options.proofLobby ?? "#/", title: "게임 로비로 이동" }, h("span", { class: "brand-mark", "aria-hidden": "true" }, "♠"), "Mental Poker"),
    headerRight,
    toggle
  );
  const banner = h("div", { class: "app-banner", role: "alert", hidden: true });
  const view = h("main", { class: "view", id: "view" });
  app.replaceChildren(masthead, banner, view, drawer);

  const renderHeader = () => {
    const chips: HTMLElement[] = [];
    if (services) {
      const local = services.deployment.chainId === 31337;
      const solo = services.deployment.setup === SOLO_SETUP;
      chips.push(h("span", { class: "chip",
        title: local ? "개발용 회로와 로컬 테스트 계정을 사용합니다."
          : solo ? "한 사람이 준비한 증명 키를 신뢰하는 테스트넷 데모입니다." : undefined
      }, local ? "로컬 테스트" : SUPPORTED_CHAINS[services.deployment.chainId]));
    }
    if (manifest.state === "disabled") chips.push(h("span", { class: "chip error" }, "증명 비활성"));
    const w = session.wallet;
    if (w) chips.push(h("span", { class: "chip wallet", title: w.address }, h("span", { class: "dot ok", "aria-hidden": "true" }), shortAddress(w.address)));
    else if (session.walletPending) chips.push(h("span", { class: "chip" }, "지갑 확인 중"));
    fill(headerRight, chips);
    if (manifest.state === "disabled" || manifest.state === "unavailable") {
      banner.hidden = false;
      fill(
        banner,
        h("p", null, manifest.text),
        manifest.state === "unavailable" ? button("다시 확인", { variant: "secondary", onClick: () => void checkManifest() }) : null
      );
    } else banner.hidden = true;
  };

  // ---- circuit manifest (gates nothing by itself: every proof and deposit re-checks) ----
  const checkManifest = async (): Promise<void> => {
    manifest = { state: "checking" };
    renderHeader();
    for (let attempt = 0; ; attempt++) {
      try {
        manifest = { state: "ready", summary: await client.manifest() };
        break;
      } catch (error) {
        const kind = error instanceof ProverError ? error.kind : "internal";
        if (kind === "cancelled" && attempt < MANIFEST_CANCEL_RETRIES) continue;
        manifest = FATAL_KINDS.has(kind)
          ? { state: "disabled", text: ERROR_TEXT[kind] }
          : { state: "unavailable", text: `${ERROR_TEXT[kind === "cancelled" ? "internal" : kind]} 회로 확인을 다시 시도해 주세요.` };
        break;
      }
    }
    renderHeader();
    renderDrawer();
  };

  const runSelfTest = async () => {
    if (manifest.state !== "ready" || flow.status === "running") return;
    flow = reduceFlow(flow, { type: "start" });
    renderDrawer();
    try {
      const r = await client.selfTest({ onStage: (stage) => ((flow = reduceFlow(flow, { type: "stage", stage })), renderDrawer()) });
      const total = Object.values(r.timings).reduce((a, b) => a + (b ?? 0), 0);
      flow = reduceFlow(flow, { type: "done", summary: `로컬 검증 통과 · ${(total / 1000).toFixed(1)}초` });
    } catch (error) {
      const kind = error instanceof ProverError ? error.kind : "internal";
      if (FATAL_KINDS.has(kind)) manifest = { state: "disabled", text: ERROR_TEXT[kind] };
      flow = reduceFlow(flow, { type: "error", kind });
    }
    renderHeader();
    renderDrawer();
  };

  function renderDrawer() {
    if (!drawerOpen) return;
    const rows: [string, string][] = [];
    if (services) {
      const d = services.deployment;
      rows.push(["체인", `${SUPPORTED_CHAINS[d.chainId]} (${d.chainId})`], ["테이블 계약", d.table], ["배포 블록", d.deploymentBlock.toString()], ["RPC", d.rpcUrl], ["입장권 발급자", d.admissionUrl]);
      if (d.showdownRpcUrl) rows.push(["쇼다운 노드", d.showdownRpcUrl]);
      if (d.release?.checkpointMode === BROWSER_RPC_MODE) rows.push(["쇼다운 확인", "브라우저가 설정된 공개 RPC의 체인 응답을 신뢰합니다."]);
      if (d.release?.checkpointMode === MANAGED_CHECKPOINT_MODE) rows.push(["쇼다운 확인", "운영자가 선택한 관리형 RPC와 서명자를 신뢰합니다."]);
    }
    if (manifest.state === "ready") rows.push(["Trusted setup", manifest.summary.setup], ["매니페스트 SHA-256", manifest.summary.manifestSha256]);
    const lobby = devLobby?.state;
    if (lobby?.epoch) {
      rows.push(["현재 회차(epoch)", lobby.epoch.epoch.toString()], ["현재 블록", lobby.epoch.head.toString()], ["참가 마감 블록", lobby.epoch.closeHeight.toString()], ["시드 블록", lobby.epoch.seedBlock.toString()]);
    }
    fill(
      drawer,
      h("h2", null, "환경 정보"),
      h("dl", { class: "kv" }, rows.flatMap(([k, v]) => [h("dt", null, k), h("dd", { class: "mono" }, v)])),
      h("h3", null, "증명 자체 점검"),
      h("p", { class: "muted small" }, "임시 키로 키 소유 증명을 만들고 이 브라우저에서 검증합니다. 게임에는 제출되지 않습니다."),
      button(flow.status === "running" ? "점검 중" : "자체 점검 실행", { action: "self-test", disabled: manifest.state !== "ready" || flow.status === "running", onClick: () => void runSelfTest() }),
      flow.status !== "idle"
        ? h(
            "ol",
            { class: "mini-steps vertical" },
            STAGES.map((st) => h("li", { class: flow.stages[st] === "done" ? "done" : flow.stages[st] === "active" ? "now" : flow.stages[st] === "failed" ? "fail" : "" }, flow.stages[st] === "active" ? spinner() : null, STAGE_LABEL[st]))
          )
        : null,
      flow.status === "done" ? h("p", { class: "msg small", "data-tone": "ok" }, flow.summary ?? "") : null,
      flow.status === "failed" && flow.errorKind ? h("p", { class: "msg small", "data-tone": "error" }, ERROR_TEXT[flow.errorKind]) : null,
      services?.deployment.devAccounts && devLobby
        ? h(
            "div",
            { class: "dev-box" },
            h("h3", null, "로컬 체인"),
            h("p", { class: "muted small" }, "Anvil을 --block-time 없이 실행하면 블록이 거래가 있을 때만 생깁니다. 추첨용 블록이 오지 않으면 여기서 빈 블록을 만들 수 있습니다."),
            button("빈 블록 8개 만들기", { action: "dev-mine", onClick: () => void devLobby?.devMine(8) })
          )
        : null
    );
  }

  // ---- routes ---------------------------------------------------------------------
  let stopCurrent: () => void = () => {};
  let currentRoute: Route | undefined;
  let visibleTable: TableController | undefined;
  let backgroundOwner: string | undefined;
  const backgroundTables = new Map<Hex, { controller: TableController; unsubscribe: () => void }>();
  let backgroundDb: ReturnType<typeof openIndexedDbBackend> | undefined;
  let exitWarningInstalled = false;

  function hasGameInProgress(): boolean {
    const wallet = session.wallet?.address;
    if (!wallet) return false;
    const lobby = devLobby?.state;
    if (lobby && same(lobby.wallet.address, wallet) && (lobby.activeMatch || lobby.foldedMatch)) return true;
    const playing = ({ state }: TableController) => {
      const snap = state.snapshot;
      return same(state.me, wallet) && snap?.duty.seat !== undefined &&
        (snap.view.status === STATUS.Funding || snap.view.status === STATUS.Active);
    };
    return (visibleTable !== undefined && playing(visibleTable)) ||
      [...backgroundTables.values()].some(({ controller }) => playing(controller));
  }

  function confirmExit(event: BeforeUnloadEvent): void {
    if (!hasGameInProgress()) return;
    event.preventDefault();
    event.returnValue = " ";
  }

  function syncExitWarning(): void {
    const needed = hasGameInProgress();
    if (needed === exitWarningInstalled) return;
    exitWarningInstalled = needed;
    if (needed) win.addEventListener("beforeunload", confirmExit);
    else win.removeEventListener("beforeunload", confirmExit);
  }

  function backgroundStorageKey(owner: string): string {
    return `${services?.deployment.chainId}:${services?.deployment.table.toLowerCase()}:${owner}`;
  }

  function backgroundStorage() {
    return backgroundDb ??= openIndexedDbBackend("mental-poker-folded-tables").catch((error) => {
      backgroundDb = undefined;
      throw error;
    });
  }

  function storeBackgroundMatch(key: string, id: Hex, pending: boolean): void {
    void backgroundStorage().then((db) => db.update([key], ([value]) => {
      const matches = new Set(Array.isArray(value) ? value : []);
      if (pending) matches.add(id);
      else matches.delete(id);
      return { result: undefined, writes: [[key, matches.size ? [...matches] : undefined]] };
    })).catch(() => { /* The active controller can continue without persistence. */ });
  }

  function keepFoldedTable(matchId: Hex): void {
    if (!services || !backgroundOwner || services.isolation?.isolated === false) return;
    const id = matchId.toLowerCase() as Hex;
    if (backgroundTables.has(id)) return;
    const controller = visibleTable?.state.matchId.toLowerCase() === id
      ? visibleTable : new TableController(services, session, id, false);
    const storageKey = backgroundStorageKey(backgroundOwner);
    const unsubscribe = controller.subscribe(() => {
      syncExitWarning();
      if (controller.state.keyNote !== MATCH_KEY_MESSAGES.erased) return;
      unsubscribe();
      backgroundTables.delete(id);
      storeBackgroundMatch(storageKey, id, false);
      if (visibleTable !== controller) controller.stop();
      syncExitWarning();
    });
    backgroundTables.set(id, { controller, unsubscribe });
    storeBackgroundMatch(storageKey, id, true);
    syncExitWarning();
  }

  function restoreFoldedTables(): void {
    const owner = session.wallet?.address.toLowerCase();
    if (owner === backgroundOwner) return;
    for (const { controller, unsubscribe } of backgroundTables.values()) {
      unsubscribe();
      if (controller !== visibleTable) controller.stop();
    }
    backgroundTables.clear();
    backgroundOwner = owner;
    syncExitWarning();
    if (!owner || !services || services.isolation?.isolated === false) return;
    void backgroundStorage().then((db) => db.get(backgroundStorageKey(owner))).then((ids) => {
      if (backgroundOwner !== owner || !Array.isArray(ids)) return;
      for (const id of ids) {
        if (typeof id === "string" && /^0x[\da-f]{64}$/i.test(id)) keepFoldedTable(id as Hex);
      }
    }).catch(() => { /* A lobby refresh can rediscover the current folded match. */ });
  }

  const walletPrompt = (): HTMLElement | null => {
    if (!services) return null;
    const box = h("div", { class: "wallet-prompt" });
    const status = h("p", { class: "muted" }, "이 게임에 참가한 지갑을 연결하면 내 좌석으로 진행합니다.");
    const connect = button("브라우저 지갑 연결", {
      variant: "primary",
      disabled: !services.injected,
      onClick: async () => {
        connect.disabled = true;
        try {
          session.setWallet(await connectInjected(services.injected, services.deployment.chainId));
        } catch (error) {
          status.textContent = errorText(error);
          connect.disabled = !services.injected;
        }
      }
    });
    box.append(status, connect);
    if (services.deployment.devAccounts) {
      const sel = h("select", { "aria-label": "테스트 계정" });
      const use = button("테스트 계정 사용", { onClick: () => session.setWallet(devSession(services.rpc, sel.value as Address)) });
      void listDevAccounts(services.rpc, true).then((accounts) => sel.replaceChildren(...accounts.slice(0, 10).map((a, i) => h("option", { value: a }, `테스트 계정 ${i + 1} · ${shortAddress(a)}`))), () => undefined);
      box.append(h("div", { class: "row dev-row" }, sel, use));
    }
    return box;
  };

  const mount = (route: Route) => {
    stopCurrent();
    devLobby = undefined;
    syncExitWarning();
    view.replaceChildren();
    if (currentRoute?.kind === "match" && route.kind === "home") left.add(currentRoute.matchId.toLowerCase());
    currentRoute = route;
    if (!services) {
      fill(
        view,
        h(
          "section",
          { class: "empty-state" },
          h("h1", null, options.configError ? "배포 설정이 올바르지 않습니다" : "연결할 테이블이 없습니다"),
          h("p", { class: "muted" }, "이 빌드에는 게임 테이블 설정이 없어 회로 점검만 할 수 있습니다. 상단의 개발자 정보에서 자체 점검을 실행할 수 있습니다.")
        )
      );
      stopCurrent = () => {};
      return;
    }
    const shared = services.isolation !== undefined && !services.isolation.isolated;
    // Old links to /proof/#/ should leave the verifier, never mount a lobby here.
    if (options.proofLobby && route.kind === "home") {
      window.location.replace(options.proofLobby);
      return;
    }
    if (shared && route.kind !== "verify") {
      fill(view, h("section", { class: "empty-state", id: "shared-origin", role: "alert" }, h("p", null, services.isolation?.reason === "framed" ? FRAMED_TEXT : SHARED_ORIGIN_TEXT)));
      stopCurrent = () => {};
      return;
    }
    const root = h("div", { class: "screen" });
    view.append(root);
    if (route.kind === "home" || route.kind === "not-found") {
      const lobby = new LobbyController(services, session, {
        suppressed: left,
        onMatch: (matchId: Hex) => {
          location.hash = formatRoute({ kind: "match", chainId: services.deployment.chainId, matchId });
        }
      });
      devLobby = lobby;
      const unmount = mountHome(root, lobby);
      const unsub = lobby.subscribe(() => {
        renderDrawer();
        if (lobby.state.foldedMatch) keepFoldedTable(lobby.state.foldedMatch);
        syncExitWarning();
      });
      stopCurrent = () => {
        unsub();
        unmount();
        lobby.stop();
      };
      return;
    }
    if (route.kind === "history") {
      stopCurrent = mountHistory(root, session, archive);
      return;
    }
    if (route.chainId !== services.deployment.chainId) {
      fill(root, h("section", { class: "empty-state" }, h("p", null, `이 화면은 체인 ${services.deployment.chainId}의 게임만 다룹니다.`)));
      stopCurrent = () => {};
      return;
    }
    if (route.kind === "match") {
      const id = route.matchId.toLowerCase() as Hex;
      const ctl = backgroundTables.get(id)?.controller ?? new TableController(services, session, route.matchId, false);
      visibleTable = ctl;
      const unsub = ctl.subscribe(syncExitWarning);
      const unmount = mountTableScreen(root, ctl, services.deployment.chainId, { walletPrompt, table: services.deployment.table });
      syncExitWarning();
      stopCurrent = () => {
        unsub();
        unmount();
        visibleTable = undefined;
        if (backgroundTables.get(id)?.controller !== ctl) ctl.stop();
      };
      return;
    }

    const life = new AbortController();
    let stopVerify = () => {};
    stopCurrent = () => { life.abort(); stopVerify(); };
    const unavailable = (message: string, retry?: () => void) => {
      fill(root, h("section", { class: "empty-state" },
        h("h1", null, "공개 검증"), h("p", { role: "status" }, message),
        retry ? button("다시 찾기", { onClick: retry }) : null));
    };
    const open = ({ reader }: HistoryTable) => {
      if (life.signal.aborted) return;
      const scoped = { ...services, reader, deployment: reader.deployment };
      const ctl = new TableController(scoped, session, route.matchId, true);
      const unmount = mountVerifyScreen(root, ctl, scoped, route.chainId, reader === services.reader);
      stopVerify = () => { unmount(); ctl.stop(); };
    };
    if (route.table) {
      const target = archive.find(({ reader }) => reader.table.toLowerCase() === route.table);
      if (target) open(target);
      else unavailable("이 배포에 등록된 테이블 주소가 아닙니다.");
      return;
    }
    // Older links contain only a chain and match ID. Find the original table
    // when it has since been replaced, without reading any wallet state.
    const find = () => {
      unavailable("게임이 기록된 테이블을 찾고 있습니다.");
      void findVerificationTable(archive, route.matchId, { signal: life.signal }).then(
        (target) => {
          if (life.signal.aborted) return;
          if (target) open(target);
          else unavailable("이 체인의 등록된 테이블에서 게임을 찾을 수 없습니다.");
        },
        () => { if (!life.signal.aborted) unavailable("체인에서 게임 기록을 읽지 못했습니다.", find); }
      );
    };
    if (archive.length === 1) open(archive[0]);
    else find();
  };

  session.subscribe(renderHeader);
  session.subscribe(restoreFoldedTables);
  session.subscribe(syncExitWarning);
  renderHeader();
  void checkManifest();
  mount(parseRoute(win.location.hash));
  win.addEventListener("hashchange", () => {
    mount(parseRoute(win.location.hash));
    if (win.scrollY) win.scrollTo?.(0, 0);
  });
}

/** Shown in the login popup after it relayed the OIDC callback to the opener. */
export function mountCallbackNotice(app: HTMLElement, close: () => void): void {
  app.replaceChildren(
    h(
      "section",
      { class: "empty-state" },
      h("h1", null, "로그인을 마쳤습니다"),
      h("p", { class: "muted" }, "원래 창으로 돌아가세요. 이 창은 닫아도 됩니다."),
      button("창 닫기", { variant: "secondary", action: "close-login", onClick: close })
    )
  );
}
