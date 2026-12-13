import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const sampleIntervalMs = 200;
const circuitNames = { 1: "keyOwnership", 2: "shuffle", 3: "decryptShare" };

export function makeProofTimings() {
  const byWallet = new Map();
  return {
    record(wallet, { digest, circuit, prove }) {
      if (!/^[0-9a-f]{64}$/.test(digest) || !Object.values(circuitNames).includes(circuit) ||
          !Number.isSafeInteger(prove) || prove < 0) return;
      const samples = byWallet.get(wallet.toLowerCase()) ?? new Map();
      samples.set(digest, { circuit, prove });
      byWallet.set(wallet.toLowerCase(), samples);
    },
    acceptedMs(proofs) {
      let total = 0;
      const seen = new Set();
      for (const { args: { actor, circuitId, proof } } of proofs) {
        const digest = createHash("sha256").update(Buffer.from(proof.slice(2), "hex")).digest("hex");
        assert.ok(!seen.has(digest), "Duplicate accepted proof digest");
        seen.add(digest);
        const sample = byWallet.get(actor.toLowerCase())?.get(digest);
        if (!sample) return null;
        assert.equal(sample.circuit, circuitNames[circuitId]);
        total += sample.prove;
      }
      assert.ok(total > 0);
      return total;
    }
  };
}

export async function measurePreflopRendererRss(browser, play) {
  const cdp = await browser.newBrowserCDPSession();
  const stop = new AbortController();
  let peakBytes = 0;
  let samples = 0;
  const sampler = (async () => {
    while (!stop.signal.aborted) {
      try {
        const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
        const pids = [...new Set(processInfo.filter(({ type, id }) => type === "renderer" && id > 0)
          .map(({ id }) => id))];
        if (pids.length > 0) {
          const { stdout } = await run("ps", ["-o", "pid=", "-o", "rss=", "-p", pids.join(",")], { timeout: 2_000 });
          const rows = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
          if (rows.length === pids.length && rows.every(([pid, rss]) => pids.includes(pid) && rss > 0)) {
            peakBytes = Math.max(peakBytes, rows.reduce((sum, [, rss]) => sum + rss * 1024, 0));
            samples++;
          }
        }
      } catch {
        // A renderer may disappear between CDP and ps. Require a complete sample below.
      }
      await delay(sampleIntervalMs, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  try {
    await play();
  } finally {
    stop.abort();
    await sampler;
    await cdp.detach().catch(() => {});
  }
  assert.ok(samples > 0, "No Chromium renderer RSS samples collected");
  return {
    peakBytes, samples,
    method: "Peak summed Chromium renderer RSS via browser CDP SystemInfo.getProcessInfo and OS ps (KiB to bytes), sampled every ~200 ms during key registration, shuffle and hole-share duties"
  };
}
