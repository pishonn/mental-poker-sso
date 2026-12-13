// FS-13 (repair_stability round-5 peer review): guarded Chromium download for
// the browser gates (`e2e:smoke`, backend live runs).
//
// GHSA-7mvr-c777-76hp: Playwright before 1.55.1 sets
// `rejectUnauthorized = false` on its browser download whenever an HTTPS proxy
// is configured (playwright-core lib/utils/network.js, proxy branch), and the
// downloader checks only the response length. Behind a proxy the Chromium
// archive is therefore fetched WITHOUT TLS certificate verification. Without a
// proxy the request keeps Node's default verification, i.e. the behaviour of
// the patched release.
//
// repair_stability round 8: package.json pins the patched 1.55.1 (the lock file
// is regenerated from the registry by the dependency stage, never with an
// invented integrity). This script stays the ONLY documented install path and
// keeps the version check: should an unpatched Playwright be installed
// (stale node_modules), it refuses to start the download while any proxy
// variable is set, so the unverified branch can never run.
//
//   node scripts/install-browsers.mjs            install Chromium (network)
//   node scripts/install-browsers.mjs --dry-run  print the decision only
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ADVISORY = "GHSA-7mvr-c777-76hp";
export const PATCHED_PLAYWRIGHT = "1.55.1";

const semver = (v) =>
  String(v)
    .split(/[.+-]/)
    .slice(0, 3)
    .map((x) => Number.parseInt(x, 10));

/** True when version `v` is at least `min` (major.minor.patch). */
export function atLeast(v, min) {
  const [a, b] = [semver(v), semver(min)];
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(a[i])) return false;
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/**
 * Names of the set proxy variables in `env`: every `*proxy` / `*_proxy`
 * name in any case (HTTPS_PROXY, https_proxy, ALL_PROXY, npm_config_proxy,
 * npm_config_https_proxy, …), except the NO_PROXY exclusion lists. Broader
 * than Playwright's own lookup on purpose (fail closed).
 */
export function proxyVariables(env) {
  return Object.keys(env)
    .filter((name) => /(^|_)proxy$/i.test(name) && !/(^|_)no_proxy$/i.test(name))
    .filter((name) => typeof env[name] === "string" && env[name].trim() !== "")
    .sort();
}

/**
 * { allowed: true, patched } or { allowed: false, variables } for the
 * installed Playwright `version` under `env`.
 */
export function installDecision(version, env) {
  if (atLeast(version, PATCHED_PLAYWRIGHT)) return { allowed: true, patched: true };
  const variables = proxyVariables(env);
  if (variables.length > 0) return { allowed: false, variables };
  return { allowed: true, patched: false };
}

// ---- repair_stability round 7 (round-6 peer review, FS-13) --------------------
//
// Refusing proxies alone still let two other configurations through, since the
// whole environment was handed to the installer:
//   * NODE_TLS_REJECT_UNAUTHORIZED=0 (Node disables certificate verification
//     for every TLS connection of the process);
//   * a download mirror override (PLAYWRIGHT_DOWNLOAD_HOST,
//     PLAYWRIGHT_<BROWSER>_DOWNLOAD_HOST, also read as npm_config_… and
//     npm_package_config_… by playwright-core lib/utils/env.js getFromENV)
//     with a non-HTTPS URL: the archive then has no transport protection at all
//     (the downloader checks only its length).
// Both are refused for EVERY Playwright version (the patched release reads the
// same variables). The installer also receives an explicit environment without
// NODE_OPTIONS (no preloaded module can change TLS settings in the child) and
// without NODE_TLS_REJECT_UNAUTHORIZED.

/** Names (any case) the installed downloader reads as a mirror override. */
const MIRROR_VARIABLE = /^(npm_config_|npm_package_config_)?playwright_((chromium|firefox|webkit)_)?download_host$/i;
/** playwright-core's own test hook that rewrites the CDN mirrors (registry/index.js). */
const CDN_TEST_HOOK = /^(npm_config_|npm_package_config_)?pw_test_cdn_that_should_work$/i;
const TLS_SWITCH = /^node_tls_reject_unauthorized$/i;

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/**
 * Reasons this environment must not run the installer, for any Playwright
 * version: [] when none. Each entry names the variable (never its value, which
 * may carry credentials).
 */
export function environmentRefusals(env) {
  const reasons = [];
  for (const name of Object.keys(env).sort()) {
    const value = env[name];
    if (typeof value !== "string") continue;
    if (TLS_SWITCH.test(name) && value !== "1") reasons.push(`${name} (TLS certificate verification must stay on)`);
    else if (MIRROR_VARIABLE.test(name) && value.trim() !== "" && !httpsUrl(value.trim())) {
      reasons.push(`${name} (download mirror must be an https:// URL without credentials)`);
    } else if (CDN_TEST_HOOK.test(name) && value !== "") reasons.push(`${name} (Playwright test hook rewrites the download mirrors)`);
  }
  return reasons;
}

/** The environment handed to the installer: `env` without NODE_OPTIONS and the TLS switch. */
export function installerEnv(env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (/^node_options$/i.test(name) || TLS_SWITCH.test(name)) continue;
    out[name] = value;
  }
  return out;
}

// ---- repair_stability round 8 (round-7 peer review, FS-13) --------------------
//
// The downloader follows any 3xx Location, also to plain http:, so an allowed
// https:// mirror (or the CDN) could still move the archive off TLS. The
// installer is therefore started with scripts/https-only.cjs preloaded, which
// makes http.request/http.get throw in the installer and in its forked download
// worker (fork inherits execArgv). HTTPS requests are unaffected.

/** Absolute path of the plaintext-HTTP refusal preload. */
export const HTTPS_ONLY_PRELOAD = fileURLToPath(new URL("./https-only.cjs", import.meta.url));

/** Node arguments of the installer run: the preload first, then the Playwright CLI. */
export function installerArgs(cli) {
  return ["--require", HTTPS_ONLY_PRELOAD, cli, "install", "chromium"];
}

export function environmentRefusalText(reasons) {
  return `install-browsers: refused before any download. Unsafe download configuration: ${reasons.join("; ")}.`;
}

export function refusalText(version, variables) {
  return (
    `install-browsers: refused. Playwright ${version} (< ${PATCHED_PLAYWRIGHT}, ${ADVISORY}) downloads browsers ` +
    `without TLS certificate verification when a proxy is configured; set: ${variables.join(", ")}. ` +
    `Unset them and retry, or upgrade @playwright/test to >= ${PATCHED_PLAYWRIGHT} together with package-lock.json.`
  );
}

function installedVersion() {
  const path = fileURLToPath(new URL("../node_modules/playwright-core/package.json", import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")).version;
}

function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const version = installedVersion();
  const unsafe = environmentRefusals(process.env);
  if (unsafe.length > 0) {
    console.error(environmentRefusalText(unsafe));
    return 1;
  }
  const decision = installDecision(version, process.env);
  if (!decision.allowed) {
    console.error(refusalText(version, decision.variables));
    return 1;
  }
  if (!decision.patched) {
    console.error(
      `install-browsers: Playwright ${version} is below ${PATCHED_PLAYWRIGHT} (${ADVISORY}); no proxy is set, so the download keeps TLS verification.`
    );
  }
  if (dryRun) {
    console.log(`install-browsers: dry run, would install chromium with Playwright ${version} (plaintext HTTP refused by preload)`);
    return 0;
  }
  const cli = fileURLToPath(new URL("../node_modules/playwright-core/cli.js", import.meta.url));
  const run = spawnSync(process.execPath, installerArgs(cli), { stdio: "inherit", env: installerEnv(process.env) });
  return run.status ?? 1;
}

const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();
if (invokedDirectly) process.exitCode = main(process.argv.slice(2));
