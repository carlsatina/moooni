import { Type, type Static } from '@fastify/type-provider-typebox';
import { AppError } from '@moooni/shared';
import { aggregate, aggsFor, matches, shapeOf, groupValue, type AppMetricAgg } from '@moooni/telemetry-storage';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, errorResponses } from '../schemas.ts';
import { projectAccess } from '../plugins/auth.ts';

const DAY = 86_400_000;
const MAX_RANGE = 31 * DAY;
const STEPS = [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86_400];
const MAX_POINTS = 200;
const MAX_SERIES = 2000;
const MAX_ROWS = 500_000;
/** Counters need the point before the range as a baseline. */
const LOOKBACK = 15 * 60_000;

const Range = Type.Object({ from: Type.Optional(DateTime), to: Type.Optional(DateTime) });
function range(q: Static<typeof Range>) {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - DAY);
  if (from >= to) throw new AppError('VALIDATION_FAILED', '`from` must be before `to`');
  if (to.getTime() - from.getTime() > MAX_RANGE) throw new AppError('VALIDATION_FAILED', 'Time range is too long (at most 31 days)');
  return { from, to };
}
const Name = Type.String({ minLength: 1, maxLength: 255 });
const Filter = Type.Array(Type.String({ pattern: '^[^=]{1,128}=.{0,256}$' }), { maxItems: 10, description: 'key=value exact matches; keys: service, environment, host or an attribute' });
const parseFilters = (f: string[] | undefined): [string, string][] => (f ?? []).map((x) => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]);

/** Application metrics from OpenTelemetry (ADR 0046): catalog, attributes and charts. */
export async function appMetricRoutes(app: App, s: Services): Promise<void> {
  const scopeOf = async (req: Parameters<typeof projectAccess>[0], projectId: string) => {
    const { project } = await projectAccess(req, s, projectId, 'telemetry:read');
    return { organizationId: project.organizationId, projectId: project.id };
  };

  app.get(
    '/projects/:projectId/app-metrics',
    {
      schema: {
        tags: ['metrics'],
        description: 'Application metrics received through OpenTelemetry in the range (default: last 24 hours), with the aggregations each supports.',
        params: IdParams('projectId'),
        querystring: Range,
        response: {
          200: Type.Object({
            data: Type.Array(
              Type.Object({
                name: Type.String(),
                type: Type.String(),
                shape: Type.String({ description: 'gauge (levels), counter (counts per time) or histogram (distributions)' }),
                unit: Type.String(),
                series: Type.Integer(),
                services: Type.Array(Type.String()),
                lastSeen: DateTime,
                aggregations: Type.Array(Type.String()),
              }),
            ),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const scope = await scopeOf(req, req.params.projectId);
      const { from, to } = range(req.query);
      const list = await s.infraMetrics.appMetrics(scope, from, to);
      return {
        data: list.map(({ temporality, monotonic, ...m }) => {
          const shape = shapeOf({ type: m.type, temporality, monotonic });
          return { ...m, shape, aggregations: [...aggsFor(shape)] };
        }),
      };
    },
  );

  app.get(
    '/projects/:projectId/app-metrics/attributes',
    {
      schema: {
        tags: ['metrics'],
        description: 'Keys to group or filter a metric by (service, environment, host and its attributes), with their most common values.',
        params: IdParams('projectId'),
        querystring: Type.Object({ ...Range.properties, name: Name }),
        response: {
          200: Type.Object({
            data: Type.Array(Type.Object({ key: Type.String(), values: Type.Array(Type.Object({ value: Type.String(), series: Type.Integer() })) })),
            series: Type.Integer(),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const scope = await scopeOf(req, req.params.projectId);
      const { from, to } = range(req.query);
      const series = await s.infraMetrics.appMetricSeries(scope, req.query.name, from, to, MAX_SERIES);
      const keys = new Set<string>(['service', 'environment', 'host']);
      for (const x of series) for (const k of Object.keys(x.attributes)) keys.add(k);
      const data = [...keys]
        .map((key) => {
          const counts = new Map<string, number>();
          for (const x of series) {
            const v = groupValue(x, key);
            if (v !== '') counts.set(v, (counts.get(v) ?? 0) + 1);
          }
          const values = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 50).map(([value, n]) => ({ value, series: n }));
          return { key, values };
        })
        .filter((k) => k.values.length);
      return { data, series: series.length };
    },
  );

  app.get(
    '/projects/:projectId/app-metrics/query',
    {
      schema: {
        tags: ['metrics'],
        description:
          'A metric as lines over time. Gauges: avg, min, max or sum across series. Counters: rate (per second) or increase per bucket, from cumulative or delta points, with resets handled. Histograms: p50, p90, p95, p99, avg or rate (observations per second). Optional group by a key and key=value filters; at most 10 lines, largest first.',
        params: IdParams('projectId'),
        querystring: Type.Object({
          ...Range.properties,
          name: Name,
          agg: Type.Optional(Type.String({ maxLength: 16 })),
          groupBy: Type.Optional(Type.String({ maxLength: 128 })),
          filter: Type.Optional(Filter),
        }),
        response: {
          200: Type.Object({
            name: Type.String(),
            shape: Type.String(),
            unit: Type.String(),
            agg: Type.String(),
            stepSeconds: Type.Integer(),
            series: Type.Integer(),
            truncated: Type.Boolean(),
            groups: Type.Array(Type.Object({ group: Type.String(), points: Type.Array(Type.Object({ ts: DateTime, value: Nullable(Type.Number()) })) })),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const scope = await scopeOf(req, req.params.projectId);
      const { from, to } = range(req.query);
      const q = req.query;
      const info = (await s.infraMetrics.appMetrics(scope, from, to)).find((m) => m.name === q.name);
      const shape = info ? shapeOf(info) : 'gauge';
      const aggs = aggsFor(shape);
      const agg = (q.agg ?? aggs[0]) as AppMetricAgg;
      if (!aggs.includes(agg)) throw new AppError('VALIDATION_FAILED', `Aggregation must be one of ${aggs.join(', ')} for this metric`);
      const step = STEPS.find((st) => (to.getTime() - from.getTime()) / 1000 / st <= MAX_POINTS) ?? 86_400;
      // Buckets aligned to the step, so a chart that refreshes does not shift.
      const start = new Date(Math.floor(from.getTime() / (step * 1000)) * step * 1000);
      const empty = { name: q.name, shape, unit: info?.unit ?? '', agg, stepSeconds: step, series: 0, truncated: false, groups: [] };
      if (!info) return empty;
      const series = (await s.infraMetrics.appMetricSeries(scope, q.name, new Date(start.getTime() - LOOKBACK), to, MAX_SERIES)).filter((x) => matches(x, parseFilters(q.filter)));
      if (!series.length) return empty;
      const rows = await s.infraMetrics.appMetricPoints(
        scope,
        q.name,
        series.map((x) => x.series),
        new Date(start.getTime() - (shape === 'gauge' ? 0 : Math.max(LOOKBACK, step * 1000))),
        to,
        MAX_ROWS + 1,
      );
      if (rows.length > MAX_ROWS) throw new AppError('VALIDATION_FAILED', 'Too many data points: choose a shorter range or add a filter');
      const r = aggregate(rows, { from: start.getTime(), to: to.getTime(), stepSec: step, agg, series, groupBy: q.groupBy || undefined, maxGroups: 10 });
      return { ...empty, series: series.length, truncated: r.truncated, groups: r.groups };
    },
  );
}
