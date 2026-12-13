import { readBlock } from "./sepolia-release.mjs";

const SAMPLE_AGE_MS = 4 * 60 * 60_000;
const MAX_POLL_GAP_MS = 45_000;
const MAX_SAMPLES = 32;
const HASH = /^0x[0-9a-f]{64}$/;

function recentSamples(samples, now) {
  if (!Array.isArray(samples)) return [];
  return samples.filter((sample) => sample && Number.isSafeInteger(sample.block) && sample.block >= 0 && HASH.test(sample.hash) &&
    Number.isSafeInteger(sample.observedAt) && sample.observedAt >= now - SAMPLE_AGE_MS && sample.observedAt <= now &&
    Number.isSafeInteger(sample.duration) && sample.duration >= 0 && sample.duration <= SAMPLE_AGE_MS).slice(-MAX_SAMPLES);
}

export function createSepoliaFundingTiming(saved, now = Date.now()) {
  let samples = recentSamples(saved?.chainId === 421614 ? saved.samples : undefined, now);
  let previous;
  let lastPoll;

  return {
    async observe(provider, safe, observedAt) {
      samples = recentSamples(samples, observedAt);
      const reference = previous ?? samples.at(-1);
      if (reference && (safe.number < reference.block ||
          (safe.number === reference.block && safe.hash !== reference.hash) ||
          (safe.number > reference.block && (await readBlock(provider, reference.block)).hash !== reference.hash))) {
        samples = [];
        previous = undefined;
      }

      // A continuous poll gives a bound on when this block entered `safe`.
      // The first read after startup or an outage establishes a baseline.
      if (previous && safe.number > previous.block && observedAt >= lastPoll && observedAt - lastPoll <= MAX_POLL_GAP_MS) {
        const duration = observedAt - safe.timestamp * 1000;
        if (duration >= 0 && duration <= SAMPLE_AGE_MS) {
          samples = [...samples, { block: safe.number, hash: safe.hash, observedAt, duration }].slice(-MAX_SAMPLES);
        }
      }
      previous = { block: safe.number, hash: safe.hash };
      lastPoll = observedAt;
      return { chainId: 421614, updatedAt: observedAt, samples };
    },
    disconnected() { previous = lastPoll = undefined; }
  };
}
