'use strict';

const http = require('http');
const path = require('path');
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {}

const PORT = Number(process.env.MONITOR_PORT || process.env.PORT) || 5399;
const HOST = process.env.MONITOR_HOST || '127.0.0.1';
const REFRESH_INTERVAL_MS = 1000;

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
};

function formatUptime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function formatNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return String(n ?? '-');
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatClock(timeStr) {
  return String(timeStr ?? '').replace(/\s*[AP]M$/i, '');
}

function pad(str, len) {
  const s = String(str ?? '');
  if (len <= 0) return '';
  if (s.length > len) return len === 1 ? '…' : `${s.slice(0, len - 1)}…`;
  return s.padEnd(len, ' ');
}

function fetchStats() {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: HOST, port: PORT, path: '/status' }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(new Error('Timeout')));
  });
}

function formatServiceBadge(state) {
  if (state === 'ok') return `${C.green}${pad('● HEALTHY', 12)}${C.reset}`;
  if (state === 'degraded') return `${C.yellow}${pad('▲ DEGRADED', 12)}${C.reset}`;
  return `${C.red}${pad('✖ ERROR', 12)}${C.reset}`;
}

function formatActivityStatus(status) {
  const p = pad(status, 5);
  if (status === 'PASS') return `${C.green}${p}${C.reset}`;
  if (status === 'WARN') return `${C.yellow}${p}${C.reset}`;
  return `${C.red}${p}${C.reset}`;
}

function render(data) {
  process.stdout.write('\x1b[2J\x1b[0;0H');

  const width = Math.max(78, Math.min(96, (process.stdout.columns || 84) - 1));
  const line = `${C.dim}${'─'.repeat(width)}${C.reset}`;
  const doubleLine = `${C.cyan}${'═'.repeat(width)}${C.reset}`;
  const now = formatClock(new Date().toLocaleTimeString());

  const h = data.host || {};
  const svcs = data.services || [];
  const okCount = svcs.filter((s) => s.overallState === 'ok').length;
  const openInc = data.openIncidents || [];
  const dbStats = data.dbStats || {};
  const kpi24h = data.kpi24h || {};

  // Header
  const leftTitle = `HEALTH SENTINEL MONITOR (port ${PORT})`;
  const rightMeta = `${now} | Up: ${formatUptime(data.uptimeSec || 0)}`;
  const headerGap = Math.max(1, width - leftTitle.length - rightMeta.length - 2);

  console.log(doubleLine);
  console.log(
    ` ${C.bold}${C.cyan}HEALTH SENTINEL MONITOR${C.reset} (port ${PORT})${' '.repeat(headerGap)}${C.dim}${rightMeta}${C.reset}`
  );
  console.log(doubleLine);

  // Two-column overview
  const svcColor = okCount === svcs.length ? C.green : C.yellow;
  const incColor = openInc.some((i) => i.severity === 'critical')
    ? C.red
    : openInc.length > 0
      ? C.yellow
      : C.green;

  console.log(` ${C.bold}${pad('SERVICES & HEALTH DIR', 40)}${C.reset} ${C.bold}HOST RESOURCES & SQLITE${C.reset}`);
  console.log(
    `   Registered  : ${svcColor}${pad(`${okCount} / ${svcs.length} healthy`, 24)}${C.reset} Host / Load : ${C.white}${h.hostname || '?'} (${h.load1m ?? '?'})${C.reset}`
  );
  console.log(
    `   Open Alerts : ${incColor}${pad(`${openInc.length} open`, 24)}${C.reset} RAM / Disk  : ${C.white}${h.ramUsedPct ?? '?'}% / ${h.diskUsedPct ?? '?'}%${C.reset}`
  );
  console.log(
    `   Health Dir  : ${C.dim}${pad(data.healthDir || '-', 24)}${C.reset} DB History  : ${C.magenta}${dbStats.snapshotCount || 0} snaps | ${dbStats.kpiCount || 0} KPIs${C.reset}`
  );
  console.log(line);

  // Alerts & Open Incidents
  const alertWidth = Math.max(24, width - 25);
  console.log(` ${C.bold}ALERTS & INCIDENTS${C.reset}`);
  if (openInc.length === 0) {
    console.log(`   ${C.green}● All clear — all registered services healthy.${C.reset}`);
  } else {
    openInc.slice(0, 5).forEach((inc) => {
      const col = inc.severity === 'critical' ? C.red : C.yellow;
      console.log(`   ${col}${pad(`[${inc.severity.toUpperCase()}]`, 11)}${C.reset} ${C.bold}${pad(inc.slug, 12)}${C.reset} ${pad(inc.title, alertWidth)}`);
    });
  }
  console.log(line);

// Registered Services Health
  const restarts24h = data.restarts24h || {};
  console.log(` ${C.bold}SERVICE HEALTH${C.reset}`);
  console.log(
    `   ${C.dim}SERVICE         TIER      STATUS       PM2  ↺24h  RAM     PROBE/HB    SUMMARY${C.reset}`
  );
  if (svcs.length === 0) {
    console.log(`   ${C.dim}No *.health files found in ${data.healthDir}${C.reset}`);
  } else {
    const sumW = Math.max(12, width - 71);
    svcs.forEach((s) => {
      const p = s.pm2 || {};
      const probeStr = s.probe
        ? (s.probe.ok ? `${s.probe.httpStatus} ${s.probe.latencyMs}ms` : `ERR ${s.probe.httpStatus || 'down'}`)
        : `HB ${s.heartbeatAgeSec ?? '?'}s`;
      const ramStr = p.memoryMb !== null && p.memoryMb !== undefined ? `${p.memoryMb}M` : '-';
      const rstVal = restarts24h[s.slug] ?? p.restartDelta;
      const rstText = rstVal === null || rstVal === undefined ? '-' : (rstVal > 0 ? `+${rstVal}` : '0');
      const rstCol = rstVal > 0 ? `${C.yellow}${pad(rstText, 5)}${C.reset}` : pad(rstText, 5);

      console.log(
        `   ${pad(s.name, 15)} ${pad(s.tier, 9)} ${formatServiceBadge(s.overallState)} ${pad(p.id ?? '-', 4)} ${rstCol} ${pad(ramStr, 7)} ${C.cyan}${pad(probeStr, 11)}${C.reset} ${C.dim}${pad(s.summary, sumW)}${C.reset}`
      );
    });
  }

  console.log(line);

  // KPI Watch (Commercial & Technical)
  console.log(` ${C.bold}KPI WATCH (Commercial & Technical)${C.reset}`);
  const kpiRows = [];
  for (const s of svcs) {
    for (const [key, k] of Object.entries(s.kpis || {})) {
      kpiRows.push({ service: s.name, slug: s.slug, key, ...k });
    }
  }
  if (kpiRows.length === 0) {
    console.log(`   ${C.dim}No KPIs reported yet.${C.reset}`);
  } else {
    console.log(
      `   ${C.dim}SERVICE         TYPE   KPI                     VALUE       24H TREND (SQLite)${C.reset}`
    );
    kpiRows.slice(0, 10).forEach((k) => {
      const typeCol = k.type === 'commercial' ? C.magenta : C.cyan;
      const typeTag = k.type === 'commercial' ? 'COMM' : 'TECH';
      const valStr = `${formatNumber(k.value)} ${k.unit === '%' ? '%' : k.unit}`;
      const agg = kpi24h[`${k.slug}:${k.key}`];
      let trendStr = '-';
      if (agg) {
        trendStr = k.kind === 'gauge'
          ? `min ${formatNumber(agg.min_val)} / avg ${formatNumber(agg.avg_val)} / max ${formatNumber(agg.max_val)}`
          : `24h range ${formatNumber(agg.min_val)}..${formatNumber(agg.max_val)} (${agg.samples} pts)`;
      }
      console.log(
        `   ${pad(k.service, 15)} ${typeCol}${pad(typeTag, 6)}${C.reset} ${pad(k.key, 23)} ${C.white}${pad(valStr, 11)}${C.reset} ${C.dim}${pad(trendStr, width - 64)}${C.reset}`
      );
    });
  }
  console.log(line);

  // Recent Error Log Fingerprints & State Activity
  const errs = data.recentErrors || [];
  const transitions = data.recentTransitions || [];
  console.log(` ${C.bold}RECENT ERROR LOG DIFFS & ACTIVITY${C.reset}`);
  if (errs.length === 0 && transitions.length === 0) {
    console.log(`   ${C.dim}No error log events or state transitions yet.${C.reset}`);
  } else {
    const msgW = Math.max(20, width - 41);
    errs.slice(0, 4).forEach((e) => {
      const t = formatClock(new Date(e.last_seen_at).toLocaleTimeString());
      console.log(
        `   ${C.dim}${pad(t, 8)}${C.reset} ${pad(e.slug, 14)} ${C.red}${pad(`${e.total_count}x`, 6)}${C.reset} ${pad(e.normalized_pattern, msgW)}`
      );
    });
    transitions.slice(0, 4).forEach((tr) => {
      console.log(
        `   ${C.dim}${pad(formatClock(tr.time), 8)}${C.reset} ${pad(tr.service, 14)} ${formatActivityStatus(tr.status)}  ${C.cyan}${pad(tr.event, 18)}${C.reset} ${C.dim}${pad(tr.detail, Math.max(10, msgW - 19))}${C.reset}`
      );
    });
  }

  console.log(doubleLine);
  console.log(` ${C.dim}Press Ctrl+C to exit dashboard. Auto-refreshes every 1s. (DB: ${data.dbPath || '~/health-monitor/monitor.db'})${C.reset}`);
}

async function loop() {
  try {
    const stats = await fetchStats();
    render(stats);
  } catch (err) {
    process.stdout.write('\x1b[2J\x1b[0;0H');
    console.log(`\n ${C.red}● HEALTH SENTINEL OFFLINE / UNREACHABLE${C.reset}`);
    console.log(`   Target : http://${HOST}:${PORT}/status`);
    console.log(`   Detail : ${err.message}`);
    console.log(`   Retrying in 1s...\n`);
  }
  setTimeout(loop, REFRESH_INTERVAL_MS);
}

loop();