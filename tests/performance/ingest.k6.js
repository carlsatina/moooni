// k6 ingestion load test. Driven by run-ingest-benchmark.ts; can also run standalone:
//   k6 run -e BASE_URL=http://localhost:3000 -e TOKEN=mk_srv_... -e RATE=20 -e BATCH=50 -e DURATION=10m tests/performance/ingest.k6.js
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const TOKEN = __ENV.TOKEN;
const RATE = Number(__ENV.RATE || 20); // requests per second
const BATCH = Number(__ENV.BATCH || 50); // events per request
const RUN = __ENV.RUN_ID || 'bench';

const accepted = new Counter('events_accepted');
const rejected = new Counter('events_rejected');
const throttled = new Counter('requests_throttled');

export const options = {
  discardResponseBodies: false,
  scenarios: {
    ingest: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: __ENV.DURATION || '1m',
      preAllocatedVUs: 50,
      maxVUs: 400,
    },
  },
  thresholds: {
    'http_req_duration{expected_response:true}': ['p(95)<100'],
    checks: ['rate>0.999'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const SEV = ['DEBUG', 'INFO', 'INFO', 'INFO', 'INFO', 'WARN', 'ERROR'];
const SVC = ['checkout', 'catalog', 'auth', 'payments', 'search'];

// Realistic-ish event: ~350-450 bytes JSON, mixed severities/services, a few attributes.
function event(i) {
  const sev = SEV[i % SEV.length];
  return {
    event_type: 'LOG',
    event_id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    severity: sev,
    service: SVC[i % SVC.length],
    environment: 'production',
    release: '1.4.2',
    host_id: `web-${i % 4}`,
    request_id: `req-${__VU}-${__ITER}-${i}`,
    trace_id: `${__VU.toString(16).padStart(8, '0')}${__ITER.toString(16).padStart(24, '0')}`,
    data: { message: sev === 'ERROR' ? `payment provider timeout after ${1000 + i}ms` : `GET /api/products/${i} completed in ${i % 300}ms` },
    attributes: { run: RUN, route: '/api/products/:id', status: sev === 'ERROR' ? 504 : 200, durationMs: i % 300 },
  };
}

export default function () {
  const events = [];
  for (let i = 0; i < BATCH; i++) events.push(event(i));
  const res = http.post(`${BASE}/api/v1/ingest/logs`, JSON.stringify({ events }), {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
  });
  if (res.status === 202) {
    const body = res.json();
    accepted.add(body.accepted);
    rejected.add(body.rejected.length);
  } else if (res.status === 429) throttled.add(1);
  check(res, { 'status is 202': (r) => r.status === 202 });
}
