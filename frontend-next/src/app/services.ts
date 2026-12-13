// Long-lived per-page services and the in-memory session (OIDC token, wallet).
// Nothing here is persisted: a reload logs the user out of Keycloak in this
// tab and forgets the wallet choice; the per-match ElGamal key lives in the
// encrypted vault (secrets/vault.ts).
import type { Deployment } from "../config/deployment";
import type { OidcSession } from "../auth/oidc";
import type { Eip1193 } from "../chain/rpc";
import type { TableReader, WriteDeps } from "../chain/tableClient";
import type { WalletChange, WalletSession } from "../chain/wallet";
import type { Address } from "viem";
import type { ProtocolMath } from "../crypto/protocol";
import type { AuditResult, ManifestSummary, ProofResult, ProveStatement, Stage } from "../prover/messages";
import type { CircuitName } from "../crypto/spec";
import type { SecretVault } from "../secrets/vault";
import type { ShowdownAuthority } from "../chain/checkpoint";
import type { Hex } from "viem";
import type { OriginIsolation } from "./originIsolation";

/** FS-08/FS-11: a screen's abort signal reaches every Worker request it starts. */
export interface ProverRequestOptions {
  onStage?: (stage: Stage) => void;
  signal?: AbortSignal;
}

export interface ProverPort {
  fork?(): ProverPort;
  prove(statement: ProveStatement, options?: ProverRequestOptions): Promise<ProofResult>;
  proveShares?(statements: readonly Extract<ProveStatement, { circuit: "decryptShare" }>[],
    options?: ProverRequestOptions): Promise<ProofResult[]>;
  audit(circuit: CircuitName, expected: string[], logged: string[], calldata: string, options?: ProverRequestOptions): Promise<AuditResult>;
  /** Worker-verified manifest (ProverClient.manifest); deposits are refused without it (FS-02). */
  manifest?(options?: ProverRequestOptions): Promise<ManifestSummary>;
  cancel(): void;
}

export interface AppServices {
  deployment: Deployment;
  reader: TableReader;
  rpc: Eip1193;
  injected?: Eip1193;
  prover: ProverPort;
  math: () => Promise<ProtocolMath>;
  vault: () => Promise<SecretVault>;
  login: (signal?: AbortSignal) => Promise<OidcSession>;
  /**
   * Showdown checkpoint authority for (match, wallet) (chain/checkpoint.ts);
   * undefined when no authenticated state source is configured, which blocks reveals.
   */
  showdown?: (matchId: Hex, actor: Address) => ShowdownAuthority | undefined;
  /**
   * FS-12: whether this document owns its origin. Absent means isolated (unit
   * tests); main.ts always sets it from the real location.
   */
  isolation?: OriginIsolation;
  /**
   * FS-09: deadline (ms) for each vault operation of a screen (open, probe,
   * key read, erase). Absent: VAULT_DEADLINE_MS. Tests set a short value.
   */
  vaultDeadlineMs?: number;
}

export class Session {
  oidc?: OidcSession;
  wallet?: WalletSession;
  /**
   * True while an injected wallet reported an account event and its active
   * account is being re-read; `wallet` is undefined meanwhile, so nothing of
   * any account is shown or sent.
   */
  walletPending = false;
  readonly #listeners = new Set<() => void>();
  #unwatch?: () => void;
  /** Identifies the followed injected connection; replaced by every setWallet. */
  #source?: object;
  /** Bumped by every account event; only the newest confirmation may apply. */
  #epoch = 0;

  /**
   * Replaces the wallet and notifies listeners. For an injected wallet it
   * follows the extension's own account events, but an event's address is
   * never adopted (round-5 peer finding: a late `accountsChanged` for a
   * previous seat B, delivered after `eth_accounts` already returned C, showed
   * B's seat and hand). Instead:
   *   * every account event, including one naming the shown account (round-6
   *     peer finding), hides the view at once (wallet undefined,
   *     walletPending), every listener clears and writes are held;
   *   * every account event starts a fresh `eth_accounts` read (confirm());
   *     only the read started after the NEWEST event applies, and its account
   *     always becomes a NEW WalletSession object (in-flight submits comparing
   *     identity drop their result);
   *   * locked/disconnected, an empty read or a failed read clears the session.
   */
  setWallet(wallet: WalletSession | undefined): void {
    this.#unwatch?.();
    this.#unwatch = undefined;
    const source = {};
    this.#source = source;
    this.wallet = wallet;
    this.walletPending = false;
    if (wallet?.watch) {
      const stop = wallet.watch((change) => this.#onWalletEvent(source, wallet, change));
      // A change missed while connecting is replayed synchronously inside
      // watch(). A disconnect there already called setWallet(undefined).
      if (this.#source !== source) {
        stop();
        return;
      }
      this.#unwatch = stop;
    }
    this.changed();
  }

  #onWalletEvent(source: object, base: WalletSession, change: WalletChange): void {
    if (this.#source !== source) return;
    const epoch = ++this.#epoch;
    if (change.kind === "disconnected" || !base.confirm) {
      this.setWallet(undefined);
      return;
    }
    // Round-6 peer finding: even an event naming the SHOWN account proves
    // nothing (the extension may already be on a non-participant C and deliver
    // a late `accountsChanged([A])`). So EVERY account event hides the view at
    // once and holds writes (writeDeps' current() fails while wallet is
    // undefined) until eth_accounts is re-read.
    const wasShown = this.wallet !== undefined || !this.walletPending;
    this.wallet = undefined;
    this.walletPending = true;
    if (wasShown) this.changed();
    void base.confirm().then(
      (address) => this.#applyConfirmed(source, epoch, base, address),
      () => this.#applyConfirmed(source, epoch, base, undefined)
    );
  }

  #applyConfirmed(source: object, epoch: number, base: WalletSession, address: Address | undefined): void {
    // A newer event (or another wallet) superseded this read.
    if (this.#source !== source || this.#epoch !== epoch) return;
    if (address === undefined) {
      this.setWallet(undefined);
      return;
    }
    // Always a NEW session object, even for the previously shown address: a
    // write prepared before the event compares identity and is dropped.
    this.walletPending = false;
    this.wallet = { ...base, address };
    this.changed();
  }

  /**
   * Write dependencies bound to `wallet`: the send is abandoned (status
   * "stale-wallet") once this session no longer holds that exact wallet
   * object, or `still()` turns false. Injected wallets additionally confirm
   * the extension's active account before the calldata reaches any RPC and
   * again right before the send.
   */
  writeDeps(reader: TableReader, wallet: WalletSession, still: () => boolean = () => true, signal?: AbortSignal): WriteDeps {
    return {
      reader,
      wallet: wallet.provider,
      from: wallet.address,
      current: () => this.wallet === wallet && still(),
      confirmActiveAccount: wallet.kind === "injected",
      // FS-08: the screen's lifetime; withdraws requests still queued for an RPC slot.
      ...(signal ? { signal } : {})
    };
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  changed(): void {
    for (const l of this.#listeners) l();
  }
}

/**
 * Lazily created once and shared. A failure is not cached (the next call tries
 * again). FS-09 (round-2 review): with `settleWithinMs`, an attempt that has
 * neither resolved nor rejected by then is dropped as well — a hung IndexedDB
 * open used to stay cached forever, so storage that recovered was never used
 * until a reload. The caller of the hung attempt is released by its own
 * deadline (table.ts withDeadline); a late success of the dropped attempt is
 * discarded, the next call opens afresh.
 */
export function once<T>(factory: () => Promise<T>, settleWithinMs?: number): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => {
    if (value) return value;
    let settled = false;
    const attempt: Promise<T> = factory().then(
      (result) => {
        settled = true;
        return result;
      },
      (error) => {
        settled = true;
        if (value === attempt) value = undefined;
        throw error;
      }
    );
    value = attempt;
    if (settleWithinMs !== undefined) {
      setTimeout(() => {
        if (!settled && value === attempt) value = undefined;
      }, settleWithinMs);
    }
    return attempt;
  };
}
