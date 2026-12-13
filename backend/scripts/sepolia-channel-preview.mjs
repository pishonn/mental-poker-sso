import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { ethers } from "ethers";

const chainId = 421614;
const deployment = {
  escrow: "0xfac424325384e6f577ffc8e8d82590318438e9e4",
  runtimeHash: "0x03d9be3ab37da836c0f695f0d5702f452a6cd1bbebbb97c29788b0c6c373d078"
};
const paths = {
  page: new URL("../../release-work/channel-sepolia-preview/", import.meta.url),
  artifact: new URL("../../contracts/out/PokerChannelEscrow.sol/PokerChannelEscrow.json", import.meta.url),
  stateDir: new URL("../../release-work/channel-sepolia/", import.meta.url)
};
const { getAddress, isAddress, keccak256, parseEther, recoverAddress, id: hashText } = ethers.utils;
const zero = ethers.constants.AddressZero;
const stake = parseEther("0.001").toString();
const refundHash = hashText("Mental Poker Sepolia channel preview refund v1");
const readMethods = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getCode", "eth_call", "eth_gasPrice", "eth_getTransactionReceipt"]);
const signaturePattern = /^0x[0-9a-f]{130}$/i;

const triple = () => [null, null, null];
const fresh = () => ({
  salt: `0x${randomBytes(32).toString("hex")}`, seats: triple(), terms: null,
  approvals: triple(), closing: triple()
});

async function bodyOf(request) {
  let buffer = "";
  for await (const chunk of request.setEncoding("utf8")) {
    buffer += chunk;
    if (buffer.length > 10_000) throw new Error("요청이 너무 큽니다.");
  }
  const value = JSON.parse(buffer);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("요청 형식을 확인해 주세요.");
  return value;
}

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

/** The server observes the chain and collects signatures. All transactions originate in the user's wallet. */
export async function startSepoliaPreview({
  rpcUrl = "https://sepolia-rollup.arbitrum.io/rpc", port = 8793, identity = deployment, stateDir = paths.stateDir
} = {}) {
  const origin = `http://127.0.0.1:${port}`;
  const rpc = new ethers.providers.StaticJsonRpcProvider({ url: rpcUrl, timeout: 5000 }, chainId);
  const [page, { abi }, actualChain, code] = await Promise.all([
    readFile(new URL("sepolia.html", paths.page)), readFile(paths.artifact, "utf8").then(JSON.parse),
    rpc.send("eth_chainId", []), rpc.getCode(identity.escrow)
  ]);
  if (Number(actualChain) !== chainId || keccak256(code) !== identity.runtimeHash) {
    throw new Error("Arbitrum Sepolia 담보 계약의 배포 정보를 확인할 수 없습니다.");
  }
  const escrow = new ethers.Contract(identity.escrow, abi, rpc);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const stateFile = new URL("round.json", stateDir);
  const scratch = new URL("round.tmp", stateDir);
  let round;
  try { round = JSON.parse(readFileSync(stateFile, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  function persist(next) {
    writeFileSync(scratch, JSON.stringify(next), { mode: 0o600 });
    renameSync(scratch, stateFile);
    round = next;
  }

  let cached;
  function readRound() {
    const current = round;
    if (cached?.round === current && Date.now() < cached.until) return cached.result;
    const result = (async () => {
      const latest = await rpc.getBlock("latest");
      const channelId = current.terms ? await escrow.channelId(current.terms) : null;
      const [channel, credits] = channelId ? await Promise.all([
        escrow.getChannel(channelId, { blockTag: latest.number }),
        Promise.all(current.terms.players.map((player) => escrow.credits(player, { blockTag: latest.number })))
      ]) : [null, []];
      return {
        chainId, ...identity, salt: current.salt, terms: current.terms, seats: current.seats, channelId,
        timestamp: latest.timestamp, status: Number(channel?.status ?? 0), fundedMask: Number(channel?.fundedMask ?? 0),
        challengeUntil: Number(channel?.challengeUntil ?? 0), keys: channel?.sessionKeys ?? [],
        credits: credits.map(String), approvals: current.approvals, closing: current.closing, refundHash
      };
    })();
    cached = { round: current, until: Date.now() + 3000, result };
    return result;
  }

  async function register(body) {
    const { seat, salt, address, key } = body;
    if (salt !== round.salt || !Number.isInteger(seat) || seat < 0 || seat > 2 || !isAddress(address) || !isAddress(key)) {
      throw new Error("좌석과 지갑을 확인해 주세요.");
    }
    const owner = getAddress(address);
    const session = getAddress(key);
    const latest = await rpc.getBlock("latest");
    const { seats } = round;
    if (salt !== round.salt || owner === zero || session === zero
      || seats.some((existing, i) => i !== seat && (existing?.address === owner || existing?.key === session))) {
      throw new Error("세 좌석에 각각 다른 지갑을 연결해 주세요.");
    }
    if (seats[seat]?.address === owner && seats[seat]?.key === session) return;
    if (seats[seat] || round.terms) throw new Error("이미 다른 지갑 또는 브라우저에서 등록한 좌석입니다.");
    const next = [...seats];
    next[seat] = { address: owner, key: session };
    const terms = next.every(Boolean) ? {
      salt, stake, players: next.map((entry) => entry.address),
      openUntil: String(latest.timestamp + 7200), playUntil: String(latest.timestamp + 10800)
    } : null;
    persist({ ...round, seats: next, terms });
  }

  async function collect(body, close) {
    const { seat, salt, signature } = body;
    const current = round;
    if (salt !== current.salt || !current.terms || !Number.isInteger(seat) || seat < 0 || seat > 2
      || typeof signature !== "string" || !signaturePattern.test(signature)) throw new Error("서명을 확인해 주세요.");
    const view = await readRound();
    const { terms } = current;
    const digest = close
      ? await escrow.checkpointDigest(view.channelId, {
        sequence: 1, gameStateHash: refundHash, balances: [terms.stake, terms.stake, terms.stake], terminal: true
      })
      : await escrow.consentDigest(terms, current.seats.map((entry) => entry.key));
    if (round.salt !== salt || (close ? view.status !== 2 : view.status !== 1 || view.fundedMask !== 7 || view.timestamp >= Number(terms.openUntil))
      || recoverAddress(digest, signature) !== current.seats[seat][close ? "key" : "address"]) {
      throw new Error("이 좌석과 현재 채널 상태에 맞는 서명이 필요합니다.");
    }
    const field = close ? "closing" : "approvals";
    const signatures = [...round[field]];
    signatures[seat] ??= signature;
    persist({ ...round, [field]: signatures });
  }

  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      if (request.headers.host !== new URL(origin).host) return json(response, 403, { error: "로컬 시연 주소를 사용해 주세요." });
      const { pathname } = new URL(request.url, origin);
      if (request.method === "GET") {
        if (pathname === "/state") return json(response, 200, await readRound());
        if (pathname === "/") {
          response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          return response.end(page);
        }
        if (/^\/assets\/[a-zA-Z0-9_-]+\.js$/.test(pathname)) {
          const script = await readFile(new URL(pathname.slice(1), paths.page));
          response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
          return response.end(script);
        }
        return json(response, 404, { error: "페이지를 찾을 수 없습니다." });
      }
      if (request.method !== "POST" || request.headers.origin !== origin
        || !request.headers["content-type"]?.startsWith("application/json")) return json(response, 403, { error: "시연 화면에서 요청해 주세요." });
      const body = await bodyOf(request);
      if (pathname === "/rpc") {
        if (!readMethods.has(body.method) || !Array.isArray(body.params)) {
          return json(response, 200, { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Read-only RPC" } });
        }
        try {
          return json(response, 200, { jsonrpc: "2.0", id: body.id, result: await rpc.send(body.method, body.params) });
        } catch {
          return json(response, 200, { jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "Sepolia 상태를 아직 조회할 수 없습니다." } });
        }
      }
      if (pathname === "/register") await register(body);
      else if (pathname === "/consent" || pathname === "/close") await collect(body, pathname === "/close");
      else return json(response, 404, { error: "페이지를 찾을 수 없습니다." });
      return json(response, 200, {});
    } catch (error) {
      if (!response.headersSent) json(response, 400, { error: String(error.message).slice(0, 240) });
      else response.end();
    }
  });
  server.requestTimeout = 15000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      try { if (!round) persist(fresh()); resolve(); }
      catch (error) { server.close(); reject(error); }
    });
  });
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await startSepoliaPreview();
    console.log("Arbitrum Sepolia 채널 시연 http://127.0.0.1:8793/");
  } catch (error) {
    console.error(`Sepolia 시연을 시작할 수 없습니다. ${String(error.message).slice(0, 240)}`);
    process.exitCode = 1;
  }
}
