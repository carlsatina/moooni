/** Which containers the server page lists, and in what order. Pure, so it is unit-tested. */
export interface ContainerLike {
  name: string;
  state: string;
  health: string | null;
  current: boolean;
  latest: { cpuPct: number | null; memUsed: number | null } | null;
}

/** Holding CPU or memory now: running, or paused (a paused container keeps its memory). */
export const isActive = (c: ContainerLike) => c.current && (c.state === 'running' || c.state === 'paused');

/** Needs attention whatever the filter: crash-looping, dead or failing its health check. */
export const isProblem = (c: ContainerLike) => c.current && (c.state === 'restarting' || c.state === 'dead' || c.health === 'unhealthy');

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
