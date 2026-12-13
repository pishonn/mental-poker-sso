// The local game and API use distinct HTTPS origins and bind to loopback.
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:https";
import { dirname, extname, join, resolve, sep } from "node:path";
import { readPublicDeployment } from "../src/sepolia-release.mjs";
import { sepoliaSetup } from "../../circuits/lib/public-release.mjs";
import { serveSepoliaChannel } from "./sepolia-channel-https.mjs";

const [tlsCertificate, tlsKey, ...extra] = process.argv.slice(2);
const { MP_DEPLOYMENT_FILE, MP_APPROVED_DEPLOYMENT_SHA256, MP_APPROVED_MANIFEST_SHA256, MP_SEPOLIA_PROFILE } = process.env;
assert.ok(tlsCertificate && tlsKey && !extra.length && MP_DEPLOYMENT_FILE,
  "Usage: MP_DEPLOYMENT_FILE=… node backend/scripts/sepolia-demo-https.mjs CERTIFICATE KEY");
const { matchOrigin, admissionUrl } = readPublicDeployment(await readFile(MP_DEPLOYMENT_FILE),
  MP_APPROVED_DEPLOYMENT_SHA256, MP_APPROVED_MANIFEST_SHA256, sepoliaSetup(MP_SEPOLIA_PROFILE));
const game = new URL(matchOrigin);
const api = new URL(admissionUrl);
assert.equal(game.hostname, "play.mental-poker.test");
assert.equal(api.hostname, "api.mental-poker.test");
assert.ok(game.port && api.port && game.port !== api.port, "Use distinct explicit local HTTPS ports");
const port = Number(process.env.MP_PORT ?? 8787);
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535 && port !== Number(game.port) && port !== Number(api.port),
  "Invalid admission port");
const dist = await realpath(join(dirname(resolve(MP_DEPLOYMENT_FILE)), "frontend-next/dist"));
const tls = { cert: await readFile(tlsCertificate), key: await readFile(tlsKey), requestTimeout: 10_000, headersTimeout: 5_000 };
const mime = {
  ".html": "text/html; charset=utf-8", ".json": "application/json", ".js": "text/javascript",
  ".css": "text/css", ".wasm": "application/wasm", ".svg": "image/svg+xml"
};
const apiPaths = new Set([
  "/v1/wallet/challenge", "/v1/wallet/bind", "/v1/sepolia/status", "/v1/game/play", "/v1/game/finalize",
  "/v1/game/finalize-close", "/v1/game/recovery",
  "/v1/game/showdown-vote", "/v1/game/showdown-certify",
  "/v1/game/next-vote", "/v1/game/next-open", "/v1/game/next-restore",
  ...["enroll", "status", "cancel", "approve-session", "open-session", "complete"].map(action => `/v1/matchmaking/${action}`)
]);
const forwardedHeaders = new Set(["origin", "content-type", "content-length", "authorization",
  "access-control-request-method", "access-control-request-headers"]);

const staticServer = createServer(tls, async (req, res) => {
  if (req.headers.host !== game.host) return res.writeHead(421).end();
  try {
    if (serveSepoliaChannel(req, res, game)) return;
    if (!["GET", "HEAD"].includes(req.method)) return res.writeHead(405).end();
    const url = new URL(req.url, game);
    if (url.origin !== game.origin) return res.writeHead(421).end();
    const path = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
    const target = resolve(dist, `.${path}`);
    if (!target.startsWith(dist + sep)) return res.writeHead(404).end();
    const file = await realpath(target);
    if (!file.startsWith(dist + sep)) return res.writeHead(404).end();
    const info = await stat(file);
    if (!info.isFile()) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": mime[extname(file)] ?? "application/octet-stream",
      "Content-Length": info.size, "X-Content-Type-Options": "nosniff" });
    if (req.method === "HEAD") return res.end();
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
  } catch { res.writeHead(404).end(); }
});

const apiServer = createServer(tls, (req, res) => {
  if (req.headers.host !== api.host) return res.writeHead(421).end();
  if (!apiPaths.has(req.url)) return res.writeHead(404).end();
  if (!["POST", "OPTIONS"].includes(req.method)) return res.writeHead(405).end();
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => forwardedHeaders.has(name)));
  const upstream = request({ hostname: "127.0.0.1", port, method: req.method, path: req.url, headers, timeout: 25_000 }, (result) => {
    res.writeHead(result.statusCode, result.headers);
    result.on("error", () => res.destroy()).pipe(res);
  });
  upstream.on("timeout", () => upstream.destroy());
  upstream.on("error", () => {
    if (res.headersSent) return res.destroy();
    const responseHeaders = { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8", Vary: "Origin" };
    if (req.headers.origin === game.origin) responseHeaders["Access-Control-Allow-Origin"] = game.origin;
    res.writeHead(503, responseHeaders).end(JSON.stringify({ error: "temporarily_unavailable" }));
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
});

for (const [server, url] of [[staticServer, game], [apiServer, api]]) {
  server.on("error", (error) => {
    process.stderr.write(`로컬 HTTPS를 열 수 없습니다 (${url.port}, ${error.code}).\n`);
    process.exit(1);
  });
  server.listen(Number(url.port), "127.0.0.1", () => process.stdout.write(`${url.origin}\n`));
}
