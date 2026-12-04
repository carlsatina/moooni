/**
 * Runs `fn(key)` at most once at a time per key, and collapses calls that arrive while it runs into one follow-up run.
 * Every caller's promise settles after a run that started after its call, so nothing it asked for is missed.
 *
 * Used for alert evaluation on uptime status changes: when 500 monitors of a project go down together, the project is
 * evaluated about twice instead of 500 times (each evaluation reads every monitor, so that was quadratic).
 */
export function coalesce<K>(fn: (key: K) => Promise<unknown>): (key: K) => Promise<void> {
  const state = new Map<K, { running: Promise<void>; next: Promise<void> | null }>();
  const start = (key: K): Promise<void> => {
    const running = (async () => {
      try {
        await fn(key);
      } finally {
        const s = state.get(key)!;
        if (s.next === null) state.delete(key);
      }
    })();
    state.set(key, { running, next: null });
    return running;
  };
  return (key) => {
    const s = state.get(key);
    if (!s) return start(key);
    // A run is in progress: it may have read state before this call's change, so share one follow-up run.
    s.next ??= s.running.catch(() => undefined).then(() => start(key));
    return s.next;
  };
}
