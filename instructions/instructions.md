
# Service Health & KPI Integration Guide

## Purpose

Every service on this host participates in a unified monitoring system by exposing a short, structured `<service>.health` file in `~/health` (or `$HEALTH_DIR`) and, for HTTP services, an optional local `/health` endpoint.

Instead of relying solely on whether a process is alive, this lets the central monitoring daemon:
1. Automatically discover your service and understand what it does.
2. Verify that it is actually completing real work (not silently stuck).
3. Track **2–4 key commercial and technical KPIs** over time in a long-term database.
4. Apply service-specific rules when judging errors (for example, ignoring occasional external scraping timeouts while immediately alerting on broken auth or database loss).

---

## Quick Start

Copy `health.js` into your project (or require it from a shared local path). It has **zero npm dependencies**.

### Option A: Background Worker / Daemon (`mode: 'push'`)
Use this for cron-like loops, scrapers, feed builders, and bots (`social`, `bsky-top-nl`, `dgki service block`, `marketing Laio`, etc.).

```js
const { createHealthReporter } = require('./health');

const health = createHealthReporter({
  name: 'social',
  tier: 'standard',
  mode: 'push',
  maxAgeSec: 1800, // Alert if no update in 30 minutes
  description: 'Checks RSS feeds for dgki.nl and wsnext.com and posts updates to Bluesky.',
  dependencies: ['main-laio-feeds'],
  promptInstructions:
    'Occasional timeout or 403 on a single external RSS feed is normal. ' +
    'Alert immediately if Bluesky posting fails (401/403), >50% of feeds fail, or no run finishes within maxAgeSec.',
});

async function runCycle() {
  await health.trackRun(async () => {
    const stats = await checkFeedsAndPost(); // your existing code

    return {
      status: stats.authFailed ? 'error' : stats.feedErrors > stats.feedsChecked / 2 ? 'degraded' : 'ok',
      summary: `Checked ${stats.feedsChecked} feeds, published ${stats.postsPublished} posts`,
      kpis: {
        // Commercial KPIs
        posts_published: {
          value: stats.postsPublished,
          type: 'commercial',
          kind: 'delta',
          unit: 'posts',
          label: 'Social posts published',
        },
        // Technical KPIs
        feeds_checked: {
          value: stats.feedsChecked,
          type: 'technical',
          kind: 'delta',
          unit: 'feeds',
          label: 'RSS feeds checked',
        },
        feed_error_rate_pct: {
          value: stats.feedsChecked ? Math.round((stats.feedErrors / stats.feedsChecked) * 100) : 0,
          type: 'technical',
          kind: 'gauge',
          unit: '%',
          label: 'RSS fetch error rate',
        },
      },
    };
  });
}
```

### Option B: HTTP Server / API (`mode: 'pull'` or `'hybrid'`)
Use this for web apps, dashboards, and APIs (`laio5`, `desnips beta`, `podcaist.com`, `anp-dashboard`, `anp-engine`, `askAI`, `Laio_api`).

```js
const express = require('express');
const { createHealthReporter } = require('./health');

const app = express();

const health = createHealthReporter({
  name: 'laio5',
  tier: 'critical',
  mode: 'hybrid', // writes ~/health/laio5.health AND serves live /health
  maxAgeSec: 3600,
  description: 'Current Laio AI writing platform serving https://laio.pro.',
  dependencies: ['askai'],
  endpoints: {
    localUrl: 'http://127.0.0.1:3011/health',
    publicUrl: 'https://laio.pro',
  },
  promptInstructions:
    'Vital public product. Any HTTP 5xx spike, DB failure, or public URL outage is immediately critical.',
});

// Mount only on localhost or block external access in nginx if desired
app.get('/health', health.httpHandler(async () => {
  const dbOk = await checkDatabase();
  const metrics = await getTodayStats();

  return {
    status: dbOk ? 'ok' : 'error',
    summary: dbOk ? 'Serving laio.pro normally' : 'Database connection failed',
    lastError: dbOk ? null : 'DB ping failed',
    checks: { database: dbOk ? 'ok' : 'down' },
    kpis: {
      articles_written: {
        value: metrics.articlesToday,
        type: 'commercial',
        kind: 'counter',
        unit: 'articles',
        label: 'Articles written today',
      },
      new_users: {
        value: metrics.newUsersToday,
        type: 'commercial',
        kind: 'counter',
        unit: 'users',
        label: 'New signups today',
      },
      avg_response_ms: {
        value: metrics.avgResponseMs,
        type: 'technical',
        kind: 'gauge',
        unit: 'ms',
        label: 'Average API latency',
      },
    },
  };
}));
```

*Tip:* If an HTTP service wants KPIs recorded in the database even when nobody hits `/health`, call `health.report({ kpis: ... })` on a 5-minute `setInterval`, or let the daemon poll `localUrl` every 1–2 minutes (`mode: 'hybrid'`).

---

## Designing Your KPIs (2 to 4 per Service)

Every service should report **2 to 4 KPIs** mixing **commercial** (business/output value) and **technical** (throughput/reliability/latency) metrics. Keep them concise and high-signal.

### KPI Schema
```js
kpi_key: {
  value: 42,                  // number (required)
  type: 'commercial',         // 'commercial' | 'technical'
  kind: 'delta',              // 'delta' | 'counter' | 'gauge'
  unit: 'articles',           // 'articles' | 'pages' | 'users' | 'videos' | 'ms' | '%' | 'count'
  label: 'Human readable name'
}
```

### Choosing the Right `kind` (Important for Long-Term Database Tracking!)
Because the monitor stores samples over weeks and months, always set `kind` accurately:
* **`delta`** — Amount produced *during this single run* (e.g., `pages_fetched: 120` in the last 15-min scrape). The database sums these to get daily/monthly totals.
* **`counter`** — A cumulative counter that resets on a clear boundary (e.g., `articles_written_today: 18` or `total_users: 1420`). The database tracks the daily max/end value.
* **`gauge`** — A point-in-time measurement (e.g., `queue_depth: 4`, `avg_latency_ms: 185`, `error_rate_pct: 2`). The database tracks min/avg/max.

### Example KPIs by Service Type
* **Writing tools (`laio5`, `Laio_4`):** `articles_written` (commercial), `active_users` (commercial), `ai_generation_ms` (technical)
* **Scrapers (`contentscrape`, `bsky-top-nl`):** `pages_fetched` (technical), `new_items_stored` (commercial), `scrape_success_pct` (technical)
* **Site builders (`main Laio Feeds`, `sitemonitor`):** `pages_published` (commercial), `build_duration_ms` (technical), `stale_sources` (technical)
* **Media / Growth (`aivideo`, `marketing Laio`, `podcaist.com`):** `videos_rendered` / `connections_suggested` / `episodes_played` (commercial), `render_failures` (technical)

---

## Configuration Reference

| Field | Required | Description |
| :--- | :--- | :--- |
| `name` | Recommended | Service name. Defaults to runtime name if launched via process manager. |
| `tier` | Recommended | `'critical'` (instant alerts), `'standard'` (alerts on sustained failure), `'legacy'` (daily report focus). |
| `description` | Yes | 1–2 sentences explaining what the service does and who uses it. |
| `mode` | Yes | `'push'` (daemon writes file), `'pull'` (daemon polls `localUrl`), `'hybrid'` (both). |
| `maxAgeSec` | For `push` | Seconds before an un-updated file is flagged stale. Use `null` for on-demand jobs (like `aivideo`). |
| `dependencies` | Optional | List of upstream service slugs (e.g. `['anp-engine']`). Helps root-cause correlation. |
| `endpoints` | For `pull`/`hybrid` | `{ localUrl: 'http://127.0.0.1:PORT/health', publicUrl: 'https://...' }`. |
| `promptInstructions` | Recommended | Plain-English triage rules for the AI monitor: what noise to ignore vs. what breaks the business. |

---

## Rules of Thumb for Developers
1. **Never put secrets** (API keys, passwords, cookies) inside `.health` files or `/health` responses.
2. **Keep `summary` short** (< 150 chars) and `lastError` concise—full stack traces belong in stderr/logs, not the health snapshot.
3. **Never write `maxAgeSec` shorter than your slowest normal run.** If a scrape can take 8 minutes, set `maxAgeSec: 900` (15m), not `300`.
4. **On-demand services** (only triggered manually or via queue) must set `maxAgeSec: null` so idle periods aren't treated as outages.
