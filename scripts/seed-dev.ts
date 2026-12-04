/**
 * Development seed: fills a running local Moooni with a demo project — logs, errors, page views, custom events,
 * transactions with cross-service traces, and two servers with metrics — by sending real telemetry through the
 * public API and ingestion endpoints (nothing is written to storage directly).
 *
 *   pnpm dev            # in another terminal (or the Docker image)
 *   pnpm db:seed        # MOOONI_URL=http://localhost:3000 SEED_EMAIL=… SEED_PASSWORD=…
 *
 * Creates the first admin when the instance is not set up yet. Refuses non-local URLs unless SEED_FORCE=1.
 * Idempotent enough for repeated runs: the project is reused, telemetry is added again.
 */
import { randomBytes, randomUUID } from 'node:crypto';

const BASE = (process.env.MOOONI_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const EMAIL = process.env.SEED_EMAIL ?? 'admin@example.com';
const PASSWORD = process.env.SEED_PASSWORD ?? 'development passphrase';
const PROJECT = process.env.SEED_PROJECT ?? 'Demo shop';
const HOUR = 3_600_000;
const NOW = Date.now();

const host = new URL(BASE).hostname;
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host) && !host.endsWith('.localhost') && process.env.SEED_FORCE !== '1') {
  console.error(`Refusing to seed ${BASE}: not a local URL (set SEED_FORCE=1 to override).`);
  process.exit(1);
}

// Deterministic pseudo-random numbers, so every run has the same shape.
let seed = 42;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const hex = (n: number) => randomBytes(n).toString('hex');
const iso = (ms: number) => new Date(ms).toISOString();
/** A time in the last `hours`, weighted towards daytime-like waves. */
const recent = (hours = 24) => NOW - Math.floor(rnd() ** 1.3 * hours * HOUR) - 30_000;

// ---------- management API ----------
let cookie = '';
let csrf = '';
async function api<T = { data: unknown }>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : {}) as T;
}

async function signIn(): Promise<void> {
  const status = await api<{ needsSetup: boolean }>('GET', '/auth/setup-status');
  const r = status.needsSetup
    ? await api<{ csrfToken: string }>('POST', '/auth/setup', { name: 'Dev Admin', email: EMAIL, password: PASSWORD, organizationName: 'Demo Org' })
    : await api<{ csrfToken: string }>('POST', '/auth/login', { email: EMAIL, password: PASSWORD });
  csrf = r.csrfToken;
  console.log(status.needsSetup ? `Created admin ${EMAIL}` : `Signed in as ${EMAIL}`);
}

// ---------- ingestion ----------
// The visitor id is a daily hash of IP + user agent: every simulated visitor gets its own browser build number.
const UA = (v: number, os = 'Macintosh; Intel Mac OS X 14_5', build = 0) => `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.${build}.0 Safari/537.36`;
async function ingest(token: string, events: unknown[], headers: Record<string, string> = {}): Promise<void> {
  for (let i = 0; i < events.length; i += 500) {
    const res = await fetch(`${BASE}/api/v1/ingest/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ events: events.slice(i, i + 500) }),
    });
    const body = (await res.json()) as { accepted?: number; rejected?: { reason: string }[] };
    if (res.status !== 202) throw new Error(`ingest → ${res.status}: ${JSON.stringify(body)}`);
    if (body.rejected?.length) console.warn(`  ${body.rejected.length} rejected, e.g. ${body.rejected[0]!.reason}`);
  }
}
const ev = (type: string, ts: number, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  schema_version: 1, event_id: randomUUID(), event_type: type, timestamp: iso(ts), environment: 'production', release: 'shop@1.4.2', ...extra, data,
});

// ---------- data ----------
const SERVICES = ['shop-api', 'inventory', 'payments'] as const;
const ENDPOINTS = [
  { name: 'GET /api/products', service: 'shop-api', base: 40, db: 2 },
  { name: 'GET /api/products/:id', service: 'shop-api', base: 25, db: 1 },
  { name: 'POST /api/cart', service: 'shop-api', base: 60, db: 2 },
  { name: 'POST /api/checkout', service: 'shop-api', base: 220, db: 3, call: 'inventory' },
  { name: 'GET /stock/:id', service: 'inventory', base: 15, db: 1 },
  { name: 'POST /charges', service: 'payments', base: 350, db: 1 },
] as const;
const PAGES = ['/', '/products', '/products/:id', '/cart', '/checkout', '/about'] as const;

function logs(n: number) {
  const msgs = [
    ['INFO', 'request completed'], ['INFO', 'order placed'], ['DEBUG', 'cache hit'], ['WARN', 'slow query detected'],
    ['INFO', 'user signed in'], ['ERROR', 'payment provider timeout'], ['WARN', 'retrying inventory call'], ['INFO', 'stock reserved'],
  ] as const;
  return Array.from({ length: n }, () => {
    const [severity, message] = pick(msgs);
    const service = pick(SERVICES);
    return ev('LOG', recent(), { message: `${message}${severity === 'WARN' ? ` (${Math.round(200 + rnd() * 900)} ms)` : ''}`, logger: service }, {
      severity, service, host_id: service === 'payments' ? 'db-1' : 'web-1', request_id: randomUUID(), trace_id: hex(16), span_id: hex(8),
      attributes: { 'http.route': pick(ENDPOINTS).name, 'order.id': Math.floor(rnd() * 9000) + 1000 },
    });
  });
}

function errors(n: number) {
  const kinds = [
    { type: 'TypeError', value: "Cannot read properties of undefined (reading 'price')", fn: 'calculateTotal', file: 'src/cart/total.ts', line: 42 },
    { type: 'PaymentError', value: 'card_declined: insufficient funds', fn: 'charge', file: 'src/payments/stripe.ts', line: 88 },
    { type: 'TimeoutError', value: 'inventory did not respond within 2000 ms', fn: 'reserveStock', file: 'src/inventory/client.ts', line: 17 },
    { type: 'ValidationError', value: 'quantity must be a positive integer', fn: 'parseCart', file: 'src/cart/schema.ts', line: 9 },
  ];
  return Array.from({ length: n }, (_, i) => {
    const k = kinds[i % 7 === 0 ? 3 : i % 5 === 0 ? 2 : i % 3 === 0 ? 1 : 0]!;
    return ev('ERROR', recent(72), {
      exceptions: [{
        type: k.type, value: k.value, mechanism: { type: 'onunhandledrejection', handled: false },
        stacktrace: { frames: [
          { filename: 'node:internal/process/task_queues', function: 'processTicksAndRejections', lineno: 95, colno: 5, in_app: false },
          { filename: 'src/routes/checkout.ts', function: 'handleCheckout', lineno: 31, colno: 11, in_app: true },
          { filename: k.file, function: k.fn, lineno: k.line, colno: 13, in_app: true },
        ] },
      }],
      level: 'error', request: { method: 'POST', url: '/api/checkout', route: '/api/checkout' },
      user_id: `u_${Math.floor(rnd() * 300)}`, tags: { region: pick(['eu-west', 'us-east']) },
      breadcrumbs: [{ category: 'http.server', message: 'POST /api/checkout', timestamp: iso(NOW - 60_000) }],
    }, { severity: 'ERROR', service: k.type === 'PaymentError' ? 'payments' : 'shop-api' });
  });
}

function analytics(appId: string, visitors: number) {
  const out: { ua: string; events: unknown[] }[] = [];
  const refs = ['https://www.google.com/', 'https://news.ycombinator.com/', '', 'https://twitter.com/', ''];
  for (let v = 0; v < visitors; v++) {
    const ua = UA(120 + (v % 12), v % 3 === 0 ? 'Windows NT 10.0; Win64; x64' : v % 4 === 0 ? 'X11; Linux x86_64' : 'Macintosh; Intel Mac OS X 14_5', 6000 + v);
    const session = randomUUID();
    let t = recent();
    const views = 1 + Math.floor(rnd() * 5);
    const events: unknown[] = [];
    for (let p = 0; p < views; p++) {
      const page = pick(PAGES).replace(':id', String(100 + Math.floor(rnd() * 20)));
      const utm = p === 0 && rnd() < 0.3 ? '?utm_source=newsletter&utm_campaign=december' : '';
      events.push(ev('PAGE_VIEW', t, { url: `https://shop.example.com${page}${utm}`, path: page, title: 'Demo shop', ...(p === 0 && refs[v % refs.length] ? { referrer: refs[v % refs.length] } : {}), screen: '1440x900', language: 'en-US' }, { application_id: appId, session_id: session }));
      if (page === '/cart' && rnd() < 0.5) events.push(ev('CUSTOM_EVENT', t + 5000, { name: 'checkout_started', path: page, properties: { items: 1 + Math.floor(rnd() * 4) } }, { application_id: appId, session_id: session }));
      t += 20_000 + Math.floor(rnd() * 90_000);
    }
    out.push({ ua, events });
  }
  return out;
}

const lat = (base: number) => Math.round(base * Math.exp((rnd() - 0.3) * 1.6) * 10) / 10;
function transactions(n: number, appId: string) {
  const server: unknown[] = [];
  const browser: unknown[] = [];
  for (let i = 0; i < n; i++) {
    const e = pick(ENDPOINTS);
    const ts = recent();
    const trace = hex(16);
    const span = hex(8);
    const duration = lat(e.base);
    const failed = rnd() < (e.name === 'POST /charges' ? 0.06 : 0.015);
    const spans: unknown[] = [];
    let offset = 2;
    for (let d = 0; d < e.db; d++) {
      const dd = Math.min(duration * 0.3, lat(e.base * 0.15));
      spans.push({ span_id: hex(8), parent_span_id: span, op: 'db.query', description: pick(['SELECT * FROM products WHERE id = $1', 'SELECT qty FROM stock WHERE sku = $1', 'INSERT INTO orders (user_id, total) VALUES ($1, $2)']), start_offset_ms: offset, duration_ms: dd, status: 'ok' });
      offset += dd + 1;
    }
    // Checkout: the page's fetch → shop-api → inventory, as one trace.
    let parent: string | undefined;
    if ('call' in e && e.call) {
      const callSpan = hex(8);
      const callDur = Math.min(duration - offset - 1, lat(30));
      spans.push({ span_id: callSpan, parent_span_id: span, op: 'http.client', description: 'GET http://inventory:8080/stock/123', start_offset_ms: offset, duration_ms: Math.max(1, callDur), status: 'ok', data: { 'http.status_code': 200 } });
      server.push(ev('TRANSACTION', ts + offset + 1, { name: 'GET /stock/:id', op: 'http.server', parent_span_id: callSpan, duration_ms: Math.max(1, callDur - 2), status: 'ok', sample_rate: 1, http: { method: 'GET', status_code: 200 } }, { service: 'inventory', trace_id: trace, span_id: hex(8) }));
      const pageSpan = hex(8);
      const fetchSpan = hex(8);
      parent = fetchSpan;
      browser.push(ev('TRANSACTION', ts - 400, {
        name: '/checkout', op: 'pageload', duration_ms: duration + 900, status: 'ok', sample_rate: 1,
        measurements: { lcp: lat(1400), fcp: lat(700), ttfb: lat(150), cls: Math.round(rnd() * 0.15 * 1000) / 1000 },
        spans: [
          { span_id: hex(8), parent_span_id: pageSpan, op: 'browser.request', description: 'Request', start_offset_ms: 5, duration_ms: 120 },
          { span_id: hex(8), parent_span_id: pageSpan, op: 'resource.script', description: 'https://shop.example.com/assets/app.js', start_offset_ms: 140, duration_ms: 180 },
          { span_id: fetchSpan, parent_span_id: pageSpan, op: 'http.client', description: 'POST https://shop.example.com/api/checkout', start_offset_ms: 398, duration_ms: duration + 4, status: failed ? 'error' : 'ok', data: { 'http.status_code': failed ? 502 : 200 } },
        ],
      }, { application_id: appId, trace_id: trace, span_id: pageSpan, service: 'shop-web' }));
    }
    server.push(ev('TRANSACTION', ts, {
      name: e.name, op: 'http.server', ...(parent ? { parent_span_id: parent } : {}), duration_ms: duration, status: failed ? 'error' : 'ok', sample_rate: 1,
      http: { method: e.name.split(' ')[0], status_code: failed ? 502 : e.name.startsWith('POST') ? 201 : 200 }, spans,
    }, { service: e.service, trace_id: trace, span_id: span }));
  }
  // Page loads of other pages, for Web Vitals.
  for (let i = 0; i < n / 4; i++) {
    const page = pick(PAGES);
    browser.push(ev('TRANSACTION', recent(), { name: page, op: 'pageload', duration_ms: lat(1200), status: 'ok', sample_rate: 1, measurements: { lcp: lat(page === '/products' ? 2900 : 1500), fcp: lat(800), ttfb: lat(180), cls: Math.round(rnd() * (page === '/' ? 0.3 : 0.08) * 1000) / 1000, inp: lat(120) } }, { application_id: appId, trace_id: hex(16), span_id: hex(8), service: 'shop-web' }));
  }
  return { server, browser };
}

function infrastructure() {
  const hosts = [
    { id: 'web-1', cores: 4, mem: 8e9, cpu: 35 },
    { id: 'db-1', cores: 8, mem: 32e9, cpu: 55 },
  ];
  const out: unknown[] = [];
  for (const h of hosts) {
    const inventory = { hostname: h.id, os: 'linux', platform: 'ubuntu', platform_version: '24.04', kernel: '6.8.0-49-generic', arch: 'x86_64', cpu_model: 'AMD EPYC 7763', cores: h.cores, mem_total: h.mem, boot_time: Math.floor((NOW - 9 * 86_400_000) / 1000) };
    out.push({ event_type: 'HEARTBEAT', event_id: randomUUID(), timestamp: iso(NOW - 10_000), host_id: h.id, environment: 'production', data: { agent_version: '0.1.0', interval_sec: 300, heartbeat_sec: 60, inventory, docker: { enabled: h.id === 'web-1', available: h.id === 'web-1' }, buffer: { batches: 0, bytes: 0, dropped: 0 } } });
    for (let t = NOW - 24 * HOUR; t <= NOW - 5_000; t += 5 * 60_000) {
      const wave = Math.sin((t / HOUR) * (Math.PI / 12)) * 15;
      const cpu = Math.max(2, Math.min(98, h.cpu + wave + (rnd() - 0.5) * 10));
      const memPct = 40 + wave / 2 + rnd() * 5;
      out.push({
        event_type: 'METRIC', event_id: randomUUID(), timestamp: iso(t), host_id: h.id, environment: 'production',
        data: {
          kind: 'host',
          cpu: { usage_pct: cpu, user_pct: cpu * 0.7, system_pct: cpu * 0.25, iowait_pct: cpu * 0.05, steal_pct: 0, cores: h.cores },
          load: { l1: (cpu / 100) * h.cores, l5: (cpu / 110) * h.cores, l15: (cpu / 120) * h.cores },
          mem: { total: h.mem, used: (h.mem * memPct) / 100, available: h.mem * (1 - memPct / 100), used_pct: memPct, swap_total: 2e9, swap_used: 1e8 },
          disks: [{ mount: '/', device: '/dev/nvme0n1p1', fstype: 'ext4', total: 2e11, used: 1.1e11 + (t - NOW + 24 * HOUR) * 50, used_pct: 55, inodes_used_pct: 8 }],
          disk_io: [{ device: 'nvme0n1', read_bps: 2e5 * rnd(), write_bps: 8e5 * rnd(), read_iops: 20 * rnd(), write_iops: 60 * rnd() }],
          net: [{ iface: 'eth0', rx_bps: 2e6 * (0.5 + rnd()), tx_bps: 1e6 * (0.5 + rnd()), rx_errors: 0, tx_errors: 0 }],
          processes: 180 + Math.floor(rnd() * 20),
          uptime_sec: Math.floor((t - NOW) / 1000 + 9 * 86_400),
        },
      });
      if (h.id === 'web-1')
        out.push({
          event_type: 'METRIC', event_id: randomUUID(), timestamp: iso(t), host_id: h.id, environment: 'production',
          data: { kind: 'containers', docker_version: '27.3.1', containers: ['shop-api', 'inventory', 'nginx'].map((name, i) => ({
            id: `c0ffee${i}`, name, image: name === 'nginx' ? 'nginx:1.27' : `ghcr.io/demo/${name}:1.4.2`, state: 'running', health: 'healthy', restarts: name === 'inventory' ? 2 : 0,
            started_at: iso(NOW - 3 * 86_400_000), compose_project: 'shop', compose_service: name,
            cpu_pct: cpu / (i + 2), mem_used: 2e8 + i * 1e8, mem_limit: 1e9, mem_pct: 20 + i * 10, net_rx_bps: 1e5, net_tx_bps: 8e4, blk_read_bps: 0, blk_write_bps: 1e3,
          })) },
        });
    }
  }
  return out;
}

// ---------- run ----------
await signIn();
const me = await api<{ organizations: { id: string; name: string }[] }>('GET', '/auth/me');
const orgId = me.organizations[0]!.id;
const projects = (await api<{ data: { id: string; name: string }[] }>('GET', `/organizations/${orgId}/projects`)).data;
const project = projects.find((p) => p.name === PROJECT) ?? (await api<{ data: { id: string; name: string } }>('POST', `/organizations/${orgId}/projects`, { name: PROJECT })).data;
const apps = (await api<{ data: { id: string; name: string }[] }>('GET', `/projects/${project.id}/applications`)).data;
const site = apps.find((a) => a.name === 'Storefront') ?? (await api<{ data: { id: string } }>('POST', `/projects/${project.id}/applications`, { name: 'Storefront', type: 'WEBSITE', url: 'https://shop.example.com' })).data;
const key = async (name: string, type: string, extra: Record<string, unknown> = {}) =>
  (await api<{ token: string }>('POST', `/organizations/${orgId}/api-keys`, { name: `seed ${name} ${new Date(NOW).toISOString().slice(0, 16)}`, type, projectId: project.id, rateLimitPerSec: 50_000, ...extra })).token;
const serverKey = await key('backend', 'SERVER_INGEST');
const browserKey = await key('website', 'BROWSER_INGEST', { applicationId: site.id });
const agentKey = await key('agent', 'AGENT');
console.log(`Project "${PROJECT}" (${project.id})`);

const l = logs(2000);
await ingest(serverKey, l);
console.log(`  ${l.length} logs`);
const e = errors(160);
await ingest(serverKey, e);
console.log(`  ${e.length} errors`);
const visits = analytics(site.id, 120);
for (const v of visits) await ingest(browserKey, v.events, { 'user-agent': v.ua, origin: 'https://shop.example.com' });
console.log(`  ${visits.reduce((a, v) => a + v.events.length, 0)} page views and events from ${visits.length} visitors`);
const t = transactions(900, site.id);
await ingest(serverKey, t.server);
await ingest(browserKey, t.browser, { 'user-agent': UA(131), origin: 'https://shop.example.com' });
console.log(`  ${t.server.length + t.browser.length} transactions`);
const inf = infrastructure();
await ingest(agentKey, inf);
console.log(`  ${inf.length} metrics and heartbeats for 2 servers`);
console.log(`Done. Open ${BASE}/?project=${project.id} (events appear within seconds, after the worker processes them).`);
