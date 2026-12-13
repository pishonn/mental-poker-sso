import { setTimeout as delay } from "node:timers/promises";

const addressPattern = /^0x[0-9a-f]{40}$/i;
const hashPattern = /^0x[0-9a-f]{64}$/i;
const idPattern = /^[a-z0-9_-]{1,100}$/i;
const stopped = new Set(["canceled", "failed", "expired"]);

/** OpenZeppelin Relayer 1.10 API on a separately hosted signing service. */
export async function managedSessionRelay({ env, chainId, fetchApi = fetch }) {
  const url = new URL(env.MP_MANAGED_RELAY_URL);
  const id = env.MP_MANAGED_RELAY_ID;
  const token = env.MP_MANAGED_RELAY_TOKEN;
  if (chainId !== 421614 || url.protocol !== "https:" || url.username || url.password || url.search || url.hash
      || !idPattern.test(id ?? "") || !token || /[\s\p{Cc}]/u.test(token)) throw new Error("Invalid managed relayer configuration");
  const base = url.href.replace(/\/$/, "") + `/api/v1/relayers/${id}`;
  async function request(path, post) {
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (post) {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = post.key;
    }
    const response = await fetchApi(base + path, {
      headers, method: post ? "POST" : "GET", body: post ? JSON.stringify(post.transaction) : undefined,
      redirect: "error", signal: AbortSignal.timeout(5_000)
    });
    if (!response.ok) throw new Error("Managed relayer request failed");
    const result = await response.json();
    if (result.success !== true || !result.data || Array.isArray(result.data)) throw new Error("Managed relayer response is invalid");
    return result.data;
  }

  const profile = await request("");
  if (profile.network !== "arbitrum-sepolia" || profile.network_type !== "evm" || profile.paused || profile.system_disabled
      || !addressPattern.test(profile.address ?? "")) throw new Error("Managed relayer must be enabled on Arbitrum Sepolia");
  const address = profile.address;
  const pending = new Map();

  async function send({ to, data, gasLimit, fee, key }) {
    const now = Date.now();
    for (const [pendingKey, item] of pending) if (item.expiresAt < now) pending.delete(pendingKey);
    let job = pending.get(key);
    if (!job) {
      // Keep the body stable across HTTP retries for this signed action. A lost
      // POST response can then be reconciled with the service's same key.
      job = { transaction: { to, data, value: 0, gas_limit: gasLimit, max_fee_per_gas: fee, max_priority_fee_per_gas: 0 },
        expiresAt: now + 3_600_000 };
      pending.set(key, job);
    }
    const deadline = Date.now() + 18_000;
    do {
      const result = job.id ? await request(`/transactions/${job.id}`) : await request("/transactions", { key, transaction: job.transaction });
      if (!idPattern.test(result.id ?? "") || (job.id && job.id !== result.id)
        || result.from?.toLowerCase() !== address.toLowerCase() || result.to?.toLowerCase() !== to.toLowerCase()
        || result.data?.toLowerCase() !== data.toLowerCase()) throw new Error("Managed relayer returned a different transaction");
      job.id = result.id;
      if (stopped.has(result.status)) throw new Error("Managed relayer did not send the transaction");
      if (hashPattern.test(result.hash ?? "")) {
        pending.delete(key);
        return result.hash;
      }
      await delay(700);
    } while (Date.now() < deadline);
    throw new Error("Managed relayer has not returned a transaction hash yet");
  }
  return { address, send };
}
