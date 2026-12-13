// Cross-tab exclusivity for automatic work (Web Locks API). Two tabs of the
// same wallet on the same match must not both prove and submit the same duty:
// the contract and writeTable's duty probe already refuse a duplicate, but the
// second tab would still burn minutes of proving (and, with an injected
// wallet, show a second approval request). The holder keeps the lock for as
// long as its screen lives; another tab sees `held: false` and stays manual.
export interface TabLock {
  readonly held: boolean;
  /** Settles once the lock is known to be held or not. */
  readonly ready: Promise<boolean>;
  release(): void;
}

interface LockManagerLike {
  request(name: string, options: { ifAvailable: boolean }, callback: (lock: unknown) => Promise<void>): Promise<unknown>;
}

function lockManager(): LockManagerLike | undefined {
  const nav = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator;
  return nav?.locks;
}

/**
 * Tries to take `name` without waiting. Without Web Locks (old browsers,
 * jsdom) the lock is treated as held: the duty probe still prevents duplicates.
 */
export function acquireTabLock(name: string, manager: LockManagerLike | undefined = lockManager()): TabLock {
  let held = false;
  let release: () => void = () => {};
  let released = false;
  if (!manager) {
    held = true;
    return { get held() { return held && !released; }, ready: Promise.resolve(true), release: () => { released = true; } };
  }
  const ready = new Promise<boolean>((resolveReady) => {
    void manager
      .request(name, { ifAvailable: true }, (lock) => {
        if (lock === null || released) {
          resolveReady(false);
          return Promise.resolve();
        }
        held = true;
        resolveReady(true);
        return new Promise<void>((resolveHold) => {
          release = resolveHold;
        });
      })
      .catch(() => resolveReady(false));
  });
  return {
    get held() {
      return held && !released;
    },
    ready,
    release() {
      released = true;
      held = false;
      release();
    }
  };
}
