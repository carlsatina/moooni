/** Which containers the server page lists, and in what order. Pure, so it is unit-tested. */
export interface ContainerLike {
  name: string;
  state: string;
  health: string | null;
  current: boolean;
  latest: { cpuPct: number | null; memUsed: number | null } | null;
  /** Last run's outcome while exited or dead (agent 0.1.2+; null otherwise). */
  exitCode?: number | null;
  oomKilled?: boolean;
  finishedAt?: string | null;
}

/** Exit codes of a container that was stopped on purpose: SIGINT (130), SIGKILL (137, `docker kill` or a stop timeout), SIGTERM (143, `docker stop`). */
const STOP_CODES = new Set([130, 137, 143]);
const CRASH_WINDOW_MS = 24 * 3_600_000;

/**
 * Exited on its own with an error, in the last 24 h: killed for running out of memory, or a non-zero exit code other
 * than the ones `docker stop` / `docker kill` produce. Older failures are history, not something to act on now.
 */
export function crashed(c: ContainerLike, now = Date.now()): boolean {
  if (!c.current || c.state !== 'exited' || c.exitCode == null) return false;
  if (!c.oomKilled && (c.exitCode === 0 || STOP_CODES.has(c.exitCode))) return false;
  const ended = c.finishedAt ? Date.parse(c.finishedAt) : NaN;
  return Number.isNaN(ended) || now - ended <= CRASH_WINDOW_MS;
}

/** Badge text: state, health while running, and the exit outcome when stopped. */
export function stateLabel(c: ContainerLike): string {
  if (c.state === 'running' && c.health) return `${c.state} · ${c.health}`;
  if ((c.state === 'exited' || c.state === 'dead') && c.current) {
    if (c.oomKilled) return `${c.state} · out of memory`;
    if (c.exitCode != null) return `${c.state} (${c.exitCode})`;
  }
  return c.state;
}

/** Holding CPU or memory now: running, or paused (a paused container keeps its memory). */
export const isActive = (c: ContainerLike) => c.current && (c.state === 'running' || c.state === 'paused');

/** Needs attention whatever the filter: crash-looping, dead, failing its health check, or crashed recently. */
export const isProblem = (c: ContainerLike, now = Date.now()) =>
  c.current && (c.state === 'restarting' || c.state === 'dead' || c.health === 'unhealthy' || crashed(c, now));

const rank = (c: ContainerLike) => (isProblem(c) ? 0 : isActive(c) ? 1 : 2);

/**
 * Problems first, then active containers by CPU (then memory) heaviest first, then the rest by name.
 * Without `showAll`, stopped, created and removed containers are left out unless they are a problem.
 */
export function listContainers<T extends ContainerLike>(all: readonly T[], showAll: boolean): T[] {
  const shown = showAll ? [...all] : all.filter((c) => isActive(c) || isProblem(c));
  return shown.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (rank(a) === 1 ? (b.latest?.cpuPct ?? 0) - (a.latest?.cpuPct ?? 0) || (b.latest?.memUsed ?? 0) - (a.latest?.memUsed ?? 0) : 0) ||
      a.name.localeCompare(b.name),
  );
}

/** How many the filter hides. */
export const hiddenCount = (all: readonly ContainerLike[]) => all.filter((c) => !isActive(c) && !isProblem(c)).length;
