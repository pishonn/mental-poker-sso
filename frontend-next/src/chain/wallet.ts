// Wallet connection. Two kinds:
//   * "injected": an EIP-1193 wallet extension (window.ethereum). The page
//     asks it to switch to the deployment chain and refuses any other chain.
//   * "anvil-dev": local demo only (deployment.devAccounts, chain 31337,
//     loopback RPC). Anvil's unlocked test accounts sign through the node;
//     no private key is handled by the browser. Labelled as such in the UI.
import { getAddress, type Address, type Hex } from "viem";
import { checkChain, type SupportedChainId } from "./guard";
import { gateAllows, isCancelledBeforeSend, walletOnly, type Eip1193, type SendGate } from "./rpc";

export interface WalletSession {
  kind: "injected" | "anvil-dev";
  address: Address;
  provider: Eip1193;
  /**
   * Injected wallets only: subscribes to the extension's own account state
   * (EIP-1193 `accountsChanged` / `disconnect`). Session.setWallet installs it
   * so a switch made in the extension clears the previous account's hidden
   * cards exactly like an in-app switch. Returns an unsubscribe function.
   * The first call may invoke the listener SYNCHRONOUSLY, before returning,
   * with a change that happened while connecting (see connectInjected).
   * An event's address is only a HINT (events can be delivered late, after a
   * newer account was already read); Session never adopts it, it hides the
   * current account's view and adopts what `confirm()` returns.
   */
  watch?: (listener: (change: WalletChange) => void) => () => void;
  /**
   * Injected wallets only: the extension's active account as reported by a
   * fresh `eth_accounts` read (undefined when locked/empty/failed). This is
   * the only source an account switch is adopted from.
   */
  confirm?: () => Promise<Address | undefined>;
}

/** The extension's active account changed, or it no longer exposes one. */
export type WalletChange = { kind: "account"; address: Address } | { kind: "disconnected" };

interface Eip1193Events {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

function hasEvents(value: unknown): value is Eip1193Events {
  return typeof value === "object" && value !== null && typeof (value as { on?: unknown }).on === "function";
}

/**
 * EIP-1193 account events of an injected provider. `accountsChanged` with a
 * valid first account reports that account; an empty or malformed list
 * (locked wallet, revoked permission) and `disconnect` report "disconnected".
 * A provider without `on` yields no watcher (writes still re-check the chain;
 * the extension itself refuses a `from` it does not hold).
 */
export function watchAccounts(injected: unknown): WalletSession["watch"] {
  if (!hasEvents(injected)) return undefined;
  const events: Eip1193Events = injected;
  return (listener) => {
    const onAccounts = (accounts: unknown) => {
      let address: Address | undefined;
      try {
        address = firstAccount(accounts);
      } catch {
        address = undefined;
      }
      listener(address ? { kind: "account", address } : { kind: "disconnected" });
    };
    const onDisconnect = () => listener({ kind: "disconnected" });
    events.on("accountsChanged", onAccounts);
    events.on("disconnect", onDisconnect);
    return () => {
      events.removeListener?.("accountsChanged", onAccounts);
      events.removeListener?.("disconnect", onDisconnect);
    };
  };
}

export type WalletErrorReason = "no-wallet" | "no-account" | "wrong-chain" | "rejected" | "dev-disabled" | "cancelled";

export class WalletError extends Error {
  constructor(readonly reason: WalletErrorReason) {
    super(reason);
    this.name = "WalletError";
  }
}

export const WALLET_MESSAGES: Record<WalletErrorReason, string> = {
  "no-wallet": "브라우저 지갑(EIP-1193)을 찾지 못했습니다.",
  "no-account": "지갑에서 계정을 받지 못했습니다.",
  "wrong-chain": "지갑이 이 배포의 체인(Anvil 31337 또는 Arbitrum Sepolia 421614)에 있지 않습니다. 다른 체인에서는 아무것도 보내지 않습니다.",
  rejected: "지갑에서 요청을 거절했습니다.",
  "dev-disabled": "이 배포에서는 Anvil 테스트 계정을 사용할 수 없습니다.",
  cancelled: "화면을 떠나 지갑 연결을 멈췄습니다. 이 화면에서 다시 연결하세요."
};

/**
 * FS-08 (round-7 peer review): the wallet connection follows the screen that
 * started it. `gate` is checked before every wallet request (walletOnly also
 * checks it right before the call) and after every answer; once it is closed
 * the connection stops with WalletError("cancelled"): no further wallet
 * request (chain read, chain switch, account read) starts and no session is
 * returned, so a late eth_requestAccounts answer can never set the wallet of a
 * screen that is gone.
 */
function liveOrCancel(gate: SendGate | undefined): void {
  if (gate && !gateAllows(gate)) throw new WalletError("cancelled");
}

async function ask(provider: Eip1193, args: { method: string; params?: readonly unknown[] }, gate: SendGate | undefined): Promise<unknown> {
  liveOrCancel(gate);
  let answer: unknown;
  try {
    answer = await (gate ? provider.request(args, gate) : provider.request(args));
  } catch (error) {
    if (isCancelledBeforeSend(error)) throw new WalletError("cancelled");
    liveOrCancel(gate);
    throw error;
  }
  liveOrCancel(gate);
  return answer;
}

function firstAccount(value: unknown): Address {
  if (!Array.isArray(value) || typeof value[0] !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value[0])) {
    throw new WalletError("no-account");
  }
  return getAddress(value[0]);
}

const isCancel = (error: unknown) => error instanceof WalletError && error.reason === "cancelled";

/** `gate` (optional, FS-08): see liveOrCancel; a closed gate stops with WalletError("cancelled"). */
export async function ensureChain(provider: Eip1193, expected: SupportedChainId, trySwitch: boolean, gate?: SendGate): Promise<void> {
  const current = await ask(provider, { method: "eth_chainId" }, gate);
  if (checkChain(current, expected).ok) return;
  if (!trySwitch) throw new WalletError("wrong-chain");
  try {
    await ask(provider, { method: "wallet_switchEthereumChain", params: [{ chainId: "0x" + expected.toString(16) }] }, gate);
  } catch (error) {
    if (isCancel(error)) throw error;
    throw new WalletError("wrong-chain");
  }
  if (!checkChain(await ask(provider, { method: "eth_chainId" }, gate), expected).ok) throw new WalletError("wrong-chain");
}

/** Final eth_accounts reads tolerated while account events keep arriving. */
const CONNECT_READ_ATTEMPTS = 4;

/**
 * Connects an injected wallet without a window in which an account switch can
 * be missed (round-3 peer finding: A read, switched to B during the chain
 * prompt, session still A):
 *   1. account events are recorded from BEFORE eth_requestAccounts;
 *   2. after the chain check the active account is read again (eth_accounts),
 *      so a switch or lock during the prompts is reflected in the result; a
 *      read during which any account event arrived is discarded and repeated
 *      (at most CONNECT_READ_ATTEMPTS times, then "no-account"), so the
 *      session is the account of a read with no concurrent event;
 *   3. an event that arrives AFTER that stable read (up to the moment
 *      Session.setWallet subscribes) is replayed synchronously to the first
 *      subscriber, which is attached before the recorder is removed. The
 *      replayed address may be stale (round-5 peer finding: a late B event
 *      after a read that returned C); Session treats it only as "re-check":
 *      the view is hidden and the account comes from confirm().
 */
export async function connectInjected(injected: Eip1193 | undefined, expected: SupportedChainId, signal?: AbortSignal): Promise<WalletSession> {
  if (!injected) throw new WalletError("no-wallet");
  // FS-08 (round-7 peer review): the screen's signal. Left before the start: no request at all.
  const gate: SendGate | undefined = signal ? { signal } : undefined;
  liveOrCancel(gate);
  const provider = walletOnly(injected);
  const watch = watchAccounts(injected);
  let events = 0;
  let latest: WalletChange | undefined;
  let stopRecorder = watch?.((change) => {
    events += 1;
    latest = change;
  });
  try {
    let accounts: unknown;
    try {
      accounts = await ask(provider, { method: "eth_requestAccounts" }, gate);
    } catch (error) {
      if (isCancel(error)) throw error;
      throw new WalletError("rejected");
    }
    firstAccount(accounts); // permission granted with at least one account
    await ensureChain(provider, expected, true, gate);
    // Final read, repeated until no account event arrived while it was pending
    // (round-4 peer finding: B's event landing during a read that already
    // returned the newer C was replayed and pulled the session back to B).
    // An event that arrives DURING a read cannot be ordered against its result,
    // so that result is discarded and the account is read again.
    let seen = events;
    let address: Address | undefined;
    for (let attempt = 0; attempt < CONNECT_READ_ATTEMPTS && address === undefined; attempt++) {
      seen = events;
      let current: unknown;
      try {
        current = await ask(provider, { method: "eth_accounts" }, gate);
      } catch (error) {
        if (isCancel(error)) throw error;
        throw new WalletError("no-account");
      }
      const listed = firstAccount(current); // locked/empty -> no-account
      if (events === seen) address = listed;
    }
    // The account kept changing under every read: no stable account, no session.
    if (address === undefined) throw new WalletError("no-account");
    liveOrCancel(gate);
    if (!watch) return { kind: "injected", address, provider };
    return {
      kind: "injected",
      address,
      provider,
      confirm: () => readActiveAccount(provider),
      watch: (listener) => {
        const stop = watch(listener);
        if (stopRecorder) {
          // The real subscriber is attached first, so no event falls between.
          stopRecorder();
          stopRecorder = undefined;
          const missed = events !== seen ? latest : undefined;
          if (missed) listener(missed);
        }
        return stop;
      }
    };
  } catch (error) {
    stopRecorder?.();
    stopRecorder = undefined;
    throw error;
  }
}

/** The injected wallet's active (first) account right now; undefined if none or on error. */
export async function readActiveAccount(provider: Eip1193): Promise<Address | undefined> {
  try {
    return firstAccount(await provider.request({ method: "eth_accounts" }));
  } catch {
    return undefined;
  }
}

/** Anvil's unlocked accounts (local demo). */
export async function listDevAccounts(rpc: Eip1193, allowed: boolean, gate?: SendGate): Promise<Address[]> {
  if (!allowed) throw new WalletError("dev-disabled");
  await ensureChain(rpc, 31337, false, gate);
  const accounts = await ask(rpc, { method: "eth_accounts" }, gate);
  if (!Array.isArray(accounts)) throw new WalletError("no-account");
  return accounts.filter((a): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)).map((a) => getAddress(a));
}

export function devSession(rpc: Eip1193, address: Address): WalletSession {
  // The node signs; the send shares the read RPC's queue, so its SendGate is forwarded (FS-08).
  return { kind: "anvil-dev", address: getAddress(address), provider: walletOnly(rpc, true) };
}

/**
 * `gate` (repair_stability round 4, FS-08): for the Anvil dev account the
 * signature request shares the read RPC's queue, so it is withdrawn while
 * queued and re-checked right before the wire (rpc.ts SendGate). An injected
 * extension never receives it (walletOnly drops it); callers check their
 * screen before and after the call. A withdrawn request rethrows
 * RpcWithdrawn (nothing reached the node), any other failure is "rejected".
 */
export async function signTypedData(session: WalletSession, typedData: object, gate?: SendGate): Promise<Hex> {
  let signature: unknown;
  const args = { method: "eth_signTypedData_v4", params: [session.address, JSON.stringify(typedData)] };
  try {
    signature = await (gate ? session.provider.request(args, gate) : session.provider.request(args));
  } catch (error) {
    if (isCancelledBeforeSend(error)) throw error;
    throw new WalletError("rejected");
  }
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new WalletError("rejected");
  return signature as Hex;
}
