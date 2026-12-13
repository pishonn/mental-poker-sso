import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createSocket } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { ethers } from "ethers";

const chainId = 31337;
const port = 8792;
const host = `127.0.0.1:${port}`;
const origin = `http://${host}`;
const page = new URL("../../release-work/channel-open-preview/", import.meta.url);
const artifact = new URL("../../contracts/out/PokerChannelEscrow.sol/PokerChannelEscrow.json", import.meta.url);
const [index, build] = await Promise.all([readFile(new URL("index.html", page)), readFile(artifact, "utf8").then(JSON.parse)]);
const socket = createSocket().listen(0, "127.0.0.1");
await once(socket, "listening");
const anvilPort = socket.address().port;
await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
const anvil = spawn("anvil", ["--host", "127.0.0.1", "--port", String(anvilPort), "--chain-id", String(chainId),
  "--accounts", "4", "--mnemonic-random", "--slots-in-an-epoch", "2", "--silent"], { stdio: "ignore" });
const provider = new ethers.providers.StaticJsonRpcProvider({ url: `http://127.0.0.1:${anvilPort}`, timeout: 4500 }, chainId);
let server;
let shuttingDown = false;

function stop() {
  if (shuttingDown) return;
  shuttingDown = true;
  server?.close();
  anvil.kill();
}

anvil.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
  stop();
});
anvil.on("exit", () => {
  if (!shuttingDown) {
    console.error("Anvil 시연 노드가 종료됐습니다.");
    process.exitCode = 1;
    stop();
  }
});
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const readMethods = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getCode", "eth_call"]);
const signaturePattern = /^0x[0-9a-f]{130}$/i;
const maxBody = 10_000;
const { getAddress, isAddress, keccak256, parseEther, recoverAddress, randomBytes, hexlify, _TypedDataEncoder } = ethers.utils;

async function bodyOf(request) {
  let buffer = "";
  for await (const chunk of request.setEncoding("utf8")) {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > maxBody) throw new Error("요청이 너무 큽니다.");
  }
  const value = JSON.parse(buffer);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("요청 형식이 올바르지 않습니다.");
  return value;
}

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function boot() {
  let accounts;
  for (let attempt = 0; attempt < 40 && !shuttingDown; attempt++) {
    try {
      accounts = await provider.listAccounts();
      break;
    } catch { await delay(80); }
  }
  if (shuttingDown || accounts?.length !== 4 || Number(await provider.send("eth_chainId", [])) !== chainId) {
    throw new Error("격리된 Anvil 테스트 계정을 준비하지 못했습니다.");
  }
  const [relayer, ...players] = accounts;
  const escrow = await new ethers.ContractFactory(build.abi, build.bytecode.object, provider.getSigner(relayer)).deploy(60);
  await escrow.deployTransaction.wait();
  const begin = (await provider.getBlock("latest")).timestamp;
  const terms = {
    salt: hexlify(randomBytes(32)), players, stake: parseEther("0.001").toString(),
    openUntil: String(begin + 3600), playUntil: String(begin + 7200)
  };
  for (const player of players) {
    const deposit = await escrow.connect(provider.getSigner(player)).lockCollateral(terms, { value: terms.stake });
    await deposit.wait();
  }
  await provider.send("anvil_mine", ["0x10"]);
  const channelId = await escrow.channelId(terms);
  const runtimeHash = keccak256(await provider.getCode(escrow.address));
  return { escrow, terms, channelId, runtimeHash, relayer };
}

async function serve() {
  const { escrow, terms, channelId, runtimeHash, relayer } = await boot();
  const keys = [null, null, null];
  const approvals = [null, null, null];
  let openHash = null;
  let relayError = false;
  let opening = false;

  async function openChannel() {
    if (opening || openHash || !approvals.every(Boolean)) return;
    opening = true;
    try {
      const tx = await escrow.openChannel(terms, keys, approvals);
      const receipt = await tx.wait();
      const channel = await escrow.getChannel(channelId);
      if (receipt.status !== 1 || Number(channel.status) !== 2 || receipt.from !== relayer) {
        throw new Error("개설 거래가 확인되지 않았습니다.");
      }
      openHash = receipt.transactionHash;
    } catch {
      relayError = true;
    }
  }

  async function rpc(body, response) {
    const { id, method, params } = body;
    try {
      if (!Array.isArray(params)) throw new Error();
      if (method === "eth_signTypedData_v4") {
        const [from, request] = params;
        const seat = terms.players.findIndex((player) => isAddress(from) && getAddress(from) === player);
        if (seat < 0 || approvals[seat] || !keys.every(Boolean) || typeof request !== "string") throw new Error();
        const { domain, primaryType, types: { ChannelConsent }, message } = JSON.parse(request);
        const digest = _TypedDataEncoder.hash(domain, { ChannelConsent }, message);
        if (primaryType !== "ChannelConsent" || digest !== await escrow.consentDigest(terms, keys)) throw new Error();
      } else if (!readMethods.has(method)) throw new Error();
      json(response, 200, { jsonrpc: "2.0", id, result: await provider.send(method, params) });
    } catch {
      json(response, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: "시연에 필요한 요청만 사용할 수 있습니다." } });
    }
  }

  server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      if (request.headers.host !== host) return json(response, 403, { error: "로컬 시연 주소로 열어 주세요." });
      const { pathname } = new URL(request.url, origin);
      if (request.method === "GET") {
        if (pathname === "/state") return json(response, 200, {
          chainId, escrow: escrow.address, runtimeHash, terms, channelId, sessionKeys: keys.every(Boolean) ? keys : null,
          registered: keys, approved: approvals.map(Boolean), openHash, relayError
        });
        if (pathname === "/") {
          response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          return response.end(index);
        }
        if (/^\/assets\/[a-zA-Z0-9_-]+\.js$/.test(pathname)) {
          const script = await readFile(new URL(pathname.slice(1), page));
          response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
          return response.end(script);
        }
        return json(response, 404, { error: "페이지를 찾을 수 없습니다." });
      }
      if (request.method !== "POST" || request.headers.origin !== origin
        || !request.headers["content-type"]?.startsWith("application/json")) {
        return json(response, 403, { error: "로컬 시연 화면에서 요청해 주세요." });
      }
      const body = await bodyOf(request);
      if (pathname === "/rpc") return await rpc(body, response);
      const { seat } = body;
      if (!Number.isInteger(seat) || seat < 0 || seat >= terms.players.length) throw new Error("좌석을 확인해 주세요.");
      if (pathname === "/register") {
        if (!isAddress(body.key)) throw new Error("임시 공개 키를 확인해 주세요.");
        const key = getAddress(body.key);
        if (key === ethers.constants.AddressZero || keys.some((other, index) => index !== seat && other === key)
          || (keys[seat] && keys[seat] !== key)) throw new Error("이 좌석은 다른 탭에서 등록했습니다.");
        keys[seat] = key;
        return json(response, 200, {});
      }
      if (pathname === "/consent") {
        if (!keys.every(Boolean) || !signaturePattern.test(body.signature)) throw new Error("매칭 동의가 올바르지 않습니다.");
        const digest = await escrow.consentDigest(terms, keys);
        if (recoverAddress(digest, body.signature) !== terms.players[seat]) throw new Error("이 좌석의 서명과 일치하지 않습니다.");
        approvals[seat] ??= body.signature;
        void openChannel();
        return json(response, 200, {});
      }
      return json(response, 404, { error: "페이지를 찾을 수 없습니다." });
    } catch (error) {
      if (!response.headersSent) json(response, 400, { error: error.message });
      else response.end();
    }
  });
  server.requestTimeout = 15_000;
  server.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
    stop();
  });
  server.listen(port, "127.0.0.1", () => console.log(`채널 개설 시연 ${origin}/`));
}

try { await serve(); }
catch (error) {
  console.error(error.reason ?? error.message);
  process.exitCode = 1;
  stop();
}
