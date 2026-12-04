import { monitorEventLoopDelay, performance, PerformanceObserver, type EventLoopUtilization } from 'node:perf_hooks';

type IntervalHistogram = ReturnType<typeof monitorEventLoopDelay>;

/**
 * Runtime metrics of this process (ADR 0017): CPU, memory, event-loop delay and utilization, GC pauses and active
 * handles, sampled every `intervalMs` and sent as METRIC kind=process. Timers are unref'd, so they never keep the
 * process alive.
 */
export class ProcessMetrics {
  readonly #emit: (data: Record<string, unknown>) => void;
  readonly #intervalMs: number;
  #timer: NodeJS.Timeout | undefined;
  #hist: IntervalHistogram | undefined;
  #gcObserver: PerformanceObserver | undefined;
  #gc = { count: 0, pause: 0 };
  #cpu = process.cpuUsage();
  #at = performance.now();
  #elu: EventLoopUtilization = performance.eventLoopUtilization();

  constructor(emit: (data: Record<string, unknown>) => void, intervalMs: number) {
    this.#emit = emit;
    this.#intervalMs = Math.max(1000, intervalMs);
  }

  start(): void {
    if (this.#timer) return;
    try {
      this.#hist = monitorEventLoopDelay({ resolution: 20 });
      this.#hist.enable();
    } catch {
      /* unavailable on this runtime */
    }
    try {
      this.#gcObserver = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          this.#gc.count++;
          this.#gc.pause += e.duration;
        }
      });
      this.#gcObserver.observe({ entryTypes: ['gc'] });
    } catch {
      /* unavailable */
    }
    this.#timer = setInterval(() => this.sample(), this.#intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#hist?.disable();
    this.#gcObserver?.disconnect();
  }

  /** Builds and emits one sample covering the time since the previous one. */
  sample(): Record<string, unknown> {
    const now = performance.now();
    const elapsedMs = Math.max(1, now - this.#at);
    const cpu = process.cpuUsage(this.#cpu);
    const mem = process.memoryUsage();
    const elu = performance.eventLoopUtilization(this.#elu);
    const ms = (ns: number) => Math.round((ns / 1e6) * 100) / 100;
    const h = this.#hist;
    const data: Record<string, unknown> = {
      kind: 'process',
      runtime: 'node',
      runtime_version: process.versions.node,
      pid: process.pid,
      uptime_sec: Math.round(process.uptime()),
      cpu_pct: Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 10_000) / 100,
      rss: mem.rss,
      heap_used: mem.heapUsed,
      heap_total: mem.heapTotal,
      external: mem.external,
      ...(h && h.count > 0
        ? { event_loop: { p50_ms: ms(h.percentile(50)), p99_ms: ms(h.percentile(99)), max_ms: ms(h.max), utilization: Math.round(elu.utilization * 10_000) / 10_000 } }
        : {}),
      gc: { count: this.#gc.count, pause_ms: Math.round(this.#gc.pause * 100) / 100 },
      ...(typeof process.getActiveResourcesInfo === 'function' ? { active_handles: process.getActiveResourcesInfo().length } : {}),
    };
    this.#cpu = process.cpuUsage();
    this.#at = now;
    this.#elu = performance.eventLoopUtilization();
    h?.reset();
    this.#gc = { count: 0, pause: 0 };
    this.#emit(data);
    return data;
  }
}
