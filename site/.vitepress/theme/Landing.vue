<script setup lang="ts">
import { withBase } from 'vitepress';

const deploy = `cat > .env <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 24)
MOOONI_ENCRYPTION_KEY=$(openssl rand -base64 32)
EOF
docker compose up -d --build`;

const init = `import Monitor from '@moooni/browser';

Monitor.init({
  endpoint: 'https://monitor.example.com',
  apiKey: 'mk_pub_…',
});`;

const watches = [
  ['Errors', 'Grouped into issues, with readable stack traces from your source maps, breadcrumbs, and a warning when a fixed error comes back in a new release.'],
  ['Logs', 'Structured logs from your apps and containers, searchable, with a live tail.'],
  ['Website analytics', 'Visitors, pages, referrers, countries, goals and funnels, counted without cookies.'],
  ['Servers and containers', 'CPU, memory, disks, network and Docker containers, from one small agent on each server.'],
  ['Uptime', 'HTTP, TCP and DNS checks from your own servers, with certificate expiry warnings and SLA reports.'],
  ['Performance', 'Page loads, Web Vitals and slow requests, traced from the browser through your backend.'],
  ['Application metrics', 'Counters, gauges and histograms from OpenTelemetry, as rates and percentiles, grouped by any attribute.'],
  ['Alerts and incidents', 'Rules on any of the above, sent by e-mail, Slack, Microsoft Teams, Discord, Telegram or webhook, with an incident timeline.'],
] as const;
</script>

<template>
  <div class="landing-wrap">
  <div class="landing">
    <section class="hero">
      <div class="moon" aria-hidden="true"><span /><span /><span /></div>
      <h1>Know when your app breaks, on a server you own.</h1>
      <p class="lead">
        Moooni collects errors, logs, website analytics, server metrics, uptime checks and traces in one self-hosted
        dashboard, and tells you when something needs attention.
      </p>
      <div class="actions">
        <a class="button primary" :href="withBase('/docs/guides/self-hosting')">Deploy Moooni</a>
        <a class="button" :href="withBase('/docs/guides/web-app-integration')">Add it to your web app</a>
      </div>
    </section>

    <section>
      <h2>Running in two minutes</h2>
      <p>One container and PostgreSQL. You need Docker with Compose and a checkout of the repository.</p>
      <pre><code>{{ deploy }}</code></pre>
      <p>
        Then open <code>http://localhost:3000</code> and create the first administrator. For many servers or heavy
        traffic, the <a :href="withBase('/docs/guides/production')">production setup</a> adds ClickHouse, Redis and
        HTTPS.
      </p>
    </section>

    <section>
      <h2>Add it to your web app</h2>
      <ol class="steps">
        <li>In your Moooni project, create a <strong>Website</strong> application and a <strong>Browser</strong> key limited to your site's address.</li>
        <li>Install the SDK: <code>npm install @moooni/browser</code>, or load it with a script tag.</li>
        <li>Start it once when your app loads. Page views, errors and Web Vitals are then sent on their own.</li>
      </ol>
      <pre><code>{{ init }}</code></pre>
      <p>
        <a :href="withBase('/docs/guides/web-app-integration')">Read the integration guide</a>, with setups for plain HTML,
        Vue, React, Next.js, Nuxt and Angular, a checklist to confirm data arrives, and fixes for common problems.
        Backends: the <a :href="withBase('/packages/sdk-node/')">Node.js SDK</a>, or
        <a :href="withBase('/docs/guides/opentelemetry')">OpenTelemetry</a> for ASP.NET, Java, Python, Go and any other
        language.
      </p>
    </section>

    <section>
      <h2>What it watches</h2>
      <dl class="watches">
        <template v-for="[name, text] in watches" :key="name">
          <dt>{{ name }}</dt>
          <dd>{{ text }}</dd>
        </template>
      </dl>
    </section>

    <section>
      <h2>Your data stays with you</h2>
      <p>
        Moooni runs on your own servers and sends data only where you tell it to, such as your alert channels. Visitor
        countries come from a local database, IP addresses are never stored, and the SDK sets no cookies. Teams get roles and per-project access, single
        sign-on, two-factor sign-in, an audit log, and your own name and colours on the dashboard.
      </p>
      <p class="more">
        <a :href="withBase('/docs/')">Documentation</a>
        <a :href="withBase('/docs/guides/production-checklist')">Production checklist</a>
        <a :href="withBase('/docs/security')">Security model</a>
        <a :href="withBase('/docs/guides/api')">REST API</a>
      </p>
    </section>
  </div>
  </div>
</template>

<style scoped>
/* The moon hangs past the column; clip it at the page edge instead of letting the page scroll sideways. */
.landing-wrap {
  overflow-x: clip;
}
.landing {
  max-width: 72ch;
  margin: 0 auto;
  padding: 0 24px 96px;
  font-size: 17px;
  line-height: 1.65;
}

.hero {
  position: relative;
  padding: 96px 0 72px;
}
.hero h1 {
  position: relative;
  max-width: 15ch;
  margin: 0;
  font-size: clamp(40px, 7vw, 64px);
  line-height: 1.04;
  font-weight: 800;
  letter-spacing: -0.035em;
  color: var(--vp-c-text-1);
}
.lead {
  position: relative;
  max-width: 54ch;
  margin: 28px 0 0;
  font-size: 19px;
  color: var(--vp-c-text-2);
}

/* The one bold element: a full moon rising behind the headline. */
.moon {
  position: absolute;
  top: 56px;
  right: -330px;
  width: 300px;
  height: 300px;
  border-radius: 50%;
  background: radial-gradient(circle at 38% 36%, #f7cd5f 0%, var(--m-lunar) 55%, var(--m-lunar-deep) 100%);
}
.moon span {
  position: absolute;
  border-radius: 50%;
  background: var(--m-lunar-deep);
  opacity: 0.35;
}
.moon span:nth-child(1) { width: 53px; height: 53px; top: 77px; left: 58px; }
.moon span:nth-child(2) { width: 87px; height: 87px; top: 158px; left: 142px; }
.moon span:nth-child(3) { width: 28px; height: 28px; top: 58px; left: 175px; }
.dark .moon {
  box-shadow: 0 0 120px rgba(240, 180, 41, 0.25);
}

.actions {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 36px;
}
.button {
  display: inline-block;
  padding: 11px 20px;
  border: 2px solid var(--vp-c-text-1);
  border-radius: 6px;
  font-weight: 600;
  color: var(--vp-c-text-1);
  text-decoration: none;
  background: var(--vp-c-bg);
}
.button.primary {
  background: var(--vp-button-brand-bg);
  color: var(--vp-button-brand-text, #fff);
  border-color: var(--vp-button-brand-bg);
}
.button:hover {
  background: var(--vp-c-bg-soft);
}
.button.primary:hover {
  background: var(--vp-button-brand-hover-bg);
}

section + section {
  padding-top: 56px;
  border-top: 1px solid var(--vp-c-divider);
  margin-top: 56px;
}
.hero + section {
  margin-top: 0;
}
h2 {
  margin: 0 0 16px;
  font-size: 28px;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.2;
}
p {
  margin: 0 0 16px;
}
a:not(.button) {
  color: var(--vp-c-brand-1);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 3px;
}
a:focus-visible {
  outline: 3px solid var(--m-lunar);
  outline-offset: 3px;
}
code {
  font-family: var(--vp-font-family-mono);
  font-size: 0.88em;
}
p code,
li code {
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--vp-code-block-bg);
}
pre {
  margin: 20px 0 24px;
  padding: 18px 20px;
  overflow-x: auto;
  border-radius: 8px;
  background: var(--vp-code-block-bg);
  font-size: 14px;
  line-height: 1.6;
}

.steps {
  margin: 0;
  padding-left: 1.4em;
  list-style: decimal;
}
.steps li {
  margin-bottom: 8px;
  padding-left: 4px;
}
.steps li::marker {
  font-weight: 700;
}

.watches {
  display: grid;
  grid-template-columns: minmax(10ch, 13rem) 1fr;
  gap: 14px 28px;
  margin: 0;
}
.watches dt {
  font-weight: 700;
}
.watches dd {
  margin: 0;
  color: var(--vp-c-text-2);
}

.more {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
  margin-top: 28px;
}

/* Narrower than column + moon: the moon rises above the headline instead of beside it. */
@media (max-width: 1380px) {
  .hero {
    padding-top: 230px;
  }
  .moon {
    top: 24px;
    right: -40px;
    width: 190px;
    height: 190px;
  }
  .moon span:nth-child(1) { width: 34px; height: 34px; top: 48px; left: 37px; }
  .moon span:nth-child(2) { width: 55px; height: 55px; top: 100px; left: 90px; }
  .moon span:nth-child(3) { width: 18px; height: 18px; top: 37px; left: 111px; }
}

@media (max-width: 720px) {
  .landing {
    font-size: 16px;
  }
  .hero {
    padding-top: 180px;
  }
  .moon {
    top: 16px;
    right: -30px;
    width: 150px;
    height: 150px;
  }
  .moon span:nth-child(1) { width: 27px; height: 27px; top: 38px; left: 29px; }
  .moon span:nth-child(2) { width: 43px; height: 43px; top: 79px; left: 71px; }
  .moon span:nth-child(3) { width: 14px; height: 14px; top: 29px; left: 88px; }
  .watches {
    grid-template-columns: 1fr;
    gap: 4px;
  }
  .watches dd {
    margin-bottom: 12px;
  }
}
</style>
