# @moooni/browser

Moooni's browser SDK: page views (including SPA navigation), sessions, custom events, logs and error tracking.
Cookie-free, framework-independent, **about 6.5 KB gzipped**, and it never throws into your app.

```bash
npm install @moooni/browser
```

```ts
import Monitor from '@moooni/browser';

Monitor.init({
  endpoint: 'https://monitor.example.com',
  apiKey: 'mk_pub_…',            // a Browser ingestion key
  applicationId: '…',             // optional when the key is bound to an application
  environment: 'production',
  release: '1.0.0',
});

Monitor.track('checkout_completed', { productId: '123', amount: 500 });
Monitor.info('cart opened', { items: 3 });
Monitor.setContext('plan', { tier: 'pro' });
```

Without a bundler:

```html
<script src="https://unpkg.com/@moooni/browser/dist/moooni.global.js"></script>
<script>Moooni.init({ endpoint: 'https://monitor.example.com', apiKey: 'mk_pub_…' });</script>
```

## Errors
Uncaught errors, unhandled promise rejections, failed resource loads and `fetch`/XHR responses with status ≥ 500
are reported automatically and grouped into issues in the dashboard. Breadcrumbs (clicks, navigation, requests,
console warnings/errors) are attached to each error.

```ts
try { await pay(); } catch (err) { Monitor.captureException(err, { tags: { gateway: 'stripe' } }); }
Monitor.captureMessage('Checkout reached an unexpected state', 'warning');
Monitor.addBreadcrumb('cart', 'coupon applied', { code: 'SPRING' });
Monitor.setUser(user.id);   // opaque id only — never an e-mail or name
```

Errors from scripts on other origins appear only as "Script error." unless those scripts are served with CORS
(`crossorigin` attribute + `Access-Control-Allow-Origin`). Frames are marked in-app when they come from the page's
own origin. Upload source maps from CI to see original file names and lines: [guide](../../docs/guides/source-maps.md).

## Performance (tracing)
Set `tracesSampleRate` (0–1, default 0 = off) to record page loads and SPA navigations as transactions: Navigation
Timing phases, resource loads, `fetch`/XHR request spans and **Web Vitals** (LCP, FCP, CLS, INP, TTFB). A transaction
ends after one second without network activity.

Requests to the page's own origin carry a W3C `traceparent` header so your backend's transaction (Node SDK) joins
the same trace. For APIs on other origins list them, and allow the header in their CORS configuration
(`Access-Control-Allow-Headers: traceparent`):

```ts
Monitor.init({ …, tracesSampleRate: 0.2, tracePropagationTargets: ['https://api.example.com'], routeName: (p) => p.replace(/\/\d+/g, '/:id') });
```

## Options
| Option | Default | |
|---|---|---|
| `endpoint`, `apiKey` | — | required |
| `applicationId`, `service`, `environment`, `release` | — | attached to every event |
| `features.pageViews` | `true` | automatic page views, including `pushState`/`replaceState`/`popstate`/`hashchange` |
| `features.analytics` | `true` | set `false` to disable `track()` |
| `features.sessions` | `true` | per-tab session id, rotated after 30 minutes of inactivity (sessionStorage, no cookies) |
| `hashRouting` | `false` | use the URL hash as the route |
| `excludePaths` | `[]` | strings (prefix) or RegExps that never produce page views |
| `features.errors` / `httpErrors` / `resourceErrors` / `breadcrumbs` | `true` | automatic error capture |
| `ignoreErrors` | `[]` | strings (substring) or RegExps matched against `Type: message`; matching errors are dropped |
| `respectDoNotTrack` | `false` | skip analytics when the browser sends Do Not Track |
| `sampleRate` | `1` | fraction of page loads that send analytics |
| `maxEventsPerMinute` | `300` | client-side rate limit (protects against loops) |
| `maxBatchSize` / `flushInterval` / `maxQueueSize` | `20` / `5000` ms / `500` | batching |
| `tracesSampleRate` | `0` | fraction of page loads / navigations recorded as transactions |
| `tracePropagationTargets` | `[]` | other-origin URLs (prefix strings or RegExps) that receive `traceparent` |
| `routeName(path)` | — | transaction name for a path (the server also folds numeric and UUID segments) |
| `beforeSend(event)` | — | return a modified event, or `null` to drop it |
| `debug` | `false` | log SDK problems to the console |

## Delivery
Events are batched and sent with `fetch` (`keepalive`). When the page is hidden or unloaded they go out with
`navigator.sendBeacon`; whatever cannot be sent is kept in `localStorage` (at most 100 events) and retried on the
next page load. `429`/`5xx`/network errors are retried with exponential backoff and jitter, honouring `Retry-After`;
`401`/`403` (revoked key) stops sending for the page.

## Privacy
No cookies or persistent identifiers. The server derives a daily-rotating visitor hash and discards the IP address.
Query strings are not stored except UTM parameters.
