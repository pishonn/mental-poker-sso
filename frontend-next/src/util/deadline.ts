// Deadlines for work this page cannot interrupt (IndexedDB, Worker answers).

/**
 * FS-09: an IndexedDB open, probe, key read or erase that takes longer is
 * treated as unavailable (the caller is released; the work is abandoned).
 */
export const VAULT_DEADLINE_MS = 10_000;

/** Rejects when `ms` pass or `signal` aborts first (the underlying work is abandoned, not awaited). */
export function withDeadline<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      // The abandoned work may still reject later; that rejection is handled here.
      work.catch(() => undefined);
      return reject(new DOMException("aborted", "AbortError"));
    }
    const timer = setTimeout(() => finish(() => reject(new DOMException("deadline", "TimeoutError"))), ms);
    const onAbort = () => finish(() => reject(new DOMException("aborted", "AbortError")));
    signal?.addEventListener("abort", onAbort, { once: true });
    let done = false;
    function finish(settle: () => void) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
    }
    work.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    );
  });
}
