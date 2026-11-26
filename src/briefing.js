'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const { getBriefingData } = require('./db');
const { generateBriefingText } = require('./aiClient');
const { parseAiResponse } = require('./robustJsonParser');

const HEALTH_DIR = process.env.HEALTH_DIR || path.join(os.homedir(), 'health');

function getFallbackHostMetrics() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const ramUsedPct = Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10;
  const load1m = Math.round(os.loadavg()[0] * 100) / 100;

  let diskUsedPct = null;
  try {
    const st = fs.statfsSync('/');
    const total = st.blocks * st.bsize;
    const avail = st.bavail * st.bsize;
    diskUsedPct = total > 0 ? Math.round(((total - avail) / total) * 1000) / 10 : null;
  } catch {
    diskUsedPct = null;
  }

  return {
    hostname: os.hostname(),
    cpus: os.cpus().length,
    load1m,
    ramUsedPct,
    ramTotalGb: Math.round((totalMem / 1024 / 1024 / 1024) * 10) / 10,
    diskUsedPct,
  };
}

function durationMinutes(startIso, endIso) {
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.round((b - a) / 60000));
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function pad(str, len) {
  const s = String(str ?? '');
  if (len <= 0) return '';
  if (s.length > len) return len === 1 ? '…' : `${s.slice(0, len - 1)}…`;
  return s.padEnd(len, ' ');
}

function formatNum(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '-';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n * 10) / 10);
}

function isHealthFileOnDisk(slug, liveBySlug) {
  if (liveBySlug.has(slug)) return true;
  try {
    return fs.existsSync(path.join(HEALTH_DIR, `${slug}.health`));
  } catch {
    return false;
  }
}

function classifyPresence(svc, allTime, onDisk) {
  const nowMs = Date.now();
  const firstSeenIso = allTime?.first_recorded_at || svc.firstSeenAt;
  const firstMs = firstSeenIso ? Date.parse(firstSeenIso) : nowMs;
  const lastMs = svc.lastSeenAt ? Date.parse(svc.lastSeenAt) : firstMs;

  const historyDays = Number.isFinite(firstMs) ? round1(Math.max(0, (nowMs - firstMs) / 86400000)) : 0;
  const hoursSinceLastSeen = Number.isFinite(lastMs) ? round1(Math.max(0, (nowMs - lastMs) / 3600000)) : 0;
  const totalSnapshotsAllTime = allTime?.total_snapshots ?? 0;
  const isEstablished = svc.tier === 'critical' || (historyDays >= 3 && totalSnapshotsAllTime >= 100);

  let classification = 'active';
  if (!onDisk) {
    classification = isEstablished ? 'ghost_alert' : 'ghost_dev';
  } else if (hoursSinceLastSeen > 2) {
    classification = isEstablished ? 'stale_alert' : 'stale_dev';
  }

  return {
    onDisk,
    historyDays,
    totalSnapshotsAllTime,
    hoursSinceLastSeen,
    isEstablished,
    classification, // 'active' | 'ghost_alert' | 'ghost_dev' | 'stale_alert' | 'stale_dev'
  };
}

function buildDossier({ hours = 24, liveState = null, uptimeSec = null } = {}) {
  const dbData = getBriefingData(hours);

  const liveBySlug = new Map((liveState?.services || []).map((s) => [s.slug, s]));
  const allTimeBySlug = new Map(dbData.allTimeStats.map((s) => [s.slug, s]));
  const latestSnapBySlug = new Map(dbData.latestSnapshots.map((s) => [s.slug, s]));
  const rollupBySlug = new Map(dbData.snapshotRollups.map((s) => [s.slug, s]));
  const prevRollupBySlug = new Map(dbData.prevSnapshotRollups.map((s) => [s.slug, s]));
  const restartsBySlug = new Map((dbData.restartDeltas || []).map((r) => [r.slug, r]));

  const lastErrorsBySlug = new Map();
  for (const row of dbData.windowLastErrors || []) {
    if (!lastErrorsBySlug.has(row.slug)) lastErrorsBySlug.set(row.slug, []);
    lastErrorsBySlug.get(row.slug).push({
      message: row.last_error,
      hits: row.hits,
      lastSeenAt: row.last_seen_at,
    });
  }

  const latestKpiMap = new Map();
  for (const k of dbData.latestKpis) {
    latestKpiMap.set(`${k.slug}:${k.kpi_key}`, k.latest_val);
  }

  const prevKpiMap = new Map();
  for (const k of dbData.prevKpiRollups) {
    prevKpiMap.set(`${k.slug}:${k.kpi_key}`, k);
  }

  const kpisBySlug = new Map();
  for (const k of dbData.kpiRollups) {
    if (!kpisBySlug.has(k.slug)) kpisBySlug.set(k.slug, []);
    const latestVal = latestKpiMap.get(`${k.slug}:${k.kpi_key}`);
    const prev = prevKpiMap.get(`${k.slug}:${k.kpi_key}`);
    const current = latestVal ?? k.max_val;

    let prevBaseline = null;
    let deltaVsPrevPct = null;
    if (prev && prev.samples >= 3) {
      prevBaseline = k.kpi_kind === 'gauge' ? prev.avg_val : prev.max_val;
      const currentCmp = k.kpi_kind === 'gauge' ? k.avg_val : current;
      if (typeof prevBaseline === 'number' && prevBaseline > 0 && typeof currentCmp === 'number') {
        deltaVsPrevPct = Math.round(((currentCmp - prevBaseline) / prevBaseline) * 100);
      }
    }

    kpisBySlug.get(k.slug).push({
      key: k.kpi_key,
      label: k.label || k.kpi_key,
      type: k.kpi_type,
      kind: k.kpi_kind,
      unit: k.unit || 'count',
      current,
      min: k.min_val,
      avg: k.avg_val,
      max: k.max_val,
      windowGain: k.kpi_kind === 'counter' ? round1(k.max_val - k.min_val) : null,
      prevBaseline,
      deltaVsPrevPct,
      samples: k.samples,
    });
  }

  const seenSlugs = new Set();
  const serviceList = [];

  for (const svc of dbData.services) {
    seenSlugs.add(svc.slug);
    const onDisk = isHealthFileOnDisk(svc.slug, liveBySlug);
    const presence = classifyPresence(svc, allTimeBySlug.get(svc.slug), onDisk);
    serviceList.push(
      buildServiceEntry(
        svc,
        presence,
        liveBySlug.get(svc.slug),
        latestSnapBySlug.get(svc.slug),
        rollupBySlug.get(svc.slug),
        prevRollupBySlug.get(svc.slug),
        restartsBySlug.get(svc.slug),
        lastErrorsBySlug.get(svc.slug),
        kpisBySlug.get(svc.slug)
      )
    );
  }

  for (const [slug, live] of liveBySlug.entries()) {
    if (seenSlugs.has(slug)) continue;
    const svc = {
      slug,
      name: live.name || slug,
      tier: live.tier || 'standard',
      mode: live.mode || 'unknown',
      description: '',
      dependencies: [],
      promptInstructions: '',
      firstSeenAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    const presence = classifyPresence(svc, allTimeBySlug.get(slug), true);
    serviceList.push(
      buildServiceEntry(
        svc,
        presence,
        live,
        latestSnapBySlug.get(slug),
        rollupBySlug.get(slug),
        prevRollupBySlug.get(slug),
        restartsBySlug.get(slug),
        lastErrorsBySlug.get(slug),
        kpisBySlug.get(slug)
      )
    );
  }

  const activeServices = serviceList.filter((s) => s.presence.classification === 'active');
  const healthyCount = activeServices.filter((s) => s.current.overallState === 'ok').length;
  const degradedCount = activeServices.filter((s) => s.current.overallState === 'degraded').length;
  const errorCount = activeServices.filter((s) => s.current.overallState === 'error').length;
  const ghostAlertCount = serviceList.filter((s) => s.presence.classification === 'ghost_alert' || s.presence.classification === 'stale_alert').length;
  const ghostDevCount = serviceList.filter((s) => s.presence.classification === 'ghost_dev' || s.presence.classification === 'stale_dev').length;

  return {
    generatedAt: new Date().toISOString(),
    windowHours: dbData.windowHours,
    collectedAt: liveState?.collectedAt || null,
    host: {
      ...(liveState?.host || getFallbackHostMetrics()),
      pm2Available: liveState?.pm2Available ?? null,
      watchdogUptimeSec: uptimeSec ?? Math.floor(process.uptime()),
    },
    overview: {
      totalServices: serviceList.length,
      activeCount: activeServices.length,
      healthyCount,
      degradedCount,
      errorCount,
      ghostAlertCount,
      ghostDevCount,
      openIncidentsCount: dbData.openIncidents.length,
      resolvedIncidentsInWindowCount: dbData.resolvedIncidents.length,
    },
    services: serviceList,
    openIncidents: dbData.openIncidents.map((inc) => ({
      slug: inc.slug,
      severity: inc.severity,
      title: inc.title,
      detail: inc.detail,
      openedAt: inc.opened_at,
      lastSeenAt: inc.last_seen_at,
    })),
    resolvedIncidents: dbData.resolvedIncidents.map((inc) => ({
      slug: inc.slug,
      severity: inc.severity,
      title: inc.title,
      detail: inc.detail,
      openedAt: inc.opened_at,
      resolvedAt: inc.resolved_at,
      durationMin: durationMinutes(inc.opened_at, inc.resolved_at),
    })),
    recentErrorLogs: dbData.recentErrors.slice(0, 15).map((e) => ({
      slug: e.slug,
      totalCount: e.total_count,
      lastDelta: e.last_delta,
      lastSeenAt: e.last_seen_at,
      pattern: e.normalized_pattern,
      sample: String(e.sample_raw || '').replace(/\s+/g, ' ').slice(0, 180),
    })),
  };
}

function buildServiceEntry(
  svc,
  presence,
  live,
  latestSnap,
  rollup,
  prevRollup,
  restartStats,
  recentLastErrors = [],
  dbKpis = []
) {
  const overallState = !presence.onDisk
    ? 'missing'
    : (live?.overallState || latestSnap?.overall_state || 'unknown');

  const restartsObserved = restartStats?.restarts_observed ?? 0;

  const upCount = rollup ? (rollup.up_count ?? rollup.ok_count ?? 0) : 0;
  const uptimePct =
    rollup && rollup.samples > 0
      ? round1((upCount / rollup.samples) * 100)
      : null;

  const currentMemMb = live?.pm2?.memoryMb ?? latestSnap?.memory_mb ?? null;
  const memDriftMb =
    rollup && Number.isFinite(rollup.early_avg_memory_mb) && Number.isFinite(rollup.late_avg_memory_mb)
      ? round1(rollup.late_avg_memory_mb - rollup.early_avg_memory_mb)
      : null;
  const memDriftPct =
    memDriftMb !== null && rollup.early_avg_memory_mb > 0
      ? Math.round((memDriftMb / rollup.early_avg_memory_mb) * 100)
      : null;

  const latDriftMs =
    rollup && Number.isFinite(rollup.early_avg_latency_ms) && Number.isFinite(rollup.late_avg_latency_ms)
      ? Math.round(rollup.late_avg_latency_ms - rollup.early_avg_latency_ms)
      : null;

  // Previous window comparisons
  let vsPreviousWindow = null;
  if (prevRollup && prevRollup.samples >= 3) {
    const prevUpCount = prevRollup.up_count ?? prevRollup.ok_count ?? 0;
    const prevUptimePct = round1((prevUpCount / prevRollup.samples) * 100);
    vsPreviousWindow = {
      prevSamples: prevRollup.samples,
      prevUptimePct,
      uptimeDeltaPts: uptimePct !== null ? round1(uptimePct - prevUptimePct) : null,
      prevRestartsObserved: restartStats?.prev_restarts_observed ?? 0,
      prevAvgLatencyMs: prevRollup.avg_latency_ms,
      latencyDeltaMs:
        rollup && Number.isFinite(rollup.avg_latency_ms) && Number.isFinite(prevRollup.avg_latency_ms)
          ? Math.round(rollup.avg_latency_ms - prevRollup.avg_latency_ms)
          : null,
      prevAvgMemoryMb: prevRollup.avg_memory_mb,
      memoryDeltaMb:
        rollup && Number.isFinite(rollup.avg_memory_mb) && Number.isFinite(prevRollup.avg_memory_mb)
          ? round1(rollup.avg_memory_mb - prevRollup.avg_memory_mb)
          : null,
    };
  }

  // Merge KPIs
  const dbKpiMap = new Map(dbKpis.map((k) => [k.key, k]));
  const mergedKpis = [];
  if (live?.kpis && Object.keys(live.kpis).length > 0) {
    for (const [key, k] of Object.entries(live.kpis)) {
      const hist = dbKpiMap.get(key);
      mergedKpis.push({
        key,
        label: k.label || hist?.label || key,
        type: k.type || hist?.type || 'technical',
        kind: k.kind || hist?.kind || 'gauge',
        unit: k.unit || hist?.unit || 'count',
        current: k.value,
        min: hist?.min ?? k.value,
        avg: hist?.avg ?? k.value,
        max: hist?.max ?? k.value,
        windowGain: hist?.windowGain ?? null,
        prevBaseline: hist?.prevBaseline ?? null,
        deltaVsPrevPct: hist?.deltaVsPrevPct ?? null,
        samples: hist?.samples ?? 1,
      });
    }
  } else {
    mergedKpis.push(...dbKpis);
  }

  // Deterministic drift / early-warning signals
  const driftSignals = [];
  if (presence.classification === 'ghost_alert') {
    driftSignals.push(`CRITICAL GHOST: .health file vanished after ${presence.historyDays}d history (${presence.totalSnapshotsAllTime} snaps), silent for ${presence.hoursSinceLastSeen}h`);
  } else if (presence.classification === 'stale_alert') {
    driftSignals.push(`STALE ESTABLISHED SERVICE: No update in ${presence.hoursSinceLastSeen}h (history ${presence.historyDays}d)`);
  } else if (presence.classification === 'ghost_dev' || presence.classification === 'stale_dev') {
    driftSignals.push(`Likely dev/test service: limited history (${presence.historyDays}d, ${presence.totalSnapshotsAllTime} snaps), last seen ${presence.hoursSinceLastSeen}h ago`);
  }

  if (memDriftMb !== null && memDriftMb >= 25 && (memDriftPct ?? 0) >= 20) {
    driftSignals.push(`Memory creep: +${memDriftMb}MB (+${memDriftPct}%) over window (${rollup.early_avg_memory_mb}MB -> ${rollup.late_avg_memory_mb}MB, max ${rollup.max_memory_mb}MB)`);
  } else if (vsPreviousWindow?.memoryDeltaMb >= 30 && prevRollup.avg_memory_mb > 0 && (vsPreviousWindow.memoryDeltaMb / prevRollup.avg_memory_mb) >= 0.25) {
    driftSignals.push(`Memory up +${vsPreviousWindow.memoryDeltaMb}MB vs prior window`);
  }

  if (latDriftMs !== null && latDriftMs >= 200 && rollup.early_avg_latency_ms > 0 && (latDriftMs / rollup.early_avg_latency_ms) >= 0.35) {
    driftSignals.push(`Latency creep: +${latDriftMs}ms within window (${rollup.early_avg_latency_ms}ms -> ${rollup.late_avg_latency_ms}ms)`);
  } else if (vsPreviousWindow?.latencyDeltaMs >= 250 && prevRollup.avg_latency_ms > 0 && (vsPreviousWindow.latencyDeltaMs / prevRollup.avg_latency_ms) >= 0.35) {
    driftSignals.push(`Latency up +${vsPreviousWindow.latencyDeltaMs}ms vs prior window`);
  }

  if (restartsObserved >= 2) {
    driftSignals.push(`Restart churn: ${restartsObserved} PM2 restarts in window`);
  }

  for (const k of mergedKpis) {
    if (k.type === 'commercial' && k.deltaVsPrevPct !== null && k.deltaVsPrevPct <= -45 && k.prevBaseline >= 5) {
      driftSignals.push(`Output drop on ${k.key}: ${k.deltaVsPrevPct}% vs prior window (${k.current} vs ${k.prevBaseline})`);
    }
  }

  return {
    slug: svc.slug,
    name: svc.name,
    tier: svc.tier,
    mode: svc.mode,
    description: svc.description,
    dependencies: svc.dependencies,
    promptInstructions: svc.promptInstructions,
    presence,
    current: {
      overallState,
      issues: live?.issues || [],
      pm2Status: live?.pm2?.status || latestSnap?.pm2_status || 'unknown',
      memoryMb: currentMemMb,
      cpuPct: live?.pm2?.cpuPct ?? latestSnap?.cpu_pct ?? null,
      probeOk: live?.probe ? live.probe.ok : null,
      probeHttpStatus: live?.probe?.httpStatus ?? latestSnap?.http_status ?? null,
      probeLatencyMs: live?.probe?.latencyMs ?? latestSnap?.latency_ms ?? null,
      heartbeatStatus: latestSnap?.heartbeat_status || null,
      heartbeatAgeSec: live?.heartbeatAgeSec ?? latestSnap?.heartbeat_age_sec ?? null,
      maxAgeSec: live?.maxAgeSec ?? null,
      summary: live?.summary || latestSnap?.summary || '',
      lastError: live?.lastError || latestSnap?.last_error || null,
      lastRecordedAt: latestSnap?.recorded_at || null,
    },
    recentLastErrors: recentLastErrors.slice(0, 10),
    windowStats: rollup
      ? {
          samples: rollup.samples,
          uptimePct,
          okCount: rollup.ok_count,
          degradedCount: rollup.degraded_count,
          errorCount: rollup.error_count,
          restartsObserved,
          avgLatencyMs: rollup.avg_latency_ms,
          maxLatencyMs: rollup.max_latency_ms,
          latDriftMs,
          avgMemoryMb: rollup.avg_memory_mb,
          maxMemoryMb: rollup.max_memory_mb,
          earlyAvgMemoryMb: rollup.early_avg_memory_mb,
          lateAvgMemoryMb: rollup.late_avg_memory_mb,
          memDriftMb,
          memDriftPct,
        }
      : null,
    vsPreviousWindow,
    driftSignals,
    kpis: mergedKpis,
  };
}

function buildPrompts(dossier, focus = '') {
  const serviceSlugs = dossier.services.map((s) => s.slug);

  const systemPrompt = [
    'You are the on-call "first engineer" writing a crisp, insightful morning-coffee briefing for the founder/lead.',
    'Analyze the monitoring dossier JSON carefully:',
    '1. Always follow each service\'s own `promptInstructions` as the source of truth when judging actionable issues vs. handled/expected noise or non-fatal maintenance warnings.',
    '2. Upstream Resilience & Cause-and-Effect Correlation:',
    '   - Do NOT blame an upstream service for downstream drops if the upstream service has a high pass rate (>=95%), 0 open circuits, and successfully delivers work via retries/fallbacks.',
    '   - Microservices are build to be resiliant, they do report errors bu usually have a backup. Non systematic errors are not a reason for concern.',
    '   - Never assume downstream drops are caused by upstream services unless the upstream service is genuinely broken (e.g. pass rate <90%, persistent 5xx, or hard probe failure).',
    '3. Rolling vs Daily Metrics:',
    '   - Be cautious with partial-day or newly started metrics: distinguish expected morning ramp-ups from actual system drop-offs.',
    '   - Restart churn: ONLY use `windowStats.restartsObserved` (changes during window). 0 restarts is normal stability.',
    '4. Interpret states & errors accurately:',
    '   - If a service heartbeat recovered or is currently "ok", summarize prior incidents calmly under `resolvedAndNoise`.',
    '   - Evaluate `openIncidents`, `recentLastErrors`, and `recentErrorLogs` strictly through each service\'s `promptInstructions`.',
    '5. Handle missing/stale services via `presence.classification`:',
    '   - `ghost_alert` / `stale_alert`: note in needsAttention only if established and expected to run.',
    '   - `ghost_dev` / `stale_dev`: note calmly as likely dev/test.',
    `6. Include a concise review in \`serviceReviews\` for EVERY service in [${serviceSlugs.join(', ')}].`,
    '7. Provide ONE concrete, data-grounded `dailyTip` based strictly on real numbers, drifts, latency, idle KPIs, maintenance warnings, or log patterns in this dossier (never generic advice).',
    '8. Never invent metrics, timestamps, or events not in the dossier.',
    '9. Respond ONLY with a valid JSON object matching this exact schema:',
    '{',
    '  "status": "healthy" | "attention" | "critical",',
    '  "headline": "Short 1-line morning headline suitable for an email subject",',
    '  "intro": "3-5 sentences telling the morning story: overall stability, host health, business output vs yesterday, and any early drift warnings.",',
    '  "needsAttention": ["Actionable issues, slow drifts/leaks, or ghost_alert services (empty [] if all clear)"],',
    '  "serviceReviews": [',
    '    {',
    '      "slug": "exact-service-slug",',
    '      "verdict": "ok" | "watch" | "issue" | "ghost-dev",',
    '      "review": "1-3 sentences covering health, memory/latency drift, relevant warnings/notices, and commercial/technical KPIs."',
    '    }',
    '  ],',
    '  "resolvedAndNoise": ["Self-recovered incidents or expected/handled noise filtered out by promptInstructions"],',
    '  "dailyTip": {',
    '    "target": "service-slug or host",',
    '    "title": "Short 4-7 word title",',
    '    "tip": "2-3 concrete sentences grounded in actual dossier numbers/logs explaining what to improve and why."',
    '  }',
    '}',
  ].join('\n');

  const focusSection = focus && focus.trim()
    ? `\nSpecific question / focus from the lead:\n"${focus.trim()}"\nAddress this directly in "intro" and the relevant service reviews.\n`
    : '';

  const userPrompt = [
    `Morning status briefing requested at ${dossier.generatedAt} for the last ${dossier.windowHours}h.`,
    focusSection,
    'Monitoring Dossier (JSON):',
    JSON.stringify(dossier, null, 2),
  ].join('\n');

  return { systemPrompt, userPrompt };
}

function isValidStructuredBrief(obj) {
  return Boolean(
    obj &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    typeof obj.intro === 'string' &&
    obj.intro.trim().length > 0
  );
}

function normalizeStructuredBrief(raw, dossier) {
  const status = ['healthy', 'attention', 'critical'].includes(String(raw.status).toLowerCase())
    ? String(raw.status).toLowerCase()
    : 'attention';

  const toList = (val) =>
    Array.isArray(val)
      ? val.map((x) => String(x || '').trim()).filter(Boolean)
      : [];

  const svcMap = new Map(dossier.services.map((s) => [s.slug, s]));
  const rawReviews = Array.isArray(raw.serviceReviews) ? raw.serviceReviews : [];
  const reviewBySlug = new Map();

  for (const r of rawReviews) {
    if (!r || !r.slug) continue;
    const slug = String(r.slug).trim();
    const verdict = ['ok', 'watch', 'issue', 'ghost-dev'].includes(String(r.verdict).toLowerCase())
      ? String(r.verdict).toLowerCase()
      : 'ok';
    reviewBySlug.set(slug, {
      slug,
      name: svcMap.get(slug)?.name || slug,
      verdict,
      review: String(r.review || '').trim(),
    });
  }

  // Guarantee every service in the dossier gets a review entry
  const serviceReviews = [];
  for (const svc of dossier.services) {
    if (reviewBySlug.has(svc.slug)) {
      serviceReviews.push(reviewBySlug.get(svc.slug));
    } else {
      const verdict =
        svc.presence.classification === 'ghost_dev' || svc.presence.classification === 'stale_dev'
          ? 'ghost-dev'
          : svc.current.overallState === 'ok'
            ? (svc.driftSignals.length > 0 ? 'watch' : 'ok')
            : 'issue';
      serviceReviews.push({
        slug: svc.slug,
        name: svc.name,
        verdict,
        review: svc.current.summary || svc.driftSignals[0] || `State: ${svc.current.overallState}`,
      });
    }
  }

  let dailyTip = null;
  if (raw.dailyTip && typeof raw.dailyTip === 'object' && raw.dailyTip.tip) {
    dailyTip = {
      target: String(raw.dailyTip.target || 'platform').trim(),
      title: String(raw.dailyTip.title || 'Daily Engineering Tip').trim(),
      tip: String(raw.dailyTip.tip).trim(),
    };
  }

  return {
    status,
    headline: String(raw.headline || 'Morning Service Status Briefing').trim(),
    intro: String(raw.intro || '').trim(),
    needsAttention: toList(raw.needsAttention),
    serviceReviews,
    resolvedAndNoise: toList(raw.resolvedAndNoise),
    dailyTip,
  };
}

function formatTopKpiCell(svc) {
  const comm = svc.kpis.filter((k) => k.type === 'commercial');
  const picked = comm.length > 0 ? comm[0] : svc.kpis[0];
  if (!picked) return '-';
  const unit = picked.unit === '%' ? '%' : '';
  const trend =
    picked.deltaVsPrevPct !== null && picked.deltaVsPrevPct !== 0
      ? ` (${picked.deltaVsPrevPct > 0 ? '+' : ''}${picked.deltaVsPrevPct}%)`
      : '';
  return `${picked.key}: ${formatNum(picked.current)}${unit}${trend}`;
}

function formatScorecardTable(dossier) {
  const lines = [];
  lines.push('SERVICE SCORECARD:');
  lines.push('  SERVICE          TIER      STATE     UP(24H)  RST  RAM (DRIFT)     LAT/HB    TOP KPI');
  lines.push('  ' + '─'.repeat(86));

  for (const s of dossier.services) {
    const stateLabel =
      s.presence.classification === 'ghost_dev' ? 'DEV-GHOST'
        : s.presence.classification === 'ghost_alert' ? 'MISSING!'
          : s.current.overallState.toUpperCase();

    const upStr = s.windowStats?.uptimePct !== null && s.windowStats?.uptimePct !== undefined
      ? `${s.windowStats.uptimePct}%`
      : '-';
    const rstStr = s.windowStats ? String(s.windowStats.restartsObserved) : '-';

    let ramStr = s.current.memoryMb !== null ? `${Math.round(s.current.memoryMb)}M` : '-';
    if (s.windowStats?.memDriftMb !== null && s.windowStats?.memDriftMb !== undefined && s.current.memoryMb !== null) {
      const sign = s.windowStats.memDriftMb >= 0 ? '+' : '';
      ramStr += ` (${sign}${Math.round(s.windowStats.memDriftMb)}M)`;
    }

    const latStr = s.current.probeLatencyMs !== null
      ? `${s.current.probeLatencyMs}ms`
      : (s.current.heartbeatAgeSec !== null ? `HB ${s.current.heartbeatAgeSec}s` : '-');

    const kpiStr = s.presence.classification === 'ghost_dev'
      ? `short history (${s.presence.historyDays}d)`
      : formatTopKpiCell(s);

    lines.push(
      `  ${pad(s.name, 16)} ${pad(s.tier, 9)} ${pad(stateLabel, 9)} ${pad(upStr, 8)} ${pad(rstStr, 4)} ${pad(ramStr, 15)} ${pad(latStr, 9)} ${pad(kpiStr, 26)}`
    );
  }
  return lines.join('\n');
}

function verdictIcon(verdict) {
  if (verdict === 'ok') return '●';
  if (verdict === 'watch') return '▲';
  if (verdict === 'ghost-dev') return '◌';
  return '✖';
}

function formatStructuredBriefing(structured, dossier) {
  const h = dossier.host;
  const lines = [];

  lines.push(`[${structured.status.toUpperCase()}] ${structured.headline}`);
  lines.push(`Host: ${h.hostname} | Load: ${h.load1m} (${h.cpus} CPU) | RAM: ${h.ramUsedPct}% of ${h.ramTotalGb}GB | Disk: ${h.diskUsedPct ?? '?'}%`);
  lines.push('');
  lines.push(structured.intro);

  lines.push('');
  lines.push('NEEDS ATTENTION:');
  if (structured.needsAttention.length === 0) {
    lines.push('  • Nothing urgent — all systems nominal.');
  } else {
    for (const item of structured.needsAttention) {
      lines.push(`  • ${item}`);
    }
  }

  lines.push('');
  lines.push(formatScorecardTable(dossier));

  if (structured.serviceReviews.length > 0) {
    lines.push('');
    lines.push('SERVICE-BY-SERVICE REVIEW:');
    for (const r of structured.serviceReviews) {
      lines.push(`  ${verdictIcon(r.verdict)} ${r.name} [${r.verdict.toUpperCase()}]: ${r.review}`);
    }
  }

  if (structured.resolvedAndNoise.length > 0) {
    lines.push('');
    lines.push('RESOLVED & EXPECTED NOISE:');
    for (const item of structured.resolvedAndNoise) {
      lines.push(`  • ${item}`);
    }
  }

  if (structured.dailyTip) {
    lines.push('');
    lines.push(`DAILY IMPROVEMENT TIP [${structured.dailyTip.target}] — ${structured.dailyTip.title}:`);
    lines.push(`  ${structured.dailyTip.tip}`);
  }

  return lines.join('\n');
}

function formatFallbackBriefing(dossier, aiErrorMsg = '') {
  const h = dossier.host;
  const ov = dossier.overview;
  const lines = [];

  if (aiErrorMsg) {
    lines.push(`[AI briefing unavailable: ${aiErrorMsg} — showing deterministic summary]`);
    lines.push('');
  }

  lines.push(
    `HOST: ${h.hostname} | load1m=${h.load1m} | RAM=${h.ramUsedPct}% | Disk=${h.diskUsedPct ?? '?'}%`
  );
  lines.push(
    `SERVICES: ${ov.healthyCount}/${ov.activeCount} active healthy | ${ov.degradedCount} degraded | ${ov.errorCount} error | ${ov.ghostAlertCount} ghost-alerts | ${ov.openIncidentsCount} open incidents`
  );

  if (dossier.openIncidents.length > 0) {
    lines.push('');
    lines.push('OPEN INCIDENTS:');
    for (const inc of dossier.openIncidents) {
      lines.push(`  • [${inc.severity.toUpperCase()}] ${inc.slug}: ${inc.title} (${inc.detail || ''})`);
    }
  }

  const allDrifts = dossier.services.flatMap((s) =>
    s.driftSignals.map((d) => `${s.name}: ${d}`)
  );
  if (allDrifts.length > 0) {
    lines.push('');
    lines.push('EARLY WARNINGS & GHOSTS:');
    for (const d of allDrifts) lines.push(`  • ${d}`);
  }

  lines.push('');
  lines.push(formatScorecardTable(dossier));

  return lines.join('\n');
}

async function generateBriefing({ hours = 24, focus = '', liveState = null, uptimeSec = null } = {}) {
  const dossier = buildDossier({ hours, liveState, uptimeSec });
  const { systemPrompt, userPrompt } = buildPrompts(dossier, focus);

  try {
    let aiResult = await generateBriefingText({ systemPrompt, userPrompt });
    let totalTokens = aiResult.totalTokens || 0;
    let totalDurationMs = aiResult.durationMs || 0;
    let parsed = parseAiResponse(aiResult.text);

    if (!parsed.success || !isValidStructuredBrief(parsed.data)) {
      const retryPrompt = `${userPrompt}\n\nIMPORTANT: Your previous response was not valid JSON. Return ONLY a valid JSON object matching the schema.`;
      aiResult = await generateBriefingText({ systemPrompt, userPrompt: retryPrompt });
      totalTokens += aiResult.totalTokens || 0;
      totalDurationMs += aiResult.durationMs || 0;
      parsed = parseAiResponse(aiResult.text);
    }

    if (!parsed.success || !isValidStructuredBrief(parsed.data)) {
      throw new Error(parsed.error || 'AI response JSON missing required "intro" field');
    }

    const structured = normalizeStructuredBrief(parsed.data, dossier);
    const report = formatStructuredBriefing(structured, dossier);

    return {
      ok: true,
      aiUsed: true,
      report,
      structured,
      meta: {
        route: aiResult.route,
        model: aiResult.model,
        modelKey: aiResult.modelKey,
        provider: aiResult.provider,
        usedFallback: aiResult.usedFallback,
        parseMethod: parsed.method,
        totalTokens: totalTokens || null,
        durationMs: totalDurationMs,
        windowHours: dossier.windowHours,
        generatedAt: dossier.generatedAt,
      },
      dossier,
    };
  } catch (err) {
    return {
      ok: true,
      aiUsed: false,
      aiError: err.message,
      report: formatFallbackBriefing(dossier, err.message),
      structured: null,
      meta: {
        route: 'deterministic-fallback',
        model: null,
        windowHours: dossier.windowHours,
        generatedAt: dossier.generatedAt,
      },
      dossier,
    };
  }
}

module.exports = {
  buildDossier,
  generateBriefing,
  formatFallbackBriefing,
  formatStructuredBriefing,
};