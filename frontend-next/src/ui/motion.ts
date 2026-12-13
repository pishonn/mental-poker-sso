// Motion helpers. Screens are rebuilt from scratch on every controller update
// (replaceScreen), so a plain CSS entrance animation would replay on every poll.
// These helpers make an animation play only the first time a given key is seen,
// and keep looping animations in phase across rebuilds. Presentation only: they
// never read or change game state, and prefers-reduced-motion still wins (CSS).

export interface Motion {
  /** True the first time `key` is seen by this tracker. */
  fresh(key: string): boolean;
  /** Adds `cls` to `node` only the first time `key` is seen. Returns `node`. */
  enter<T extends HTMLElement>(node: T, key: string, cls?: string, delayMs?: number): T;
  /** True when `value` differs from the last value recorded under `key` (first sight is not a change). */
  changed(key: string, value: string): boolean;
}

export function motion(limit = 512): Motion {
  const seen = new Set<string>();
  const values = new Map<string, string>();
  const remember = (key: string) => {
    seen.add(key);
    if (seen.size > limit) seen.delete(seen.values().next().value as string);
  };
  const fresh = (key: string) => {
    if (seen.has(key)) return false;
    remember(key);
    return true;
  };
  return {
    fresh,
    enter(node, key, cls = "m-enter", delayMs) {
      if (fresh(key)) {
        node.classList.add(cls);
        if (delayMs) node.style.animationDelay = `${delayMs}ms`;
      }
      return node;
    },
    changed(key, value) {
      const prev = values.get(key);
      values.set(key, value);
      return prev !== undefined && prev !== value;
    }
  };
}

/** Shared tracker for screens that do not own one (e.g. lobby panels). */
export const pageMotion = motion();

/** Keeps a looping CSS animation in phase across DOM rebuilds (CSSOM only; CSP-safe). */
export function inPhase<T extends HTMLElement>(node: T, periodMs: number): T {
  node.style.animationDelay = `-${Date.now() % periodMs}ms`;
  return node;
}
