'use strict';

const os = require('os');
const fs = require('fs');
const { getBriefingData } = require('./db');
const { generateBriefingText } = require('./aiClient');
const { parseAiResponse } = require('./robustJsonParser');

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

function buildDossier({ hours = 24, liveState = null, uptimeSec = null } = {}) {
  const dbData = getBriefingData(hours);

  const liveBySlug = new Map((liveState?.services || []).map((s) => [s.slug, s]));
  const latestSnapBySlug = new Map(dbData.latestSnapshots.map((s) => [s.slug, s]));
  const rollupBySlug = new Map(dbData.snapshotRollups.map((s) => [s.slug, s]));

  const latestKpiMap = new Map();
  for (const k of dbData.latestKpis) {
    latestKpiMap.set(`${k.slug}:${k.kpi_key}`, k.latest_val);
  }

  const kpisBySlug = new Map();
  for (const k of dbData.kpiRollups) {
    if (!kpisBySlug.has(k.slug)) kpisBySlug.set(k.slug, []);
    const latestVal = latestKpiMap.get(`${k.slug}:${k.kpi_key}`);
    kpisBySlug.get(k.slug).push({
      key: k.kpi_key,
      label: k.label || k.kpi_key,
      type: k.kpi_type,
      kind: k.kpi_kind,
      unit: k.unit || 'count',
      current: latestVal ?? k.max_val,
      min: k.min_val,
      avg: k.avg_val,
      max: k.max_val,
      samples: k.samples,
    });
  }

  const seenSlugs = new Set();
  const serviceList = [];

  for (const svc of dbData.services) {
    seenSlugs.add(svc.slug);
    serviceList.push(
      buildServiceEntry(
        svc,
        liveBySlug.get(svc.slug),
        latestSnapBySlug.get(svc.slug),
        rollupBySlug.get(svc.slug),
        kpisBySlug.get(svc.slug)
      )
    );
  }

  for (const [slug, live] of liveBySlug.entries()) {
    if (seenSlugs.has(slug)) continue;
    serviceList.push(
      buildServiceEntry(
        {
          slug,
          name: live.name || slug,
          tier: live.tier || 'standard',
          mode: live.mode || 'unknown',
          description: '',
          dependencies: [],
          promptInstructions: '',
        },
        live,
        latestSnapBySlug.get(slug),
        rollupBySlug.get(slug),
        kpisBySlug.get(slug)
      )
    );
  }

  const healthyCount = serviceList.filter((s) => s.current.overallState === 'ok').length;
  const degradedCount = serviceList.filter((s) => s.current.overallState === 'degraded').length;
  const errorCount = serviceList.filter((s) => s.current.overallState === 'error').length;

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
      healthyCount,
      degradedCount,
      errorCount,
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

function buildServiceEntry(svc, live, latestSnap, rollup, dbKpis = []) {
  const overallState = live?.overallState || latestSnap?.overall_state || 'unknown';
  const restartsObserved =
    rollup && rollup.max_restarts !== null && rollup.min_restarts !== null
      ? Math.max(0, rollup.max_restarts - rollup.min_restarts)
      : 0;

  const uptimePct =
    rollup && rollup.samples > 0
      ? Math.round((rollup.ok_count / rollup.samples) * 1000) / 10
      : null;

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
        samples: hist?.samples ?? 1,
      });
    }
  } else {
    mergedKpis.push(...dbKpis);
  }

  return {
    slug: svc.slug,
    name: svc.name,
    tier: svc.tier,
    mode: svc.mode,
    description: svc.description,
    dependencies: svc.dependencies,
    promptInstructions: svc.promptInstructions,
    current: {
      overallState,
      issues: live?.issues || [],
      pm2Status: live?.pm2?.status || latestSnap?.pm2_status || 'unknown',
      restartsTotal: live?.pm2?.restarts ?? latestSnap?.restarts_total ?? null,
      memoryMb: live?.pm2?.memoryMb ?? latestSnap?.memory_mb ?? null,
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
          avgMemoryMb: rollup.avg_memory_mb,
          maxMemoryMb: rollup.max_memory_mb,
        }
      : null,
    kpis: mergedKpis,
  };
}

function buildPrompts(dossier, focus = '') {
  const systemPrompt = [
    'You are the on-call "first engineer" giving a concise, candid status briefing to the founder/lead.',
    'Analyze the monitoring dossier JSON carefully:',
    '1. Respect each service\'s `promptInstructions` when judging whether an error or log pattern is actionable vs. expected background noise.',
    '2. Use `dependencies` to correlate root causes (e.g., if an upstream dependency like askai is degraded, connect downstream symptoms to it).',
    '3. Cover BOTH technical health (host load/RAM/disk, PM2 restarts, uptime %, latency, stale heartbeats, open/resolved incidents, error logs) AND commercial KPIs (business output metrics).',
    '4. Never invent metrics, timestamps, or events not present in the dossier. Note that `kpis[].current` is the latest sampled value and `min/avg/max` reflect the window (do not sum `counter` or `gauge` snapshots).',
    '5. Respond ONLY with a valid JSON object matching this exact schema (no extra commentary outside JSON):',
    '{',
    '  "status": "healthy" | "attention" | "critical",',
    '  "headline": "Short 1-line summary suitable for an email subject",',
    '  "story": "2-4 sentences telling the story of how things are going right now and over the window.",',
    '  "needsAttention": ["Actionable item 1", "..."],',
    '  "servicesAndKpis": ["Concise highlight per service covering uptime/latency and key commercial + technical KPIs"],',
    '  "resolvedAndNoise": ["Self-recovered incidents or benign noise filtered by promptInstructions"]',
    '}',
  ].join('\n');

  const focusSection = focus && focus.trim()
    ? `\nSpecific question / focus from the lead:\n"${focus.trim()}"\nAddress this directly in "story" and the relevant bullets.\n`
    : '';

  const userPrompt = [
    `Status briefing requested at ${dossier.generatedAt} for the last ${dossier.windowHours}h.`,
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
    typeof obj.story === 'string' &&
    obj.story.trim().length > 0
  );
}

function normalizeStructuredBrief(raw) {
  const status = ['healthy', 'attention', 'critical'].includes(String(raw.status).toLowerCase())
    ? String(raw.status).toLowerCase()
    : 'attention';

  const toList = (val) =>
    Array.isArray(val)
      ? val.map((x) => String(x || '').trim()).filter(Boolean)
      : [];

  return {
    status,
    headline: String(raw.headline || 'Service Status Briefing').trim(),
    story: String(raw.story || '').trim(),
    needsAttention: toList(raw.needsAttention),
    servicesAndKpis: toList(raw.servicesAndKpis),
    resolvedAndNoise: toList(raw.resolvedAndNoise),
  };
}

function formatStructuredBriefing(structured) {
  const lines = [];
  lines.push(`[${structured.status.toUpperCase()}] ${structured.headline}`);
  lines.push('');
  lines.push(structured.story);

  lines.push('');
  lines.push('Needs Attention:');
  if (structured.needsAttention.length === 0) {
    lines.push('  • Nothing urgent — all systems nominal.');
  } else {
    for (const item of structured.needsAttention) {
      lines.push(`  • ${item}`);
    }
  }

  if (structured.servicesAndKpis.length > 0) {
    lines.push('');
    lines.push('Services & Commercial Output:');
    for (const item of structured.servicesAndKpis) {
      lines.push(`  • ${item}`);
    }
  }

  if (structured.resolvedAndNoise.length > 0) {
    lines.push('');
    lines.push('Resolved / Expected Noise:');
    for (const item of structured.resolvedAndNoise) {
      lines.push(`  • ${item}`);
    }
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
    `SERVICES: ${ov.healthyCount}/${ov.totalServices} healthy | ${ov.degradedCount} degraded | ${ov.errorCount} error | ${ov.openIncidentsCount} open incidents (${ov.resolvedIncidentsInWindowCount} resolved in last ${dossier.windowHours}h)`
  );
  lines.push('');

  if (dossier.openIncidents.length > 0) {
    lines.push('OPEN INCIDENTS:');
    for (const inc of dossier.openIncidents) {
      lines.push(`  - [${inc.severity.toUpperCase()}] ${inc.slug}: ${inc.title} (${inc.detail || ''})`);
    }
    lines.push('');
  }

  lines.push('SERVICES:');
  for (const s of dossier.services) {
    const c = s.current;
    const up = s.windowStats?.uptimePct !== null && s.windowStats?.uptimePct !== undefined
      ? ` | ${s.windowStats.uptimePct}% up (${dossier.windowHours}h)`
      : '';
    const rst = s.windowStats?.restartsObserved ? ` | +${s.windowStats.restartsObserved} restarts` : '';
    lines.push(`  - ${s.name} [${c.overallState.toUpperCase()}]${up}${rst}: ${c.summary || 'no summary'}`);
    if (s.kpis.length > 0) {
      const kpiText = s.kpis
        .map((k) => `${k.key}=${k.current}${k.unit === '%' ? '%' : ` ${k.unit}`}`)
        .join(', ');
      lines.push(`    KPIs: ${kpiText}`);
    }
  }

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

    // Retry once if the LLM returned invalid/unextractable JSON
    if (!parsed.success || !isValidStructuredBrief(parsed.data)) {
      const retryPrompt = `${userPrompt}\n\nIMPORTANT: Your previous response was not valid JSON. Return ONLY a valid JSON object matching the schema.`;
      aiResult = await generateBriefingText({ systemPrompt, userPrompt: retryPrompt });
      totalTokens += aiResult.totalTokens || 0;
      totalDurationMs += aiResult.durationMs || 0;
      parsed = parseAiResponse(aiResult.text);
    }

    if (!parsed.success || !isValidStructuredBrief(parsed.data)) {
      throw new Error(parsed.error || 'AI response JSON missing required "story" field');
    }

    const structured = normalizeStructuredBrief(parsed.data);
    const report = formatStructuredBriefing(structured);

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