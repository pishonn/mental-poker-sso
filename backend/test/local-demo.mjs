import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { localReleaseRecordPath } from "../src/local-release.mjs";

const { Wallet } = createRequire(import.meta.url)("ethers");
const root = fileURLToPath(new URL("../../", import.meta.url));
const demo = join(root, "backend", ".demo");
export const app = `http://localhost:${process.env.MP_TEST_APP_PORT ?? "5173"}/`;
export const rpc = `http://127.0.0.1:${process.env.MP_TEST_RPC_PORT ?? "8545"}`;
export const admission = `http://127.0.0.1:${process.env.MP_TEST_ADMISSION_PORT ?? "8787"}`;
export const oidc = {
  issuer: "http://localhost:8080/realms/mental-poker-demo",
  clientId: "mental-poker-browser"
};

async function endpointIsAbsent(url) {
  try {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2_000) });
    await response.body?.cancel();
    return false;
  } catch (error) {
    const cause = error.cause;
    return cause?.code === "ECONNREFUSED"
      || (cause?.errors?.length > 0 && cause.errors.every(({ code }) => code === "ECONNREFUSED"));
  }
}

async function jsonAt(url, options) {
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(2_000) });
  assert.ok(response.ok);
  return response.json();
}

export class LocalDemo {
  #children = [];
  #admission;
  #walletOnly;
  #work;

  constructor(signal, { walletOnly = false } = {}) {
    this.signal = signal;
    this.#walletOnly = walletOnly;
  }

  #launch(command, args, { cwd = root, env = {}, output = false, diagnostic = false, timeout } = {}) {
    this.signal.throwIfAborted();
    const child = spawn(command, args, {
      cwd,
      env: { PATH: process.env.PATH, ...(process.env.COURSE_DOCKER && {HOME: "/home/node", NODE_OPTIONS: "--dns-result-order=ipv4first"}), TMPDIR: this.#work, ...env },
      stdio: ["ignore", output ? "pipe" : "ignore", diagnostic ? "pipe" : "ignore"],
      timeout
    });
    const entry = { child, closed: false, stdout: "", stderr: "" };
    child.on("error", () => {});
    child.stdout?.setEncoding("utf8").on("data", (chunk) => { entry.stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", (chunk) => {
      entry.stderr += chunk.slice(0, 256 - entry.stderr.length);
    });
    entry.exit = new Promise((resolve) => {
      child.once("close", (code) => {
        entry.closed = true;
        resolve(code);
      });
    });
    this.#children.push(entry);
    return entry;
  }

  async #ready(entry, check) {
    const deadline = Date.now() + (process.env.COURSE_DOCKER ? 60_000 : 15_000);
    while (!entry.closed && Date.now() < deadline) {
      this.signal.throwIfAborted();
      // HTTP endpoints may not be ready yet while the child is starting.
      if (await check().catch(() => false) && !entry.closed) return;
      await delay(200, undefined, { signal: this.signal });
    }
    throw new Error("Service did not become ready");
  }

  async start(mode, setStage, seatCount = 3, backendMatchmaking = false, playerNodeShowdown = false, sessionGame = false,
    seriesGame = false, singleHandGame = false, prefundedGame = false, certifiedGame = false, fastDeal = false) {
    setStage("E2E_SERVICES_MODE");
    assert.ok(["auto", "external", "managed"].includes(mode));
    if (mode === "external" || (mode === "auto" && !await endpointIsAbsent(app))) return false;

    if (!this.#walletOnly) {
      setStage("KEYCLOAK_UNREACHABLE");
      const discovery = await jsonAt(oidc.issuer + "/.well-known/openid-configuration");
      setStage("KEYCLOAK_ISSUER");
      assert.equal(discovery.issuer, oidc.issuer);
    }

    setStage("MANAGED_PORTS");
    assert.ok((await Promise.all([rpc, admission, app].map(endpointIsAbsent))).every(Boolean));

    setStage("MANAGED_WORKSPACE");
    await mkdir(demo, { recursive: true });
    this.#work = await mkdtemp(join(demo, "live."));

    setStage("ANVIL_START");
    const node = this.#launch("anvil", [
      "--host", "127.0.0.1", "--port", new URL(rpc).port, "--chain-id", "31337", "--hardfork", "cancun",
      ...(sessionGame ? ["--block-base-fee-per-gas", "0"] : []),
      "--gas-limit", "30000000", "--quiet"
    ]);
    await this.#ready(node, async () => {
      const { result } = await jsonAt(rpc, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] })
      });
      return result === "0x7a69";
    });

    setStage("LOCAL_DEPLOY");
    const issuer = Wallet.createRandom();
    // A fresh Anvil may reuse the three-seat release's deployment address.
    const releaseDirectory = this.#walletOnly || seatCount === 4 ? join(this.#work, "local-release") : undefined;
    const releaseEnv = releaseDirectory ? { MP_LOCAL_RELEASE_DIR: releaseDirectory } : {};
    const deployment = this.#launch(process.execPath, ["backend/src/deploy-local.mjs"], {
      env: { MP_ANVIL_RPC: rpc, MP_ISSUER_ADDRESS: issuer.address, MP_TABLE_SEATS: String(seatCount),
        ...(backendMatchmaking && { MP_BACKEND_MATCHMAKING: "1" }), ...(sessionGame && { MP_SESSION_GAME: "1" }),
        ...(seriesGame && { MP_SERIES_GAME: "1" }), ...(singleHandGame && { MP_SINGLE_HAND_GAME: "1" }),
        ...(prefundedGame && { MP_PREFUNDED_GAME: "1" }), ...(certifiedGame && { MP_CERTIFIED_GAME: "1" }),
        ...(fastDeal && { MP_FAST_DEAL: "1" }), ...releaseEnv },
      output: true, diagnostic: true, timeout: 120_000
    });
    const deployStatus = await deployment.exit;
    if (deployStatus !== 0) {
      const safeStage = /^Local deployment failed \(([A-Z0-9_]{1,64})\)\.\n$/.exec(deployment.stderr)?.[1];
      if (safeStage) setStage("LOCAL_DEPLOY/" + safeStage);
      throw new Error("Local deployment failed");
    }
    setStage("LOCAL_RELEASE_RECORD");
    const config = JSON.parse(deployment.stdout);
    const { chainId, tableAddress, deploymentBlock } = config;
    const releasePath = localReleaseRecordPath(tableAddress, releaseDirectory);
    assert.equal(await readFile(releasePath, "utf8"), deployment.stdout);
    assert.equal(config.release.checkpointSigner, issuer.address);

    const configPath = join(this.#work, "deployment.json");
    await writeFile(configPath, JSON.stringify({
      chainId, tableAddress, deploymentBlock, schemaVersion: 1, rpcUrl: rpc, admissionUrl: admission,
      ...(playerNodeShowdown && { showdownRpcUrl: rpc }),
      ...(this.#walletOnly ? {} : { oidc }), devAccounts: true
    }) + "\n");

    setStage("ADMISSION_START");
    const issuerProcess = this.#admission = this.#launch(process.execPath, ["backend/src/server.mjs"], {
      env: {
        ...(!this.#walletOnly && {
          MP_OIDC_ISSUER: oidc.issuer, MP_OIDC_AUDIENCE: "mental-poker-admission", MP_OIDC_CLIENT_ID: oidc.clientId
        }),
        MP_CHAIN_ID: String(chainId), MP_TABLE_ADDRESS: tableAddress,
        ...(process.env.COURSE_DOCKER && {MP_LOCAL_THREE_WALLETS:"1"}),
        MP_ISSUER_PRIVATE_KEY: issuer.privateKey, MP_ACCOUNT_KEY_HEX: randomBytes(32).toString("hex"),
        MP_ADMISSION_DB: join(this.#work, "admission.sqlite"),
        MP_ANVIL_RPC: rpc,
        MP_ORIGINS: new URL(app).origin, MP_PORT: new URL(admission).port,
        ...(playerNodeShowdown ? { MP_ADMISSION_ONLY: "1" }
          : releaseDirectory ? { MP_LOCAL_RELEASE_FILE: releasePath, MP_CHECKPOINT_PRIVATE_KEY: issuer.privateKey } : {})
      }
    });
    await this.#ready(issuerProcess, async () => {
      const response = await fetch(admission + "/v1/wallet/challenge", {
        method: "OPTIONS",
        headers: { Origin: new URL(app).origin, "Access-Control-Request-Method": "POST" },
        redirect: "error", signal: AbortSignal.timeout(2_000)
      });
      return response.status === 204 && response.headers.get("access-control-allow-origin") === new URL(app).origin;
    });

    const frontend = join(root, this.#walletOnly ? "frontend-next" : "frontend");
    const vite = join(frontend, "node_modules", "vite", "bin", "vite.js");
    setStage("STATIC_ARTIFACT_SYNC");
    const sync = this.#launch(process.execPath, ["scripts/sync-artifacts.mjs"], { cwd: frontend, timeout: 120_000 });
    assert.equal(await sync.exit, 0);
    setStage("STATIC_BUILD");
    const dist = join(this.#work, "dist");
    const build = this.#launch(process.execPath, [vite, "build", "--outDir", dist], {
      cwd: frontend, env: { VITE_LOCAL_POKER: process.env.COURSE_DOCKER ?? "", MP_COURSEWORK: process.env.MP_COURSEWORK ?? "", MP_DEPLOYMENT_FILE: configPath, MP_MATCH_ORIGIN: new URL(app).origin,
        ...(fastDeal && { VITE_MP_LOCAL_RAPIDSNARK: "1" }), ...releaseEnv },
      timeout: 120_000
    });
    assert.equal(await build.exit, 0);
    if (process.env.MP_COURSEWORK === "1") {
      for (const dir of ["circuits","licenses"]) await symlink(join(frontend,"public",dir),join(dist,dir),"dir");
    }
    setStage("STATIC_PREVIEW");
    const preview = fastDeal ? this.#launch(process.execPath, [
      join(root, "backend/test/native-preview.mjs"), dist,
      process.env.MP_RAPIDSNARK_EXECUTABLE ?? join(root, "release-work/local-rapidsnark/bin/mental-poker-rapidsnark"),
      join(this.#work, "native-proofs.log"), new URL(app).origin
    ], { cwd: frontend }) : this.#launch(process.execPath, [
      vite, "preview", "--host", "localhost", "--port", new URL(app).port, "--strictPort", "--outDir", dist
    ], { cwd: frontend });
    await this.#ready(preview, async () => {
      const published = await jsonAt(app + "deployment.json");
      return published.tableAddress?.toLowerCase() === tableAddress.toLowerCase()
        && published.deploymentBlock === deploymentBlock
        && published.release?.manifestSha256 === config.release.manifestSha256;
    });
    this.dist = dist;
    this.serviceExit = Promise.race([node.exit, issuerProcess.exit, preview.exit]);
    return true;
  }

  async stopAdmission() {
    assert.ok(this.#admission && !this.#admission.closed);
    this.#admission.child.kill();
    await this.#admission.exit;
    assert.ok(await endpointIsAbsent(admission), "Admission API must be offline");
  }

  nativeProofCount() {
    return readFile(join(this.#work, "native-proofs.log"), "utf8").then(
      (record) => record.split("\n").filter(Boolean).length,
      (error) => { if (error.code === "ENOENT") return 0; throw error; }
    );
  }

  stop() {
    for (const { child, closed } of this.#children) {
      if (!closed) child.kill();
    }
  }

  async close() {
    const exited = Promise.all(this.#children.map(({ exit }) => exit));
    this.stop();
    await Promise.race([exited, delay(3_000, undefined, { ref: false })]);
    for (const { child, closed } of this.#children) {
      if (!closed) child.kill("SIGKILL");
    }
    await exited;
    if (this.#work) await rm(this.#work, { recursive: true, force: true });
  }
}

export async function saveGasEvidence(rows, outputDir = demo) {
  await mkdir(outputDir, { recursive: true });
  const temp = await mkdtemp(join(outputDir, "gas."));
  try {
    const path = join(temp, "anvil-gas.ndjson");
    await writeFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    await rename(path, join(outputDir, "anvil-gas.ndjson"));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
