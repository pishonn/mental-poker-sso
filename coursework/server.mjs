import http from "node:http";
import { recordsSubject } from "./records-access.mjs";
import { randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import * as oidc from "openid-client";
import { createRemoteJWKSet, jwtVerify } from "jose";

const { Contract, providers, utils } = createRequire(
  new URL("../backend/package.json", import.meta.url),
)("ethers");
const role = process.argv[2];
if (!["a", "b"].includes(role)) throw Error("Specify a or b");
const dockerDemo = process.env.COURSE_DOCKER === "1";
const isA = role === "a",
  clientId = "poker-" + role,
  port = isA ? 9191 : 9192;
const origin = isA ? "http://127.0.0.1:9191" : "http://localhost:9192";
const issuer = "http://127.0.0.1:9190/realms/poker-study";
const issuerUrl = new URL(issuer);
const local = JSON.parse(readFileSync(".runtime/course-local.json"));
const config = await oidc.discovery(
  issuerUrl,
  clientId,
  local[role],
  undefined,
  { execute: [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks] },
);
const jwks = createRemoteJWKSet(new URL(config.serverMetadata().jwks_uri));
const random = () => randomBytes(32).toString("hex");
const sessions = new Map(),
  logins = new Map(),
  seen = new Map();
const db = isA ? new DatabaseSync(".runtime/records.sqlite") : undefined;
db?.exec(
  "CREATE TABLE IF NOT EXISTS wallets(owner TEXT PRIMARY KEY,wallet TEXT UNIQUE NOT NULL); CREATE TABLE IF NOT EXISTS records(owner TEXT NOT NULL,chain INTEGER NOT NULL,tbl TEXT NOT NULL,game TEXT NOT NULL,PRIMARY KEY(owner,chain,tbl,game))",
);
const gameBase = "http://localhost:5173/";
const rpc = new providers.JsonRpcProvider("http://127.0.0.1:8545");
const abi = JSON.parse(
  readFileSync("../contracts/out/PokerTable.sol/PokerTable.json"),
).abi;
const clean = setInterval(() => {
  for (const map of [sessions, logins, seen])
    for (const [k, v] of map) if (v.until <= Date.now()) map.delete(k);
}, 30000);
clean.unref();
function deny(status = 403) {
  throw Object.assign(Error(), { status });
}
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
// Service B uses the same charcoal palette as its public proof viewer.
const centerTheme = `
:root { color-scheme: dark }
body { background: #202124; color: #f4f5f7 }
header { background: #1b1c1f; border-color: #474a51 }
header a { color: inherit }
article { background: #2b2d31; border-color: #474a51 }
small, main > p { color: #c0c4cd }
a { color: #a9cffa; text-underline-offset: .2em }
a:hover { color: #c4defc }
button { background: #373b42; color: #f4f5f7; box-shadow: inset 0 0 0 1px #676d77 }
button:hover { background: #474a51 }
:focus-visible { outline: 2px solid #a9cffa; outline-offset: 4px }
@media (max-width: 560px) {
  header { padding: 16px 20px; font-size: 15px }
  main { margin: 36px auto; padding: 0 20px }
  h1 { font-size: 32px }
  article { padding: 18px }
  article strong { word-break: keep-all }
}
`;
const page = (
  heading,
  body,
) => `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${heading}</title><style>
*{box-sizing:border-box}body{margin:0;background:#f8f7f2;color:#233146;font:17px/1.65 system-ui,sans-serif}header{padding:19px 8vw;border-bottom:1px solid #ccd1d6;font-weight:700}main{max-width:800px;margin:70px auto;padding:0 24px}h1{font-size:42px;letter-spacing:-.06em}article{background:white;border:1px solid #d1d6dc;border-radius:12px;padding:22px;margin:16px 0}a{color:#234966}button,.link{display:inline-block;border:0;border-radius:7px;padding:12px 18px;background:#233146;color:white;text-decoration:none;font:inherit;cursor:pointer}small{color:#536478}code{overflow-wrap:anywhere}nav{display:flex;flex-wrap:wrap;gap:12px;align-items:center}form{margin:12px 0}
${isA ? "" : centerTheme}
</style><header><a href="http://localhost:5173/" style="text-decoration:none">♠ Mental Poker</a> · ${isA ? "플레이어 보관함" : "경기 검증 센터"}</header><main><h1>${heading}</h1>${body}</main></html>`;
const owner = (sub) => JSON.stringify([issuer, sub]);
const list = (sub) =>
  db
    .prepare(
      "SELECT chain,tbl,game FROM records WHERE owner=? ORDER BY rowid DESC",
    )
    .all(owner(sub));
const quit =
  '<form method="post" action="/logout"><button>전체 로그아웃</button></form>';
async function body(req) {
  let s = "";
  for await (const b of req) {
    s += b;
    if (s.length > 32000) deny(413);
  }
  return new URLSearchParams(s);
}
http
  .createServer(async (req, res) => {
    const url = new URL(req.url, origin),
      path = url.pathname;
    const cookies = Object.fromEntries(
      (req.headers.cookie ?? "")
        .split("; ")
        .filter((x) => x.includes("="))
        .map((x) => x.split("=")),
    );
    const key = "mp_" + role;
    const sid = cookies[key];
    const sess = sessions.get(sid);
    const active = sess && sess.until > Date.now();
    const cookie = (name, value, age) =>
      name + "=" + value + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + age;
    const redirect = (to) => {
      res.writeHead(303, { Location: String(to) });
      res.end();
    };
    const html = (heading, content) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(page(heading, content));
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "DENY");
    try {
      if (req.headers.host !== new URL(origin).host) deny(400);
      if (path === "/backlogout" && req.method === "POST") {
        const token = (await body(req)).get("logout_token");
        const { payload: p } = await jwtVerify(token, jwks, {
          issuer,
          audience: clientId,
          algorithms: ["RS256"],
          maxTokenAge: "3m",
          requiredClaims: ["iat", "jti", "sid", "events"],
        });
        if (
          p.nonce !== undefined ||
          !Object.hasOwn(
            p.events,
            "http://schemas.openid.net/event/backchannel-logout",
          ) ||
          typeof p.sid !== "string"
        )
          deny();
        if (!seen.has(p.jti)) {
          seen.set(p.jti, { until: Date.now() + 180000 });
          for (const [id, s] of sessions)
            if (s.kcSid === p.sid && (!p.sub || p.sub === s.sub))
              sessions.delete(id);
        }
        res.end();
        return;
      }
      if (!isA && req.method === "GET" && path.startsWith("/proof/")) {
        const file = path.slice("/proof/".length);
        if (
          file &&
          !/^(?:assets\/[a-zA-Z0-9_-]+\.(?:js|css|woff2)|circuits\/(?:manifest|(?:shuffle|decryptShare|keyOwnership)\.vkey)\.json)$/.test(
            file,
          )
        )
          deny(404);
        const asset = await fetch(gameBase + file, { redirect: "error" });
        if (!asset.ok) deny(404);
        res.setHeader(
          "Content-Type",
          asset.headers.get("content-type") ?? "application/octet-stream",
        );
        res.end(Buffer.from(await asset.arrayBuffer()));
        return;
      }
      if (path === "/api/records" && isA) {
        if (req.method !== "GET") deny(405);
        const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
        if (!token) deny(401);
        const sub = await recordsSubject(token, jwks, issuer).catch((error) =>
          deny(error.status ?? 401),
        );
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(list(sub)));
        return;
      }
      if (path === "/signed-out")
        return html(
          "로그아웃 완료",
          '<p>보관함을 다시 열려면 로그인하세요.</p><a href="/">보관함 열기</a>',
        );
      if (path === "/callback") {
        const pending = logins.get(cookies[key + "_login"]);
        logins.delete(cookies[key + "_login"]);
        if (!pending || pending.until < Date.now()) deny(400);
        const t = await oidc.authorizationCodeGrant(config, url, {
          expectedState: pending.state,
          expectedNonce: pending.nonce,
          pkceCodeVerifier: pending.verifier,
        });
        const p = t.claims();
        if (!p?.sid || !p.sub || p.iss !== issuer) deny();
        const id = random();
        sessions.set(id, {
          sub: p.sub,
          kcSid: p.sid,
          idToken: t.id_token,
          access: t.access_token,
          name: p.preferred_username ?? "참가자",
          until: Date.now() + Math.min(300, t.expires_in) * 1000,
        });
        res.setHeader("Set-Cookie", [
          cookie(key, id, 300),
          cookie(key + "_login", "", 0),
        ]);
        return redirect(pending.next);
      }
      if (!["/", "/save", "/link", "/logout"].includes(path)) deny(404);
      if (req.method === "POST" && (req.headers.origin !== origin || !active))
        deny();
      if (!active) {
        const id = random(),
          state = oidc.randomState(),
          nonce = oidc.randomNonce(),
          verifier = oidc.randomPKCECodeVerifier();
        logins.set(id, {
          next: path + url.search,
          state,
          nonce,
          verifier,
          until: Date.now() + 180000,
        });
        res.setHeader("Set-Cookie", cookie(key + "_login", id, 180));
        return redirect(
          oidc.buildAuthorizationUrl(config, {
            redirect_uri: origin + "/callback",
            scope: "openid profile" + (isA ? "" : " records.read"),
            state,
            nonce,
            code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
            code_challenge_method: "S256",
          }),
        );
      }
      if (path === "/logout" && req.method === "POST") {
        sessions.delete(sid);
        res.setHeader("Set-Cookie", cookie(key, "", 0));
        return redirect(
          oidc.buildEndSessionUrl(config, {
            id_token_hint: sess.idToken,
            post_logout_redirect_uri: origin + "/signed-out",
          }),
        );
      }
      if (isA && ["/save", "/link"].includes(path)) {
        const tbl = url.searchParams.get("table"),
          match = url.searchParams.get("match");
        const dep = await fetch(gameBase + "deployment.json", {
          redirect: "error",
        }).then((r) => r.json());
        if (
          dep.chainId !== 31337 ||
          !utils.isAddress(tbl) ||
          tbl.toLowerCase() !== dep.tableAddress.toLowerCase() ||
          !/^0x[0-9a-f]{64}$/i.test(match)
        )
          deny(400);
        const who = owner(sess.sub);
        // Local roles own one designated, unlocked development wallet each.
        // The URL only identifies the requested wallet. It cannot authorize it.
        let demoWallet;
        const params = new URLSearchParams({ match, table: tbl });
        if (dockerDemo) {
          const index = ["player1","player2","player3"].indexOf(sess.name);
          const requested = url.searchParams.get("wallet");
          const accounts = await rpc.listAccounts();
          if (index < 0 || !utils.isAddress(requested) ||
              accounts[index+1]?.toLowerCase() !== requested.toLowerCase()) {
            res.statusCode = 403;
            return html("참가 계정을 확인해 주세요", '<p>현재 로그인한 계정과 경기에 참가한 지갑이 다릅니다.</p><nav><a href="http://localhost:5173/">로비로</a>'+quit+'</nav>');
          }
          demoWallet = accounts[index+1];
          params.set("wallet", demoWallet);
          if ((await rpc.getNetwork()).chainId !== 31337) deny();
        }
        const next = "/save?" + params;
        const view = await new Contract(tbl, abi, rpc).getMatch(match);
        const participated = addr => view.seats.some(s => s.toLowerCase() === addr.toLowerCase());
        if (view.status !== 3 || (demoWallet && !participated(demoWallet))) deny();
        let link = db
          .prepare("SELECT wallet FROM wallets WHERE owner=?")
          .get(who);
        if (path === "/link" && req.method === "POST") {
          const challenge = sess.challenge;
          delete sess.challenge;
          if (
            !challenge ||
            challenge.until < Date.now() ||
            challenge.next !== next
          )
            deny();
          const fields = await body(req);
          const sig = demoWallet && fields.get("useTestWallet") === "yes"
            ? await rpc.send("personal_sign", [utils.hexlify(utils.toUtf8Bytes(challenge.message)), demoWallet])
            : fields.get("sig");
          const addr = utils
            .verifyMessage(challenge.message, sig)
            .toLowerCase();
          if (!participated(addr) || (demoWallet && addr !== demoWallet.toLowerCase())) deny();
          if (
            db
              .prepare("SELECT 1 FROM wallets WHERE wallet=? OR owner=?")
              .get(addr, who)
          )
            deny();
          db.prepare("INSERT INTO wallets VALUES(?,?)").run(who, addr);
          return redirect(next);
        }
        if (!link && req.method === "GET") {
          const message =
            "Mental Poker 개인 보관함 지갑 연결\n" +
            origin +
            "\n계정 " +
            sess.sub +
            "\n일회용 번호 " +
            random();
          sess.challenge = { message, next, until: Date.now() + 120000 };
          if (demoWallet) return html("참가 지갑 연결",
            `<p>이 경기의 참가 주소로 일회용 메시지에 서명합니다. 선택한 로컬 테스트 지갑을 이 계정에 연결합니다.</p><article><code>${escape(demoWallet)}</code></article><form method="post" action="/link?${escape(url.searchParams)}"><button name="useTestWallet" value="yes">지갑 연결 및 서명</button></form>`);
          return html(
            "참가 지갑 연결",
            `<p>이 계정에 연결할 지갑에서 일회성 메시지를 확인하고 서명하세요.</p><button id="wallet">지갑 연결 및 서명</button><p id="notice"></p><form id="bind" method="post" action="/link?${escape(url.searchParams)}"><input type="hidden" name="sig"></form><script>document.querySelector('#wallet').onclick=async()=>{try{const [a]=await ethereum.request({method:'eth_requestAccounts'});const data='0x'+Array.from(new TextEncoder().encode(${JSON.stringify(message)}),x=>x.toString(16).padStart(2,'0')).join('');const f=document.querySelector('#bind');f.sig.value=await ethereum.request({method:'personal_sign',params:[data,a]});f.submit()}catch{document.querySelector('#notice').textContent='지갑 연결과 서명 승인을 확인하세요.'}}</script>`,
          );
        }
        if (!link || path !== "/save") deny();
        if (!participated(link.wallet) || (demoWallet && link.wallet !== demoWallet.toLowerCase())) deny();
        if (req.method === "POST") {
          db.prepare("INSERT OR IGNORE INTO records VALUES(?,31337,?,?)").run(
            who,
            tbl.toLowerCase(),
            match.toLowerCase(),
          );
          return redirect("/");
        }
        return html(
          "완료 경기 저장",
          `<p>참가 지갑과 온체인 정산 상태를 확인했습니다.</p><article><small>경기 식별자</small><br><code>${escape(match)}</code></article><form method="post"><button>내 보관함에 저장</button></form>`,
        );
      }
      if (path !== "/" || req.method !== "GET") deny(405);
      let rows;
      if (isA) rows = list(sess.sub);
      else {
        const r = await fetch("http://127.0.0.1:9191/api/records", {
          headers: { Authorization: "Bearer " + sess.access },
          redirect: "error",
        });
        if (!r.ok) deny(r.status);
        rows = await r.json();
      }
      const sample = dockerDemo && existsSync(".runtime/game.json")
        ? JSON.parse(readFileSync(".runtime/game.json")).match : undefined;
      const cards = rows
        .map(
          (r) =>
            `<article><strong>${sample === r.game ? "예시 경기 · " : ""}3인 텍사스 홀덤 · 정산 완료</strong><p><small>경기 식별자</small><br><code>${escape(r.game)}</code></p><a href="${isA ? gameBase : origin + "/proof/"}#/verify/${r.chain}/${r.tbl}/${r.game}">공개 증명과 정산 결과 확인</a></article>`,
        )
        .join("");
      return html(
        isA ? "내 경기 보관함" : "경기 검증 센터",
        `<p>${escape(sess.name)} · 저장한 경기 ${rows.length}건</p>${cards || "<article>아직 저장한 경기가 없습니다.</article>"}<nav>${isA ? '<a class="link" href="http://localhost:9192/">경기 검증 센터 열기</a>' : '<a href="http://127.0.0.1:9191/">내 경기 보관함</a>'}${quit}</nav>`,
      );
    } catch (e) {
      res.statusCode = e.status ?? 400;
      html(
        "요청을 처리할 수 없습니다",
        "<p>인증 상태와 경기 정보를 확인하세요.</p>",
      );
      console.error(role, path, res.statusCode, e.code ?? e.name);
    }
  })
  .listen(port, dockerDemo ? "0.0.0.0" : "127.0.0.1");
