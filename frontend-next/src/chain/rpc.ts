// Minimal EIP-1193 providers: a JSON-RPC-over-HTTP provider for the configured
// RPC endpoint (reads, and Anvil's unlocked dev accounts in the local demo),
// and a guard around an injected wallet. Errors keep the JSON-RPC
// `{code, message, data}` shape so reverts.ts can find raw revert bytes.
export interface Eip1193 {
  /**
   * `options` is this app's extension (round-2 review, FS-08/FS-11); it is
   * never forwarded to an injected wallet (walletOnly drops it). Providers that
   * queue requests (httpProvider) honour it; others may ignore it.
   */
  request(args: { method: string; params?: readonly unknown[] }, options?: SendGate): Promise<unknown>;
}

/**
 * FS-08/FS-11 (round-2 review): conditions a request must still meet when it
 * actually goes on the wire. A request queued behind the concurrency cap may
 * wait for a slot long after its caller's checks ran (screen left, showdown
 * checkpoint expired), so the provider evaluates them again AFTER acquiring
 * the slot and immediately before fetch:
 *   * `signal` aborted while queued: the request leaves the queue at once;
 *   * `signal` aborted or `ready()` false when the slot is acquired: nothing
 *     is sent.
 * Both reject with RpcError(RPC_CANCELLED), which guarantees that NO byte of
 * this request reached the endpoint. A request already on the wire is not
 * aborted by `signal` (its own deadline still applies): its outcome is needed
 * to resolve a possibly broadcast transaction.
 */
export interface SendGate {
  signal?: AbortSignal;
  ready?: () => boolean;
  /**
   * repair_stability round 10 (round-9 peer review, FS-08): an asynchronous
   * last check run by a queueing provider (httpProvider) AFTER the slot is
   * held and the synchronous `ready()` passed, immediately before fetch. Used
   * for the injected extension's active account: a request that waited for a
   * slot after its caller read the account must not carry the previous
   * account's calldata to the node once the extension switched (its
   * accountsChanged event still late). It is bounded by the provider's own
   * request deadline; false, a throw or the deadline withdraw the request
   * (RpcWithdrawn, nothing sent), and `signal`/`ready()` are evaluated once
   * more after it. Nothing awaits between that final evaluation and fetch.
   * Round 11 (round-10 peer review): an abort of `signal` while it is pending
   * withdraws the request at once and releases the slot; its late answer is
   * discarded. Must not use the same queueing provider (it runs while a slot is held).
   * Providers without a queue (walletOnly) ignore it.
   */
  confirm?: () => Promise<boolean>;
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * FS-10: limits of the read RPC. A request that gets no complete answer within
 * `timeoutMs` is aborted and rejects with RPC_TIMEOUT (it never hangs a
 * refresh or a write). At most `maxConcurrent` requests are on the wire; the
 * rest wait in FIFO order, so a slow node cannot accumulate unbounded
 * outstanding requests from overlapping screens.
 */
export interface RpcLimits {
  timeoutMs: number;
  maxConcurrent: number;
}

export const DEFAULT_RPC_LIMITS: RpcLimits = { timeoutMs: 30_000, maxConcurrent: 6 };
/** Code of an RpcError raised by this provider's own deadline (not by the node). */
export const RPC_TIMEOUT = -32098;
/** Code of an RpcError raised when the endpoint could not be reached at all. */
export const RPC_UNREACHABLE = -32603;
/** Code of an RpcError for a request withdrawn BEFORE it was sent (SendGate); nothing reached the endpoint. */
export const RPC_CANCELLED = -32097;

/**
 * Raised only by this module's own queue, never built from a node's answer: a
 * node that replies with error code -32097 yields a plain RpcError, so it can
 * never make a possibly broadcast transaction look "not sent".
 */
export class RpcWithdrawn extends RpcError {
  constructor() {
    super(RPC_CANCELLED, "RPC request withdrawn before sending");
    this.name = "RpcWithdrawn";
  }
}

export function isCancelledBeforeSend(error: unknown): boolean {
  return error instanceof RpcWithdrawn;
}

const cancelledBeforeSend = () => new RpcWithdrawn();

/** Transport-level failure (deadline, unreachable, malformed body): retry, never a verdict about the chain. */
export function isTransportError(error: unknown): boolean {
  return error instanceof RpcError && (error.code === RPC_TIMEOUT || error.code === RPC_UNREACHABLE || error.code === -32700);
}

export function httpProvider(
  url: string,
  fetchFn: FetchLike = (i, init) => globalThis.fetch(i, init),
  limits: Partial<RpcLimits> = {}
): Eip1193 {
  const { timeoutMs, maxConcurrent } = { ...DEFAULT_RPC_LIMITS, ...limits };
  if (!(timeoutMs > 0) || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new RangeError("Invalid RPC limits");
  let id = 0;
  let active = 0;
  const waiting: (() => void)[] = [];
  const acquire = async (signal?: AbortSignal) => {
    if (signal?.aborted) throw cancelledBeforeSend();
    if (active < maxConcurrent) {
      active++;
      return;
    }
    // The releasing request hands its slot over directly (active stays the same).
    // An abort while queued removes the waiter without taking a slot.
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const at = waiting.indexOf(grant);
        if (at >= 0) waiting.splice(at, 1);
        reject(cancelledBeforeSend());
      };
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      waiting.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  async function exchange(method: string, params: readonly unknown[] | undefined, signal: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: params ?? [] }),
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal
      });
    } catch {
      if (signal.aborted) throw new RpcError(RPC_TIMEOUT, "RPC request timed out");
      throw new RpcError(RPC_UNREACHABLE, "RPC endpoint unreachable");
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      if (signal.aborted) throw new RpcError(RPC_TIMEOUT, "RPC request timed out");
      throw new RpcError(-32700, "RPC returned non-JSON");
    }
    if (typeof body !== "object" || body === null) throw new RpcError(-32700, "RPC returned a malformed body");
    const b = body as { result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } };
    if (b.error) {
      const code = typeof b.error.code === "number" ? b.error.code : -32603;
      // The node's message is not shown to users (reverts.ts never reads it).
      throw new RpcError(code, "RPC error", b.error.data);
    }
    if (!("result" in b)) throw new RpcError(-32700, "RPC returned no result");
    return b.result;
  }

  return {
    async request({ method, params }, gate = {}) {
      await acquire(gate.signal);
      // Slot held: the caller's conditions are evaluated again right before the wire.
      if (!gateAllows(gate)) {
        release();
        throw cancelledBeforeSend();
      }
      if (gate.confirm) {
        // Round 10 (FS-08): the asynchronous last check, slot still held and
        // bounded by this provider's deadline; then the synchronous conditions
        // once more (e.g. a showdown checkpoint that expired meanwhile).
        // Round 11 (round-10 peer review, FS-08): an abort of `signal` while
        // the check is pending withdraws the request at once and hands the slot
        // back; the late answer of the check is discarded. Otherwise a screen
        // that was left would keep a shared slot until the wallet answered or
        // the deadline passed, stalling the next screen's reads.
        let confirmed = false;
        let wait: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        try {
          confirmed =
            (await Promise.race([
              gate.confirm(),
              new Promise<boolean>((resolve) => {
                wait = setTimeout(() => resolve(false), timeoutMs);
              }),
              new Promise<boolean>((resolve) => {
                if (!gate.signal) return;
                if (gate.signal.aborted) return resolve(false);
                onAbort = () => resolve(false);
                gate.signal.addEventListener("abort", onAbort, { once: true });
              })
            ])) === true;
        } catch {
          confirmed = false;
        } finally {
          clearTimeout(wait);
          if (onAbort) gate.signal?.removeEventListener("abort", onAbort);
        }
        if (!confirmed || !gateAllows(gate)) {
          release();
          throw cancelledBeforeSend();
        }
      }
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The deadline also covers a fetch implementation that ignores the signal.
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new RpcError(RPC_TIMEOUT, "RPC request timed out"));
        }, timeoutMs);
      });
      try {
        return await Promise.race([exchange(method, params, controller.signal), deadline]);
      } finally {
        clearTimeout(timer);
        release();
      }
    }
  };
}

/** Methods a page may send to the wallet; everything else goes to the read RPC. */
const WALLET_METHODS = new Set([
  "eth_requestAccounts",
  "eth_accounts",
  "eth_chainId",
  "eth_sendTransaction",
  "eth_signTypedData_v4",
  "eth_getTransactionCount",
  "wallet_switchEthereumChain"
]);

/**
 * `forwardGate`: pass the SendGate on to `provider`. Only for this app's own
 * providers (the Anvil dev-account RPC shares the read RPC's queue, so its
 * eth_sendTransaction must be re-checked when it gets a slot). An injected
 * extension never receives the extra argument.
 *
 * repair_stability round 8 (round-7 peer review, FS-08): the gate is evaluated
 * synchronously right before the provider is called, for BOTH kinds. An
 * injected extension has no queue of ours, so this is the last moment the
 * caller's conditions (screen still shown, session current, showdown
 * checkpoint still valid) can stop the request; refused requests reject with
 * RpcWithdrawn and nothing reached the wallet.
 */
export function walletOnly(provider: Eip1193, forwardGate = false): Eip1193 {
  return {
    request(args, gate) {
      if (!WALLET_METHODS.has(args.method)) return Promise.reject(new RpcError(4200, "Method not allowed for the wallet"));
      if (gate && !gateAllows(gate)) return Promise.reject(cancelledBeforeSend());
      return forwardGate && gate ? provider.request(args, gate) : provider.request(args);
    }
  };
}

/** The SendGate's conditions right now (a throwing `ready` counts as closed). */
export function gateAllows(gate: SendGate): boolean {
  try {
    return gate.signal?.aborted !== true && (gate.ready ? gate.ready() === true : true);
  } catch {
    return false;
  }
}

export function isEip1193(value: unknown): value is Eip1193 {
  return typeof value === "object" && value !== null && typeof (value as { request?: unknown }).request === "function";
}
