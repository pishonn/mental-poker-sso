import { request as localRequest } from "node:http";

const upstream = "127.0.0.1:8793";
const writes = new Set(["/register", "/consent", "/close", "/rpc"]);

export function serveSepoliaChannel(req, res, game) {
  const url = new URL(req.url, game);
  if (url.origin !== game.origin) return false;
  if (url.pathname === "/channel" && req.method === "GET") {
    res.writeHead(308, { Location: "/channel/" + url.search }).end();
    return true;
  }
  if (!url.pathname.startsWith("/channel/")) return false;
  const path = url.pathname.slice("/channel".length);
  if (req.method === "POST") {
    if (!writes.has(path) || req.headers.origin !== game.origin) {
      res.writeHead(403).end();
      return true;
    }
  } else if (req.method !== "GET" || !["/", "/state"].includes(path) && !/^\/assets\/[\w-]+\.js$/.test(path)) {
    res.writeHead(404).end();
    return true;
  }

  const headers = { host: upstream };
  if (req.method === "POST") {
    headers.origin = `http://${upstream}`;
    headers["content-type"] = req.headers["content-type"] ?? "application/octet-stream";
    if (req.headers["content-length"]) headers["content-length"] = req.headers["content-length"];
  }
  const proxy = localRequest({ hostname: "127.0.0.1", port: 8793, method: req.method, path: path + url.search, headers, timeout: 14000 }, (up) => {
    res.writeHead(up.statusCode, { ...up.headers, "X-Mental-Poker-Route": "sepolia-channel" });
    up.on("error", () => res.destroy()).pipe(res);
  });
  proxy.on("timeout", () => proxy.destroy());
  proxy.on("error", () => {
    if (res.headersSent) return res.destroy();
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" })
      .end("Sepolia 채널 시연 서버에 연결할 수 없습니다.");
  });
  res.on("close", () => proxy.destroy());
  req.pipe(proxy);
  return true;
}
