import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import {
  adoptLocalRelease,
  assertReleaseProfile,
  localReleaseRecordName,
  parseLocalReleaseRecord,
  wantsLocalRelease,
  connectOrigins,
  deploymentJson,
  parseDeployment,
  SOLO_SETUP,
  resolveMatchOrigin,
  widenConnectSrc,
  type Deployment,
  type PinProfile
} from "./src/config/deployment";
import { LOCAL_MATCH_ORIGIN } from "./scripts/match-origin.mjs";
import { PREVIEW_POLICY, SERVER_POLICY } from "./scripts/server-policy.mjs";

// circomlibjs re-exports EdDSA/Pedersen helpers whose Node-oriented hash
// packages are never used by this app. In the browser build they are replaced
// by a stub that throws if called; Node tests load circomlibjs unmodified.
const unusedHash = fileURLToPath(new URL("./src/vendor/unused-hash.ts", import.meta.url));
const testing = Boolean(process.env.VITEST);

// Optional deployment (docs/frontend/INTEGRATION.md). Validated fail-closed
// with the same parser the browser uses: only chains 31337/421614, http only
// on loopback, no credentials. Without it the bundle shows the crypto
// self-test only and the CSP stays `connect-src 'self'`.
const deploymentFile = testing ? undefined : process.env.MP_DEPLOYMENT_FILE;
// Runner compatibility v1.1: an Anvil configuration without setup/proof/release
// adopts the public record backend/src/deploy-local.mjs wrote for the same
// table (adoptLocalRelease). MP_LOCAL_RELEASE_DIR only relocates that public
// directory (tests); a missing record keeps the previous read-only behaviour.
const releaseDir = resolve(
  process.env.MP_LOCAL_RELEASE_DIR ?? fileURLToPath(new URL("../backend/.demo/local-release/", import.meta.url))
);
// The applicability check comes first: a configuration with an explicit
// setup/proof/release, or any non-Anvil chain, never opens the record file, so
// a damaged or foreign record cannot break (or influence) such a build.
function readLocalReleaseRecord(config: unknown): unknown {
  if (!wantsLocalRelease(config)) return undefined;
  const name = localReleaseRecordName(config.tableAddress);
  if (!name || !existsSync(join(releaseDir, name))) return undefined;
  return parseLocalReleaseRecord(readFileSync(join(releaseDir, name), "utf8"));
}
const deploymentBytes = deploymentFile ? readFileSync(resolve(deploymentFile)) : undefined;
const deploymentConfig: unknown = deploymentBytes ? JSON.parse(deploymentBytes.toString("utf8")) : undefined;
const deploymentInput: unknown =
  deploymentConfig === undefined ? undefined : adoptLocalRelease(deploymentConfig, readLocalReleaseRecord(deploymentConfig));
const deployment: Deployment | undefined = deploymentInput === undefined ? undefined : parseDeployment(deploymentInput);
if (deployment?.release?.checkpointMode) {
  const profile = deployment.setup === SOLO_SETUP ? "solo-demo" : "submission";
  if (!deploymentBytes || process.env.MP_SETUP_PROFILE !== profile ||
      createHash("sha256").update(deploymentBytes).digest("hex") !== process.env.MP_APPROVED_DEPLOYMENT_SHA256) {
    throw new Error("Playable Sepolia build requires the approved deployment SHA-256 and " + profile + " profile");
  }
}
if (deploymentInput !== deploymentConfig) process.stderr.write("mental-poker: adopted the local release record of this table\n");
// FS-29: the deployment's setup label and release manifest must be this
// build's circuit pin (written by scripts/sync-artifacts.mjs), and a
// non-Anvil deployment can never be built on a DEV ONLY pin.
if (deployment) {
  const pin = JSON.parse(readFileSync(new URL("./src/generated/circuit-pin.json", import.meta.url), "utf8")) as PinProfile;
  assertReleaseProfile(deployment, pin);
}
// FS-12: the dedicated match origin is pinned into the bundle. Anvil builds
// default to the demo realm's origin; every other chain must name it.
const matchOrigin: string | undefined = deployment
  ? resolveMatchOrigin(process.env.MP_MATCH_ORIGIN, deployment, LOCAL_MATCH_ORIGIN)
  : undefined;

function deploymentPlugin(d: Deployment | undefined): Plugin {
  return {
    name: "mental-poker-deployment",
    transformIndexHtml(html) {
      return d ? widenConnectSrc(html, connectOrigins(d)) : html;
    },
    generateBundle() {
      // Published next to index.html so anyone holding the CID can see which
      // table, chain and endpoints the bundle talks to.
      if (d) this.emitFile({ type: "asset", fileName: "deployment.json", source: deploymentJson(d) });
    }
  };
}

export default defineConfig({
  base: "./",
  // FS-13/FS-20 (scripts/server-policy.mjs): loopback dev server, no CORS for
  // other origins, anti-framing response headers. CLI flags (--host, --port)
  // used by the e2e config and the managed local demo still take precedence.
  server: { ...SERVER_POLICY, headers: { ...SERVER_POLICY.headers } },
  preview: { ...PREVIEW_POLICY, headers: { ...PREVIEW_POLICY.headers } },
  build: {
    copyPublicDir: process.env.MP_COURSEWORK !== "1",
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 4096
  },
  plugins: testing ? [] : [deploymentPlugin(deployment)],
  worker: { format: "es" },
  resolve: testing ? {} : { alias: { "blake-hash": unusedHash, blake2b: unusedHash } },
  define: testing
    ? {}
    : {
        "process.browser": "true",
        "process.env.NODE_DEBUG": "false",
        global: "globalThis",
        // A JSON string literal (or null); parsed again by parseDeployment at start-up.
        __MP_DEPLOYMENT__: JSON.stringify(deployment ? deploymentJson(deployment) : null),
        __MP_MATCH_ORIGIN__: JSON.stringify(matchOrigin ?? null)
      },
  test: {
    // GHSA-9crc-q9x8-hgqq (vitest < 2.1.9): the API server is never started
    // (test/dependencies.test.ts); upgrade with the lock file when online.
    api: false,
    environment: "node",
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    pool: "forks",
    poolOptions: { forks: { execArgv: ["--max-old-space-size=8192"] } },
    testTimeout: 120_000,
    hookTimeout: 600_000,
    teardownTimeout: 30_000
  }
});
