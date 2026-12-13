import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const nativeShufflePath = "/v1/local/shuffle-proof";
const limit = 10 * 1024 * 1024;
const sha256 = /^[a-f\d]{64}$/;
const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

async function artifacts(root) {
  const manifestBytes = await readFile(join(root, "manifest.json"));
  const manifest = JSON.parse(manifestBytes);
  const ref = manifest.circuits?.shuffle?.artifacts?.zkey;
  if (manifest.protocolVersion !== 2 || !/^[\w.-]+\.zkey$/.test(ref?.path ?? "") || !sha256.test(ref?.sha256 ?? "")) {
    throw new Error("Invalid native shuffle artifacts");
  }
  const zkey = join(root, ref.path);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(zkey)) hash.update(chunk);
  if (hash.digest("hex") !== ref.sha256) throw new Error("Native shuffle proving key changed");
  return { zkey, digest: createHash("sha256").update(manifestBytes).digest("hex") };
}

function prove(executable, zkey, witness, response, onProof) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [zkey], { stdio: ["pipe", "pipe", "ignore"] });
    const abort = () => child.kill("SIGKILL");
    const timeout = setTimeout(abort, 45_000);
    let result = "";
    response.once("close", abort);
    child.stdin.on("error", abort);
    child.stdout.setEncoding("utf8").on("data", (part) => {
      result += part;
      if (result.length > 8192) abort();
    });
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timeout);
      response.off("close", abort);
      if (code === 0 && result.length <= 8192) {
        onProof?.();
        resolve(result);
      } else reject(new Error("Native proving failed"));
    });
    child.stdin.end(witness);
  });
}

/** The witness stays on the player's machine and is delivered through a pipe. */
export function nativeShuffleHandler({ executable, circuits, origin, onProof }) {
  let checked;
  let busy = false;
  return async (req, res) => {
    if (req.url !== nativeShufflePath) return false;
    const reply = (code, body) => {
      if (!res.destroyed) res.writeHead(code, { "Cache-Control": "no-store", "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff" }).end(body);
      return true;
    };
    if (!executable) return reply(404);
    const size = Number(req.headers["content-length"]);
    if (!loopback.has(req.socket.remoteAddress) || req.method !== "POST" || req.headers.origin !== origin ||
        req.headers["sec-fetch-site"] !== "same-origin" || req.headers["content-type"] !== "application/octet-stream" ||
        !sha256.test(req.headers["x-mp-shuffle-pin"] ?? "")) return reply(403);
    if (!Number.isSafeInteger(size) || size < 76 || size > limit) return reply(413);
    if (busy) return reply(429);
    busy = true;
    const witness = Buffer.alloc(size);
    try {
      checked ??= artifacts(circuits).catch((error) => { checked = undefined; throw error; });
      const { zkey, digest } = await checked;
      if (req.headers["x-mp-shuffle-pin"] !== digest) return reply(409);
      let offset = 0;
      for await (const chunk of req) {
        if (offset + chunk.length > size) return reply(413);
        offset += chunk.copy(witness, offset);
        chunk.fill(0);
      }
      if (offset !== size || witness.toString("ascii", 0, 4) !== "wtns") return reply(400);
      return reply(200, await prove(executable, zkey, witness, res, onProof));
    } catch {
      return reply(503);
    } finally {
      witness.fill(0);
      busy = false;
    }
  };
}
