// Structural checks on the static build that IPFS hosting depends on:
// relative asset URLs, a CSP without third-party origins, no inline scripts,
// a separate prover Worker chunk, and circuit artifacts that still match the
// digest pinned into the bundle. Exits non-zero on any violation.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const frontend = fileURLToPath(new URL("../", import.meta.url));
// MP_DIST_DIR selects another build output (e.g. the e2e deployment build).
const distName = process.env.MP_DIST_DIR ?? "dist";
if (!/^[A-Za-z0-9_-]+$/.test(distName)) {
  console.error("check-dist: MP_DIST_DIR must be a plain directory name");
  process.exit(1);
}
const dist = join(frontend, distName);
const problems = [];

function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

const html = await readFile(join(dist, "index.html"), "utf8").catch(() => null);
if (html === null) {
  console.error("check-dist: dist/index.html missing");
  process.exit(1);
}

for (const match of html.matchAll(/\b(?:src|href)\s*=\s*"([^"]*)"/g)) {
  const url = match[1];
  if (!(url.startsWith("./") || url.startsWith("data:") || url.startsWith("#"))) {
    problems.push("non-relative asset URL in index.html: " + url);
  }
}

for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
  if (!/\bsrc\s*=/.test(match[1]) || match[2].trim() !== "") problems.push("inline script in index.html");
}

const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1] ?? "";
if (!csp.includes("script-src 'self' 'wasm-unsafe-eval'")) problems.push("CSP script-src is not self + wasm-unsafe-eval");
if (!csp.includes("object-src 'none'")) problems.push("CSP lacks object-src 'none'");

// A deployment build (MP_DEPLOYMENT_FILE) may widen ONLY connect-src, and only
// to the origins of its own RPC, Keycloak issuer and admission issuer, as
// listed in dist/deployment.json. Every other directive stays origin-free.
const deploymentText = await readFile(join(dist, "deployment.json"), "utf8").catch(() => null);
let expectedConnect = "connect-src 'self'";
if (deploymentText !== null) {
  let d;
  try {
    d = JSON.parse(deploymentText);
  } catch {
    d = undefined;
  }
  const loopback = (u) => ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  const origins = [];
  // frontend-next (Keycloak removed 2026-12-01): the oidc issuer is checked only when present.
  const endpoints = d?.oidc === undefined ? [d?.rpcUrl, d?.admissionUrl] : [d?.rpcUrl, d?.oidc?.issuer, d?.admissionUrl];
  if (d?.showdownRpcUrl !== undefined) endpoints.push(d.showdownRpcUrl);
  for (const value of endpoints) {
    let url;
    try {
      url = new URL(value);
    } catch {
      problems.push("dist/deployment.json has a malformed endpoint");
      continue;
    }
    if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback(url)))) {
      problems.push("dist/deployment.json endpoint is neither https nor loopback http: " + url.origin);
    }
    origins.push(url.origin);
  }
  if (d?.chainId !== 31337 && d?.chainId !== 421614) problems.push("dist/deployment.json targets an unsupported chain");
  if (d?.chainId === 31337 && d?.rpcUrl && !loopback(new URL(d.rpcUrl))) problems.push("Anvil deployment with a non-loopback RPC");
  if (d?.devAccounts === true && d?.chainId !== 31337) problems.push("Anvil dev accounts outside chain 31337");
  expectedConnect = ["connect-src 'self'", ...[...new Set(origins)].sort()].join(" ");
}
const directives = csp.split(";").map((s) => s.trim());
const connect = directives.filter((s) => s.startsWith("connect-src"));
if (connect.length !== 1 || connect[0] !== expectedConnect) problems.push("CSP connect-src is not exactly: " + expectedConnect);
if (directives.some((s) => !s.startsWith("connect-src") && /https?:\/\//.test(s))) problems.push("CSP allows a remote origin");

const assets = await readdir(join(dist, "assets")).catch(() => []);
if (!assets.some((name) => /worker/i.test(name) && name.endsWith(".js"))) problems.push("no prover Worker chunk in dist/assets");
for (const name of assets.filter((n) => n.endsWith(".js"))) {
  const code = await readFile(join(dist, "assets", name), "utf8");
  if (code.includes("v1-synthetic")) problems.push("synthetic test vectors bundled in " + name);
}

const pin = JSON.parse(await readFile(join(frontend, "src", "generated", "circuit-pin.json"), "utf8"));
// FS-29: the published deployment keeps its setup label and release identity,
// both bound to this build's pin; nothing but Anvil ships a DEV ONLY setup.
if (deploymentText !== null) {
  let d;
  try {
    d = JSON.parse(deploymentText);
  } catch {
    d = undefined;
  }
  if (d?.setup !== undefined && d.setup !== pin.setup) problems.push("dist/deployment.json setup differs from the circuit pin");
  if (d?.release !== undefined && d.release?.manifestSha256 !== pin.manifestSha256) {
    problems.push("dist/deployment.json release manifest differs from the circuit pin");
  }
  if (d?.chainId !== 31337) {
    if (pin.setup === "DEV ONLY" || d?.setup === undefined || d?.setup === "DEV ONLY") problems.push("non-Anvil deployment with a DEV ONLY or missing setup");
    if (d?.release === undefined) problems.push("non-Anvil deployment without a release identity");
  }
}
const manifestPath = join(dist, "circuits", "manifest.json");
const manifestDigest = await sha256File(manifestPath).catch(() => null);
if (manifestDigest !== pin.manifestSha256) {
  problems.push("dist/circuits/manifest.json does not match the pinned digest");
} else {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  for (const [name, entry] of Object.entries(manifest.circuits)) {
    for (const kind of ["wasm", "zkey", "vkey"]) {
      const artifact = entry.artifacts[kind];
      const digest = await sha256File(join(dist, "circuits", ...artifact.path.split("/"))).catch(() => null);
      if (digest !== artifact.sha256) problems.push(`dist artifact ${name}.${kind} missing or altered`);
    }
  }
}

if (problems.length > 0) {
  for (const p of problems) console.error("check-dist: " + p);
  process.exit(1);
}
console.log(`check-dist: static build OK (relative paths, CSP, Worker chunk, pinned ${pin.setup} artifacts, release profile)`);
