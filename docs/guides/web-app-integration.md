# Add Moooni to your web app

This guide takes a website or single-page app from nothing to page views, custom events and errors in Moooni. It
takes about ten minutes. You need a running Moooni ([self-hosting](self-hosting.md) or [production](production.md))
and its address, below `https://monitor.example.com`.

What you get: page views (including client-side navigation), visitors, referrers and countries, custom events,
uncaught errors with breadcrumbs, and optionally Web Vitals and page-load traces. No cookies are set.

## 1. Create a Website application

In Moooni, open **Projects** → your project → **Applications** → **New application**. Choose the type **Website** and
enter the site's address. The application keeps this site's analytics apart from other sites in the same project.

## 2. Create a Browser key

On the same project page, open **Ingestion keys** → **New key**:

- **Type:** Browser (public, write-only).
- **Bind to application:** the Website application from step 1.
- **Allowed origins:** the exact origins your pages are served from, scheme, host and port, without a path:
  `https://shop.example.com`, `https://www.shop.example.com`. Requests from any other origin are refused with
  `403 Origin not allowed for this key`.

Copy the key (`mk_pub_…`); it is shown once. A Browser key can only send data, so it is safe to ship in your
JavaScript. Use a separate key for local development (allowed origin `http://localhost:5173`, or whatever your dev
server uses) so development traffic stays out of production numbers, or set `environment` (step 4) and filter on it.

## 3. Install the SDK

```sh
npm install @moooni/browser        # or pnpm add / yarn add
```

Or, without a build step, load the script and call `Moooni.init` (shown in step 4):

```html
<script src="https://unpkg.com/@moooni/browser/dist/moooni.global.js"></script>
```

To serve the file yourself instead of from a CDN, copy `dist/moooni.global.js` from the package into your site's
static files and point the `src` at it.

**From a Moooni checkout, without the npm registry:**
```sh
pnpm --filter @moooni/browser build
cd packages/sdk-browser && pnpm pack          # creates moooni-browser-<version>.tgz
# in your app:
npm install /path/to/moooni-browser-<version>.tgz
```
The script-tag build is `packages/sdk-browser/dist/moooni.global.js` after the build.

## 4. Start it once, in the browser

Call `init` **once per page load, as early as possible, and only in the browser**: in your app's entry file, at
module level, not inside a component (a second `init` replaces the first and records the landing page again). Then
hook the framework's error handler, because most frameworks catch errors in components themselves and the SDK's
global handler never sees them.

The options are the same everywhere:

```ts
Monitor.init({
  endpoint: 'https://monitor.example.com',
  apiKey: 'mk_pub_…',
  environment: 'production',      // shown and filterable in Moooni
  release: '1.4.2',               // e.g. the git commit; groups errors per release, needed for source maps
});
```

Put the endpoint and key in your build's environment variables if you like (`VITE_…`, `NEXT_PUBLIC_…`); the key is
public either way.

### Plain HTML

```html
<script src="/moooni.global.js"></script>
<script src="/moooni-init.js"></script>
```
```js
// moooni-init.js (a file rather than an inline script, so a strict CSP can allow it)
Moooni.init({ endpoint: 'https://monitor.example.com', apiKey: 'mk_pub_…', environment: 'production' });
```

### Vue 3 (Vite)

```ts
// src/main.ts
import { createApp } from 'vue';
import Monitor from '@moooni/browser';
import App from './App.vue';

Monitor.init({
  endpoint: import.meta.env.VITE_MOOONI_ENDPOINT,
  apiKey: import.meta.env.VITE_MOOONI_KEY,
  environment: import.meta.env.MODE,
});

const app = createApp(App);
app.config.errorHandler = (err) => Monitor.captureException(err);   // errors in components and event handlers
app.mount('#app');
```
Vue Router navigation is tracked automatically (it uses the History API).

### React (Vite, React 19)

```tsx
// src/main.tsx
import { createRoot } from 'react-dom/client';
import Monitor from '@moooni/browser';
import App from './App';

Monitor.init({ endpoint: import.meta.env.VITE_MOOONI_ENDPOINT, apiKey: import.meta.env.VITE_MOOONI_KEY });

createRoot(document.getElementById('root')!, {
  onCaughtError: (error) => Monitor.captureException(error),   // errors your error boundaries caught
}).render(<App />);
```
Uncaught render errors reach the SDK's global handler without extra code. React Router navigation is tracked
automatically.

### Next.js (App Router)

```tsx
// app/moooni.tsx
'use client';
import Monitor from '@moooni/browser';

if (typeof window !== 'undefined') {
  Monitor.init({ endpoint: process.env.NEXT_PUBLIC_MOOONI_ENDPOINT!, apiKey: process.env.NEXT_PUBLIC_MOOONI_KEY! });
}

export default function Moooni() {
  return null;
}
```
```tsx
// app/layout.tsx: render <Moooni /> once, inside <body>
import Moooni from './moooni';
// …
<body><Moooni />{children}</body>
```
```tsx
// app/error.tsx: errors caught by Next's error boundary
'use client';
import { useEffect } from 'react';
import Monitor from '@moooni/browser';
export default function Error({ error, reset }: { error: Error; reset: () => void }) {
  useEffect(() => Monitor.captureException(error), [error]);
  return <button onClick={reset}>Try again</button>;
}
```
For your Node.js server code (route handlers, server actions), use [`@moooni/node`](../../packages/sdk-node/README.md)
with a Server key.

### Nuxt 3

```ts
// plugins/moooni.client.ts (".client" keeps it out of server rendering)
import Monitor from '@moooni/browser';

export default defineNuxtPlugin((nuxtApp) => {
  const config = useRuntimeConfig().public;
  Monitor.init({ endpoint: config.moooniEndpoint, apiKey: config.moooniKey });
  nuxtApp.hook('vue:error', (err) => Monitor.captureException(err));
});
```
With `runtimeConfig: { public: { moooniEndpoint: '', moooniKey: '' } }` in `nuxt.config.ts`, set through
`NUXT_PUBLIC_MOOONI_ENDPOINT` and `NUXT_PUBLIC_MOOONI_KEY`.

### Angular

```ts
// src/main.ts
import { ErrorHandler } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import Monitor from '@moooni/browser';
import { AppComponent } from './app/app.component';

Monitor.init({ endpoint: 'https://monitor.example.com', apiKey: 'mk_pub_…' });

class MoooniErrorHandler implements ErrorHandler {
  handleError(error: unknown) {
    Monitor.captureException(error);
    console.error(error);
  }
}

bootstrapApplication(AppComponent, { providers: [{ provide: ErrorHandler, useClass: MoooniErrorHandler }] });
```

**What has been run:** the plain HTML setup (with and without a strict CSP) and the Vue 3 + Vite setup, in Chromium
against a production-profile Moooni (page views including client-side navigation, custom events and errors arrived,
tagged with the application). The React, Next.js, Nuxt and Angular snippets follow those frameworks' documented
APIs but are not run in Moooni's tests.

## 5. Check that data arrives

1. Open your site in a normal browser window and click around.
2. In the browser's developer tools, Network tab: requests to `…/api/v1/ingest/events` answer **202**.
3. In Moooni: **Analytics** shows the visit within a few seconds (realtime counts the last 5 minutes). Events
   from `Monitor.track` appear under custom events.
4. Errors: run `setTimeout(() => { throw new Error('Moooni test') })` in the console; it appears under **Issues**.

Add `debug: true` to `init` while setting up: the SDK then logs its problems to the console.

## Send your own events

```ts
Monitor.track('signup_completed', { plan: 'pro' });        // custom event (goals and funnels can use it)
Monitor.info('cart opened', { items: 3 });                  // log line, searchable under Logs
Monitor.captureException(err, { tags: { area: 'checkout' } });
Monitor.setUser(user.id);                                    // opaque id only, never an e-mail address or name
```
All options and methods: [browser SDK reference](../../packages/sdk-browser/README.md).

## Content Security Policy

If your site sends a `Content-Security-Policy`, allow the Moooni address in `connect-src` (the SDK sends with
`fetch` and `sendBeacon`), and, with the script tag, the script's origin in `script-src`:

```
connect-src 'self' https://monitor.example.com;
script-src 'self' https://unpkg.com;      # only when loading the script from unpkg
```
Without it the browser blocks every request and the console says it "violates the following Content Security
Policy directive: connect-src".

## Optional next steps

- **Readable stack traces:** upload source maps from CI and set `release` ([source maps](source-maps.md)).
- **Performance:** `tracesSampleRate: 0.2` records page loads, Web Vitals and API calls; with
  `tracePropagationTargets` your backend's traces join the same trace
  ([browser SDK](../../packages/sdk-browser/README.md#performance-tracing)).
- **Goals and funnels:** define them in Analytics on pages or custom events
  ([website analytics](website-analytics.md)).
- **Internal traffic:** list office or VPN addresses in the application's `excludedIps` (through the API for now:
  `PATCH /api/v1/applications/{id}`) to leave them out of analytics.

## Privacy

The SDK sets no cookies and stores no identifier between visits; a per-tab session id lives in `sessionStorage`.
The server counts visitors with a hash that changes daily and does not keep IP addresses
([privacy model](website-analytics.md#privacy-model)). Query strings are dropped except UTM parameters. Whether your
site needs consent for this depends on the rules that apply to you; set `respectDoNotTrack: true` to skip analytics
for visitors who send Do Not Track.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `403 Origin not allowed for this key` | The page's origin is not on the key's allowed origins. Origins must match exactly, including `www.`, the scheme and the port. |
| `401` | Wrong, revoked or expired key. After a 401 or 403 the SDK stops sending until the page reloads. |
| Page views refused, but a key works for logs | It is a Server key. Browsers need a Browser key; revoke a Server key that was shipped in public JavaScript. |
| Requests blocked, console mentions Content Security Policy | Add the Moooni address to `connect-src` (above). |
| Errors arrive, but no page views or events | Analytics ignores bots, and that includes headless and automated browsers (Playwright, Puppeteer, `HeadlessChrome`) and crawler user agents. Test in a normal browser. Also check `respectDoNotTrack`, `sampleRate` and `excludePaths`. |
| Nothing at all, no requests in the Network tab | `init` did not run (check for `[moooni]` messages with `debug: true`), or an ad or privacy blocker removed the requests. Serving Moooni under your own domain makes blocking less likely. |
| Requests fail with a certificate error | The Moooni address must have a certificate the visitor's browser trusts. |
| Errors show only "Script error." | The error came from a script on another origin. Serve it with `crossorigin` and `Access-Control-Allow-Origin`. |
| Stack traces show minified code | Upload source maps and set the same `release` in `init` ([source maps](source-maps.md)). |
| Development visits in production numbers | Use a separate key or `environment` for development. |
