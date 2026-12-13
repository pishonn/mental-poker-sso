// FS-13 (repair_stability round 8, round-7 peer review): preloaded into the
// Playwright browser installer by scripts/install-browsers.mjs
// (`node --require <this file> cli.js install chromium`).
//
// playwright-core's downloader follows every 3xx `Location`, including one
// that points to plain `http:` (lib/utils/network.js httpRequest, redirect
// branch). An allowed https:// mirror, or the vendor CDN itself, could thus
// redirect the Chromium archive to an unprotected connection, and the
// downloader checks only the archive's length. Every browser download is
// HTTPS, so this preload makes the installer process refuse plaintext HTTP
// outright: `http.request` / `http.get` throw before any socket is opened.
//
// The download itself runs in a child started with child_process.fork, which
// inherits process.execArgv (the `--require` of this file), so the child is
// covered as well. HTTPS (`https.request`) does not go through these functions
// and is unaffected. Fail closed: the download aborts with this message.
"use strict";

const http = require("node:http");

const MESSAGE = "install-browsers: plaintext HTTP refused; browser downloads must stay on https:// (redirect or mirror to http: blocked)";

function refuse() {
  throw new Error(MESSAGE);
}

Object.defineProperty(http, "request", { value: refuse, writable: false, configurable: false, enumerable: true });
Object.defineProperty(http, "get", { value: refuse, writable: false, configurable: false, enumerable: true });

module.exports = { MESSAGE };
