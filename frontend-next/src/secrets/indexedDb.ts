// IndexedDB backend for SecretVault. Browsers structured-clone CryptoKey
// objects into IndexedDB without exposing key material.
//
// Atomicity: readwrite transactions whose scopes overlap are serialized by
// IndexedDB across all connections of the origin (other tabs included), so
// the reads-then-writes inside ONE readwrite transaction in `update` cannot
// interleave with another opener's. Writes resolve only on transaction
// `complete`, i.e. after the data is committed, not on request success.
import type { VaultBackend } from "./vault";

const STORE = "records";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new DOMException("transaction aborted", "AbortError"));
  });
}

export async function openIndexedDbBackend(
  name = "mental-poker-vault",
  factory: IDBFactory = globalThis.indexedDB
): Promise<VaultBackend> {
  const open = factory.open(name, 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE);
  };
  const db = await request(open);
  // Another tab upgrading the schema must not be blocked by this connection.
  db.onversionchange = () => db.close();

  return {
    get: (key) => request(db.transaction(STORE, "readonly").objectStore(STORE).get(key)),
    async put(key, value) {
      const tx = db.transaction(STORE, "readwrite");
      const done = committed(tx);
      tx.objectStore(STORE).put(value, key);
      await done;
    },
    async delete(key) {
      const tx = db.transaction(STORE, "readwrite");
      const done = committed(tx);
      tx.objectStore(STORE).delete(key);
      await done;
    },
    async update(keys, plan) {
      const tx = db.transaction(STORE, "readwrite");
      const done = committed(tx);
      const store = tx.objectStore(STORE);
      const values: unknown[] = new Array(keys.length);
      let remaining = keys.length;
      let result: unknown;
      let failure: { error: unknown } | undefined;
      // Runs synchronously from the last read's success callback, which keeps
      // the transaction active; requests in one transaction complete in order.
      const finish = () => {
        try {
          const out = plan(values);
          for (const [k, v] of out.writes ?? []) {
            if (v === undefined) store.delete(k);
            else store.put(v, k);
          }
          result = out.result;
        } catch (error) {
          failure = { error };
          tx.abort();
        }
      };
      if (keys.length === 0) finish();
      keys.forEach((key, i) => {
        const read = store.get(key);
        read.onsuccess = () => {
          values[i] = read.result;
          if (--remaining === 0) finish();
        };
      });
      try {
        await done;
      } catch (error) {
        throw failure ? failure.error : error;
      }
      return result as never;
    }
  };
}
