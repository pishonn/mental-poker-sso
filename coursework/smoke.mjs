import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const { chromium, expect: baseExpect } = createRequire(
  new URL("../frontend-next/package.json", import.meta.url),
)("@playwright/test");
const expect = baseExpect.configure({ timeout: 30000 });
const secrets = JSON.parse(readFileSync(".runtime/course-local.json"));
const complete = process.argv.includes("--game");
const game = complete ? JSON.parse(readFileSync(".runtime/game.json")) : null;
const browser = await chromium.launch(),
  results = [];
const record = (s) => {
  results.push(s);
  console.log("PASS", s);
};
const shot = (page, name) =>
  page.screenshot({
    path: "evidence/" + name + ".png",
    animations: "disabled",
  });
const A = "http://127.0.0.1:9191",
  B = "http://localhost:9192";
async function login(page, user) {
  await page.fill("#username", user);
  await page.fill("#password", secrets[user]);
  await page.click("#kc-login");
}
const options = { viewport: { width: 1200, height: 800 }, locale: "ko-KR" };
try {
  const ctx = await browser.newContext(options),
    a = await ctx.newPage(),
    b = await ctx.newPage();
  if (game) {
    await a.goto("http://localhost:5173/");
    await a
      .getByLabel("테스트 계정", { exact: true })
      .locator("option")
      .first()
      .waitFor({ state: "attached" });
    await a.getByLabel("테스트 계정", { exact: true }).selectOption({
      label: await a
        .getByLabel("테스트 계정", { exact: true })
        .locator("option")
        .evaluateAll(
          (items, address) =>
            items.find((x) => x.value.toLowerCase() === address.toLowerCase())
              .label,
          game.wallet,
        ),
    });
    await a.locator('[data-action="use-dev-account"]').click();
    await a.getByRole("link", { name: "내 게임 기록" }).click();
    await a.locator('a[href*="match=' + game.match + '"]').first().waitFor();
    await shot(a, "00-history");
    await a.locator('a[href*="match=' + game.match + '"]').first().click();
  } else await a.goto(A);
  await expect(a.locator("#username")).toBeVisible();
  await shot(a, "01-login");
  await login(a, "player1");
  if (game) {
    await a
      .getByRole("button", { name: /지갑 연결 및 서명|내 보관함에 저장/ })
      .first()
      .waitFor();
    if (process.env.COURSE_DOCKER && await a.getByRole("button", { name: "지갑 연결 및 서명" }).count()) {
      await shot(a, "02-wallet");
      await a.getByRole("button", { name: "지갑 연결 및 서명" }).click();
    } else if (await a.getByRole("button", { name: "지갑 연결 및 서명" }).count()) {
      await shot(a, "02-wallet");
      // Simulate only the wallet UI. The isolated Anvil node signs the actual one-use message.
      await a.exposeFunction("signCourseMessage", async (data) => {
        assert.match(
          Buffer.from(data.slice(2), "hex").toString(),
          /^Mental Poker 개인 보관함 지갑 연결\nhttp:\/\/127.0.0.1:9191\n/,
        );
        const r = await fetch("http://127.0.0.1:8545", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "personal_sign",
            params: [data, game.wallet],
          }),
        }).then((r) => r.json());
        assert.ok(r.result);
        return r.result;
      });
      await a.evaluate((address) => {
        window.ethereum = {
          request: async ({ method, params }) => {
            if (method === "eth_requestAccounts") return [address];
            if (method === "personal_sign")
              return window.signCourseMessage(params[0]);
            throw Error();
          },
        };
      }, game.wallet);
      await a.getByRole("button", { name: "지갑 연결 및 서명" }).click();
    }
    await a.getByRole("button", { name: "내 보관함에 저장" }).click();
  }
  await expect(
    a.getByRole("heading", { name: "내 경기 보관함" }),
  ).toBeVisible();
  await expect(a.locator("body")).toHaveCSS("background-color", "rgb(248, 247, 242)");
  await shot(a, "03-a");
  record("A 로그인 및 개인 보관함" + (complete ? " 경기 저장" : ""));
  const hops = [];
  b.on("request", (r) => {
    if (r.isNavigationRequest()) hops.push(new URL(r.url()).pathname);
  });
  await b.goto(B);
  await expect(
    b.getByRole("heading", { name: "경기 검증 센터" }),
  ).toBeVisible();
  assert.ok(
    hops.some((p) => p.endsWith("/auth")) && hops.includes("/callback"),
  );
  await expect(b.getByText("player1", { exact: false })).toBeVisible();
  if (game)
    await expect(b.getByText(game.match, { exact: true })).toBeVisible();
  const cookies = await ctx.cookies();
  const ca = cookies.find((c) => c.name === "mp_a"),
    cb = cookies.find((c) => c.name === "mp_b");
  assert.ok(
    ca?.httpOnly &&
      cb?.httpOnly &&
      ca.value !== cb.value &&
      ca.domain !== cb.domain,
  );
  writeFileSync(
    "evidence/sso-flow.json",
    JSON.stringify(
      {
        service: "B",
        navigation: hops,
        distinctServiceSessions: true,
        httpOnly: true,
      },
      null,
      2,
    ),
  );
  await expect(b.locator("body")).toHaveCSS("background-color", "rgb(32, 33, 36)");
  await shot(b, "04-b");
  record("B 첫 방문에서 입력 없이 Keycloak 왕복 및 B 세션 발급");
  if (game) {
    const publicPage = await ctx.newPage();
    publicPage.on("response", (r) => {
      if (r.status() >= 400)
        console.log("Verifier HTTP", r.status(), new URL(r.url()).pathname);
    });
    await publicPage.goto(
      await b.locator("article").filter({ hasText: game.match })
        .getByRole("link", { name: "공개 증명과 정산 결과 확인" })
        .getAttribute("href"),
    );
    await expect(
      publicPage
        .getByRole("status")
        .filter({ hasText: "공개 증명을 검증했습니다" }),
    ).toBeVisible({ timeout: 150000 });
    await shot(publicPage, "05-proof");
    await publicPage.locator(".audit-step").last().scrollIntoViewIfNeeded();
    await expect(publicPage.locator(".audit-step").last()).toContainText(
      "지급액 일치",
    );
    await shot(publicPage, "06-settlement");
    record("B에서 Groth16 증명 및 지급액 재검증");
    if (process.env.COURSE_DOCKER) {
      await expect(publicPage.locator("html")).toHaveClass(/proof-service/);
      await publicPage.locator("a.brand").click();
      await expect(publicPage).toHaveURL("http://localhost:5173/");
      await expect(publicPage.locator("#lobby-history, #dev-account").first()).toBeVisible();
      await expect(publicPage.locator("html")).not.toHaveClass(/proof-service/);
    }
    const spectator = await browser.newContext(options);
    const free = await spectator.newPage();
    await free.goto(
      "http://localhost:5173/#/verify/31337/" + game.table + "/" + game.match,
    );
    await expect(
      free.getByRole("status").filter({ hasText: "공개 증명을 검증했습니다" }),
    ).toBeVisible({ timeout: 150000 });
    record("독립된 무인증 브라우저에서 기존 공개 검증 성공");
    await spectator.close();
  }
  await a.getByRole("button", { name: "전체 로그아웃" }).click();
  await expect(a.getByRole("heading", { name: "로그아웃 완료" })).toBeVisible();
  await b.reload();
  await expect(b.locator("#username")).toBeVisible();
  await shot(b, "07-logout-b");
  await a.goto(A);
  await expect(a.locator("#username")).toBeVisible();
  await shot(a, "08-logout-a");
  record("전체 로그아웃 후 기존 A와 B 모두 재인증");
  const fresh = await browser.newContext(options),
    other = await fresh.newPage();
  await other.goto(B);
  await expect(other.locator("#username")).toBeVisible();
  await shot(other, "09-fresh");
  record("새 브라우저 세션에서 인증 요구");
  await login(other, "observer");
  await expect(other.getByText("observer · 저장한 경기 0건")).toBeVisible();
  await expect(other.locator("body")).toHaveCSS("background-color", "rgb(32, 33, 36)");
  await shot(other, "10-observer");
  record("두 번째 사용자 보관함 0건");
  assert.equal((await fetch(A + "/api/records")).status, 401);
  record("토큰 없는 기록 API 요청 401");
} finally {
  writeFileSync(
    "evidence/" + (complete ? "game" : "sso") + "-results.json",
    JSON.stringify(results, null, 2),
  );
  await browser.close();
}
