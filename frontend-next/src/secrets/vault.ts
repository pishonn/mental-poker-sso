// Browser-only secret storage for the per-match ElGamal key x_i so a page
// reload can resume a hand. Each record is AES-256-GCM encrypted with a
// non-extractable CryptoKey kept in the same origin's storage, and the scope
// (chainId, table contract, matchId, wallet) is bound as associated data.
// This protects against copying records between scopes and casual inspection,
// not against code running in this origin (XSS) or a compromised device.
//
// Key retention (round-3 peer finding): a stored key that does not meet the
// current policy but can still DECRYPT AES-GCM (e.g. an AES-GCM-128 key that
// an earlier build accepted, an extractable or a decrypt-only key) may have
// sealed live records. It is never discarded: the atomic initialisation moves
// it to a retained-key list, `load` falls back to it and re-seals the record
// under the policy key. Records cannot be re-encrypted eagerly because their
// ids are hashes of the scope and the scope is the AAD.
//
// One key per scope (round-9 peer finding): records are insert-only. `obtain`
// creates the key inside one backend transaction or returns the one another
// tab already stored, and `store` refuses to replace a different secret. The
// registration path goes through secrets/matchKey.ts, which also checks the
// recovered key against the public key registered on chain.
import { canonicalUInt, secretScalar, type Decimal } from "../crypto/field";
import { normalizeAddress, normalizeBytes32 } from "../crypto/context";
import { sha256Hex } from "../crypto/digest";

export type VaultWrite = readonly [key: string, value: unknown];

export interface VaultPlan<T> {
  /** `undefined` as a value deletes the key. */
  writes?: readonly VaultWrite[];
  result: T;
}

export interface VaultBackend {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Atomically read `keys`, call the SYNCHRONOUS `plan` with their values (in
   * order), apply its writes in the same transaction and resolve with its
   * result once committed. If `plan` throws nothing is written and the error
   * is rethrown. Two tabs opening an empty vault at once must end up with ONE
   * wrapping key, or records sealed under the losing key become unreadable.
   */
  update<T>(keys: readonly string[], plan: (values: unknown[]) => VaultPlan<T>): Promise<T>;
}

export interface SecretScope {
  chainId: number | bigint | string;
  contract: string;
  matchId: string;
  wallet: string;
}

export class VaultError extends Error {
  /**
   * `exists`: `store` found a record for the scope holding a DIFFERENT secret.
   * The per-match key is never overwritten (round-9 peer finding): another tab
   * may already have registered the public key of the stored secret on chain.
   */
  /**
   * `erased`: the scope's key was deleted after the match's confirmed end
   * (FS-18); a stale tab can neither recreate nor store a key for it.
   * `storage`: the functional write probe failed (FS-09).
   */
  constructor(readonly reason: "unreadable" | "invalid-secret" | "exists" | "erased" | "storage") {
    super(reason);
    this.name = "VaultError";
  }
}

export const WRAPPING_KEY_ID = "vault:aes-gcm-256:v1";
/** Array of retained decrypt-capable keys that no longer meet the policy. */
export const RETAINED_KEYS_ID = "vault:retained-keys:v1";
/**
 * Prefix of the write probe's scratch records (random bytes, no secret). Each
 * probe call uses its own record `${PROBE_ID}:${token}` (round-4 peer review,
 * FS-09): two tabs of one profile probing at once must not read or delete
 * each other's value.
 */
export const PROBE_ID = "vault:probe:v1";
const RECORD_VERSION = 1;

/**
 * FS-18: what replaces a deleted per-match key. Holds no key material; only
 * marks the scope as finished so that `obtain`/`store` from another (stale)
 * tab refuse instead of creating a fresh key for a match that already ended.
 */
interface Tombstone {
  v: number;
  erased: true;
}
const TOMBSTONE: Tombstone = { v: RECORD_VERSION, erased: true };
const isTombstone = (value: unknown): value is Tombstone =>
  typeof value === "object" && value !== null && (value as Tombstone).erased === true && (value as Tombstone).v === RECORD_VERSION;

interface SealedRecord {
  v: number;
  iv: Uint8Array;
  ct: Uint8Array;
}

const encoder = new TextEncoder();

export function canonicalScope(scope: SecretScope): string {
  const chainId = canonicalUInt(typeof scope.chainId === "bigint" ? scope.chainId : String(scope.chainId), 1n << 256n);
  return JSON.stringify([
    "mental-poker/secret/v1",
    chainId.toString(10),
    normalizeAddress(scope.contract),
    normalizeBytes32(scope.matchId),
    normalizeAddress(scope.wallet)
  ]);
}

interface KeyFacts {
  type: string;
  name: unknown;
  length: unknown;
  extractable: boolean;
  usages: readonly string[];
}

/** Reads CryptoKey attributes; undefined for anything that is not a real platform CryptoKey. */
function keyFacts(value: unknown): KeyFacts | undefined {
  const Ctor = (globalThis as { CryptoKey?: abstract new () => CryptoKey }).CryptoKey;
  if (typeof Ctor !== "function" || !(value instanceof Ctor)) return undefined;
  try {
    // Getters throw "Illegal invocation" on objects that merely inherit the
    // prototype (Object.create(CryptoKey.prototype)).
    const key = value as CryptoKey;
    const algorithm = key.algorithm as { name?: unknown; length?: unknown };
    const usages = key.usages as readonly string[];
    if (!Array.isArray(usages)) return undefined;
    return { type: key.type, name: algorithm.name, length: algorithm.length, extractable: key.extractable, usages };
  } catch {
    return undefined;
  }
}

/**
 * Synchronous (used inside the IndexedDB transaction) check that a stored
 * value is a genuine, usable wrapping key: a real platform CryptoKey (not a
 * look-alike plain object), secret, AES-GCM, 256-bit, non-extractable and
 * allowed to both encrypt and decrypt.
 */
export function isWrappingKey(value: unknown): value is CryptoKey {
  const f = keyFacts(value);
  return (
    f !== undefined &&
    f.type === "secret" &&
    f.name === "AES-GCM" &&
    f.length === 256 &&
    f.extractable === false &&
    f.usages.includes("encrypt") &&
    f.usages.includes("decrypt")
  );
}

/**
 * A real AES-GCM CryptoKey that can decrypt, whatever its length or
 * extractability: it may have sealed records, so it must not be thrown away.
 * Anything else (plain objects, other algorithms, encrypt-only keys) could
 * never have opened a record and is safe to replace.
 */
export function isRetainableKey(value: unknown): value is CryptoKey {
  const f = keyFacts(value);
  return f !== undefined && f.type === "secret" && f.name === "AES-GCM" && f.usages.includes("decrypt");
}

function retainedList(value: unknown): CryptoKey[] {
  return Array.isArray(value) ? value.filter(isRetainableKey) : [];
}

function isSealed(value: unknown): value is SealedRecord {
  const r = value as SealedRecord | null;
  return (
    typeof r === "object" &&
    r !== null &&
    r.v === RECORD_VERSION &&
    r.iv instanceof Uint8Array &&
    r.iv.length === 12 &&
    r.ct instanceof Uint8Array
  );
}

/** Decodes and validates a decrypted scalar; always zeroes the buffer. */
function decodeSecret(plaintext: Uint8Array): Decimal {
  try {
    const secret = new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
    secretScalar(secret);
    return secret;
  } catch {
    throw new VaultError("unreadable");
  } finally {
    plaintext.fill(0);
  }
}

const sameBytes =(a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameRecord = (a: unknown, b: SealedRecord) => isSealed(a) && sameBytes(a.iv, b.iv) && sameBytes(a.ct, b.ct);

export class SecretVault {
  readonly #backend: VaultBackend;
  readonly #key: CryptoKey;
  readonly #retained: readonly CryptoKey[];
  readonly #subtle: SubtleCrypto;

  private constructor(backend: VaultBackend, key: CryptoKey, retained: readonly CryptoKey[], subtle: SubtleCrypto) {
    this.#backend = backend;
    this.#key = key;
    this.#retained = retained;
    this.#subtle = subtle;
  }

  static async open(backend: VaultBackend, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<SecretVault> {
    let key = await backend.get(WRAPPING_KEY_ID);
    if (!isWrappingKey(key)) {
      // Key generation is async, so it cannot run inside an IndexedDB
      // transaction. Generate first, then let the backend decide atomically
      // whether another opener already won; adopt the winner's key. A
      // decrypt-capable predecessor is moved to the retained list in the SAME
      // transaction, so no interleaving can drop it.
      const candidate = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      key = await backend.update([WRAPPING_KEY_ID, RETAINED_KEYS_ID], ([stored, retained]) => {
        if (isWrappingKey(stored)) return { result: stored as unknown };
        const writes: VaultWrite[] = [[WRAPPING_KEY_ID, candidate]];
        if (isRetainableKey(stored)) writes.push([RETAINED_KEYS_ID, [...retainedList(retained), stored]]);
        return { writes, result: candidate as unknown };
      });
      if (!isWrappingKey(key)) throw new VaultError("unreadable");
    }
    const wrapping = key as CryptoKey;
    // Functional probe: fail at open, not at the first store/resume, if the
    // platform still refuses the key. Random IV, empty plaintext, discarded.
    try {
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const probe = await subtle.encrypt({ name: "AES-GCM", iv }, wrapping, new Uint8Array(0));
      await subtle.decrypt({ name: "AES-GCM", iv }, wrapping, probe);
    } catch {
      throw new VaultError("unreadable");
    }
    const retained = retainedList(await backend.get(RETAINED_KEYS_ID));
    return new SecretVault(backend, wrapping, retained, subtle);
  }

  static async recordId(scope: SecretScope): Promise<string> {
    return "secret:v1:" + (await sha256Hex(encoder.encode(canonicalScope(scope))));
  }

  /** Number of retained pre-policy keys this vault falls back to on load. */
  get retainedKeyCount(): number {
    return this.#retained.length;
  }

  async #seal(aad: Uint8Array, secret: Decimal): Promise<SealedRecord> {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const plaintext = encoder.encode(secret);
    try {
      const ct = new Uint8Array(await this.#subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, this.#key, plaintext));
      return { v: RECORD_VERSION, iv, ct };
    } finally {
      plaintext.fill(0);
    }
  }

  async #unseal(record: SealedRecord, aad: Uint8Array, key: CryptoKey): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await this.#subtle.decrypt({ name: "AES-GCM", iv: record.iv, additionalData: aad }, key, record.ct));
    } catch {
      return undefined;
    }
  }

  /**
   * Seals `secret` and inserts it only if the scope has no record yet, in one
   * backend transaction. Resolves with the record that is stored afterwards:
   * `undefined` when this call inserted, otherwise the existing record.
   */
  async #insertIfAbsent(id: string, aad: Uint8Array, secret: Decimal): Promise<unknown> {
    const sealed = await this.#seal(aad, secret);
    return this.#backend.update([id], ([current]) =>
      current === undefined ? { writes: [[id, sealed]], result: undefined as unknown } : { result: current }
    );
  }

  /**
   * Insert-only. Succeeds if the scope is empty or already holds exactly this
   * secret (an idempotent retry); a different stored secret is never replaced
   * (VaultError "exists"). Use `obtain` on the key-registration path.
   */
  async store(scope: SecretScope, secret: Decimal): Promise<void> {
    try {
      secretScalar(secret);
    } catch {
      throw new VaultError("invalid-secret");
    }
    const id = await SecretVault.recordId(scope);
    const aad = encoder.encode(canonicalScope(scope));
    const existing = await this.#insertIfAbsent(id, aad, secret);
    if (existing === undefined) return;
    if (isTombstone(existing)) throw new VaultError("erased");
    if ((await this.#open(id, existing, aad)) !== secret) throw new VaultError("exists");
  }

  /**
   * Returns the scope's secret, creating it with `generate` only if no record
   * exists. The existence check and the insert are one backend transaction, so
   * two tabs opening the same match concurrently end up with ONE key: the loser
   * discards its candidate and returns the winner's secret (round-9 peer
   * finding: the second tab used to overwrite a key whose public key the first
   * tab had already registered). An existing record that cannot be opened is
   * reported as "unreadable", never replaced.
   */
  async obtain(scope: SecretScope, generate: () => Decimal): Promise<{ secret: Decimal; created: boolean }> {
    const id = await SecretVault.recordId(scope);
    const aad = encoder.encode(canonicalScope(scope));
    const present = await this.#backend.get(id);
    if (isTombstone(present)) throw new VaultError("erased");
    if (present !== undefined) return { secret: await this.#open(id, present, aad), created: false };
    const candidate = generate();
    try {
      secretScalar(candidate);
    } catch {
      throw new VaultError("invalid-secret");
    }
    const existing = await this.#insertIfAbsent(id, aad, candidate);
    if (existing === undefined) return { secret: candidate, created: true };
    if (isTombstone(existing)) throw new VaultError("erased");
    return { secret: await this.#open(id, existing, aad), created: false };
  }

  /** The stored secret, or undefined when there is none (never stored, or erased). */
  async load(scope: SecretScope): Promise<Decimal | undefined> {
    const id = await SecretVault.recordId(scope);
    const record = await this.#backend.get(id);
    if (record === undefined || isTombstone(record)) return undefined;
    return this.#open(id, record, encoder.encode(canonicalScope(scope)));
  }

  /** Whether the scope's key was erased after the match's confirmed end (FS-18). */
  async isErased(scope: SecretScope): Promise<boolean> {
    return isTombstone(await this.#backend.get(await SecretVault.recordId(scope)));
  }

  /**
   * FS-09: functional storage check before a deposit. Writes random bytes to
   * a scratch record in one transaction, reads them back and deletes them. A
   * profile that can open the database but not persist (quota, blocked
   * upgrade, private mode quirks) fails here, before any value is at stake.
   *
   * Round-4 peer review (FS-09): the scratch record is private to this call
   * (`${PROBE_ID}:${token}`, 128 random bits), so a concurrent probe of another
   * tab of the same profile can neither overwrite the value this call reads
   * back nor delete it in between, and a healthy store is never reported as
   * failing. Each call deletes only its own record, also when the read-back
   * fails; a delete that itself fails leaves at most one key-free scratch
   * record behind and fails the probe.
   */
  async probe(): Promise<void> {
    const token = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const id = PROBE_ID + ":" + token;
    let back: unknown;
    try {
      await this.#backend.update([id], () => ({ writes: [[id, token]], result: undefined }));
      back = await this.#backend.get(id);
    } catch {
      await this.#backend.update([id], () => ({ writes: [[id, undefined]], result: undefined })).catch(() => undefined);
      throw new VaultError("storage");
    }
    try {
      await this.#backend.update([id], () => ({ writes: [[id, undefined]], result: undefined }));
    } catch {
      throw new VaultError("storage");
    }
    if (back !== token) throw new VaultError("storage");
  }

  /** Decrypts a stored record (policy key first, then retained keys). */
  async #open(id: string, record: unknown, aad: Uint8Array): Promise<Decimal> {
    if (!isSealed(record)) throw new VaultError("unreadable");
    let plaintext = await this.#unseal(record, aad, this.#key);
    let underRetained = false;
    for (const key of this.#retained) {
      if (plaintext !== undefined) break;
      plaintext = await this.#unseal(record, aad, key);
      underRetained = plaintext !== undefined;
    }
    if (plaintext === undefined) throw new VaultError("unreadable");
    const secret = decodeSecret(plaintext);
    if (underRetained) await this.#reseal(id, record, aad, secret);
    return secret;
  }

  /**
   * Re-seals a record read under a retained key with the policy key, but only
   * if the stored record is still byte-identical to what was read (another tab
   * may have stored a newer secret meanwhile). Best effort: if EITHER the
   * policy-key encryption or the storage write fails, the original record is
   * left untouched (still readable through the retained key) and `load` still
   * returns the recovered secret (round-4 peer finding: an encrypt failure used
   * to escape and make `load` reject although decryption had succeeded).
   * Returns whether the record was replaced.
   */
  async #reseal(id: string, previous: SealedRecord, aad: Uint8Array, secret: Decimal): Promise<boolean> {
    try {
      const next = await this.#seal(aad, secret);
      return await this.#backend.update([id], ([current]) =>
        sameRecord(current, previous) ? { writes: [[id, next]], result: true } : { result: false }
      );
    } catch {
      return false;
    }
  }

  /**
   * FS-18: deletes the scope's key, in one transaction, by replacing the
   * sealed record with a key-free tombstone. Only for a match whose terminal
   * status was read at the node's FINALIZED block (app/table.ts
   * eraseWhenFinal): afterwards no duty can exist, and keeping the key would
   * let anyone holding this profile combine it with the public shares of the
   * other seats to recover this seat's past hole cards. Idempotent; every tab
   * shares the tombstone, so none can create a new key for the scope.
   */
  async erase(scope: SecretScope): Promise<void> {
    const id = await SecretVault.recordId(scope);
    await this.#backend.update([id], () => ({ writes: [[id, TOMBSTONE]], result: undefined }));
  }
}
