'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { stmts, runInTransaction } = require('./db');
const { fetchPm2List, matchPm2Process } = require('./pm2Client');
const { inspectErrorLog } = require('./logWatcher');

const HEALTH_DIR = process.env.HEALTH_DIR || path.join(os.homedir(), 'health');

async function readHealthFileSafe(filePath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      return { ok: true, data: JSON.parse(raw) };
    } catch (err) {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 80));
      else return { ok: false, error: err.message };
    }
  }
}

async function probeLocalHealth(url) {
  if (!url) return null;
  const start = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    const latencyMs = Date.now() - start;
    const data = await res.json().catch(() => null);
    return { ok: res.ok, httpStatus: res.status, latencyMs, data };
  } catch (err) {
    return { ok: false, httpStatus: 0, latencyMs: Date.now() - start, error: err.message };
  }
}

function getHostMetrics() {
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

function normalizeIncidentTitle(rawIssue) {
  if (!rawIssue) return 'Service issue';
  if (rawIssue.startsWith('Heartbeat stale (')) return 'Heartbeat stale';
  if (rawIssue.startsWith('Restarted +')) return 'Process restarted';
  return rawIssue;
}

class HealthCollector {
  constructor() {
    this.latestState = {
      collectedAt: null,
      healthDir: HEALTH_DIR,
      host: getHostMetrics(),
      pm2Available: true,
      services: [],
      recentTransitions: [],
    };
    this.previousRestarts = new Map();
    this.previousStates = new Map();
  }

  pushTransition(entry) {
    this.latestState.recentTransitions.unshift({
      time: new Date().toLocaleTimeString(),
      ...entry,
    });
    if (this.latestState.recentTransitions.length > 20) {
      this.latestState.recentTransitions.pop();
    }
  }

  async runOnce() {
    const now = new Date().toISOString();
    fs.mkdirSync(HEALTH_DIR, { recursive: true });

    const files = (await fsp.readdir(HEALTH_DIR))
      .filter((f) => f.endsWith('.health') && !f.includes('.tmp.'))
      .sort();

    const pm2 = await fetchPm2List();
    const serviceViews = [];
    const dbBatch = [];

    for (const filename of files) {
      const filePath = path.join(HEALTH_DIR, filename);
      const parsed = await readHealthFileSafe(filePath);
      const fallbackSlug = filename.replace(/\.health$/, '');

      if (!parsed.ok) {
        serviceViews.push({
          slug: fallbackSlug,
          name: fallbackSlug,
          tier: 'standard',
          mode: 'unknown',
          overallState: 'error',
          issues: [`Invalid .health JSON: ${parsed.error}`],
          summary: `Invalid .health JSON`,
          lastError: parsed.error,
          kpis: {},
          pm2: null,
          probe: null,
        });
        continue;
      }

      const doc = parsed.data;
      const slug = doc.service?.slug || fallbackSlug;
      const name = doc.service?.name || slug;
      const tier = doc.service?.tier || 'standard';
      const mode = doc.mode || 'push';

      const pm2Proc = pm2.ok ? matchPm2Process(pm2.processes, doc) : null;
      const probe = (mode === 'pull' || mode === 'hybrid') && doc.endpoints?.localUrl
        ? await probeLocalHealth(doc.endpoints.localUrl)
        : null;

      const effectiveDoc = probe?.ok && probe.data?.heartbeat ? probe.data : doc;
      const heartbeat = effectiveDoc.heartbeat || {};
      const kpis = effectiveDoc.kpis || doc.kpis || {};

      const updatedMs = heartbeat.updatedAt ? Date.parse(heartbeat.updatedAt) : NaN;
      const heartbeatAgeSec = Number.isFinite(updatedMs)
        ? Math.max(0, Math.floor((Date.now() - updatedMs) / 1000))
        : null;

      const pm2Status = pm2Proc?.pm2_env?.status || (pm2.ok ? 'missing' : 'unknown');
      const restarts = pm2Proc?.pm2_env?.restart_time ?? null;
      const prevRestarts = this.previousRestarts.get(slug);
      const restartDelta = prevRestarts !== undefined && restarts !== null ? Math.max(0, restarts - prevRestarts) : 0;
      if (restarts !== null) this.previousRestarts.set(slug, restarts);

      const cpuPct = pm2Proc?.monit?.cpu ?? null;
      const memoryMb = pm2Proc?.monit?.memory ? Math.round((pm2Proc.monit.memory / 1024 / 1024) * 10) / 10 : null;

      const errLogPath = pm2Proc?.pm2_env?.pm_err_log_path || null;
      const logDiff = inspectErrorLog(slug, errLogPath);

      let overallState = 'ok';
      const issues = [];

      if (pm2.ok && (!pm2Proc || pm2Status !== 'online')) {
        overallState = 'error';
        issues.push(`PM2 status "${pm2Status}"`);
      }

      if ((mode === 'pull' || mode === 'hybrid') && doc.endpoints?.localUrl && probe && !probe.ok) {
        overallState = 'error';
        issues.push(`Local /health failed (${probe.httpStatus || probe.error})`);
      }

      if (heartbeat.status === 'error') {
        overallState = 'error';
        issues.push(heartbeat.lastError || heartbeat.summary || 'Service reported error');
      } else if (heartbeat.status === 'degraded' && overallState !== 'error') {
        overallState = 'degraded';
        issues.push(heartbeat.lastError || heartbeat.summary || 'Service reported degraded');
      }

      if (heartbeat.maxAgeSec !== null && heartbeat.maxAgeSec !== undefined && heartbeatAgeSec !== null) {
        if (heartbeatAgeSec > heartbeat.maxAgeSec) {
          if (overallState === 'ok') overallState = 'degraded';
          issues.push(`Heartbeat stale (${heartbeatAgeSec}s > ${heartbeat.maxAgeSec}s)`);
        }
      }

      if (restartDelta > 0) {
        if (overallState === 'ok') overallState = 'degraded';
        issues.push(`Restarted +${restartDelta}`);
      }

      // Record state transitions & log bursts for RECENT ACTIVITY
      const prevState = this.previousStates.get(slug);
      if (prevState && prevState !== overallState) {
        this.pushTransition({
          service: name,
          event: `${prevState.toUpperCase()} -> ${overallState.toUpperCase()}`,
          status: overallState === 'ok' ? 'PASS' : (overallState === 'degraded' ? 'WARN' : 'FAIL'),
          detail: issues[0] || heartbeat.summary || 'Recovered',
        });
      } else if (!prevState) {
        this.pushTransition({
          service: name,
          event: 'DISCOVERED',
          status: overallState === 'ok' ? 'PASS' : 'WARN',
          detail: heartbeat.summary || `${mode} registered`,
        });
      }
      if (logDiff.newEvents > 0) {
        this.pushTransition({
          service: name,
          event: `LOG +${logDiff.newEvents} err`,
          status: logDiff.newFingerprints.length > 0 ? 'WARN' : 'PASS',
          detail: logDiff.newFingerprints[0]?.pattern || 'Recurring error pattern',
        });
      }
      this.previousStates.set(slug, overallState);

      if (overallState === 'ok') {
        stmts.resolveOpenIncidents.run(now, slug);
      } else {
        const title = normalizeIncidentTitle(issues[0] || `${name} ${overallState}`);
        const detail = issues.join(' | ');
        stmts.resolveOtherIncidents.run(now, slug, title);
        const existing = stmts.getOpenIncident.get(slug, title);
        const sev = overallState === 'error' ? 'critical' : 'warning';
        if (existing) {
          stmts.touchIncident.run(detail, now, sev, existing.id);
        } else {
          stmts.openIncident.run(slug, sev, title, detail, now, now);
        }
      }

      const kpiRows = [];
      for (const [kpiKey, k] of Object.entries(kpis)) {
        if (k && typeof k.value === 'number') {
          kpiRows.push([
            slug,
            kpiKey,
            k.type || 'technical',
            k.kind || 'gauge',
            k.unit || 'count',
            k.label || kpiKey,
            k.value,
            now,
          ]);
        }
      }

      dbBatch.push({
        serviceParams: [
          slug,
          name,
          tier,
          mode,
          doc.service?.description || '',
          JSON.stringify(doc.service?.dependencies || []),
          doc.promptInstructions || '',
          JSON.stringify(doc.endpoints || null),
          now,
          now,
        ],
        snapshotParams: [
          slug,
          now,
          pm2Proc?.pm_id ?? doc.runtime?.pm2Id ?? null,
          pm2Status,
          restarts,
          cpuPct,
          memoryMb,
          probe?.httpStatus ?? null,
          probe?.latencyMs ?? null,
          heartbeat.status || null,
          heartbeatAgeSec,
          overallState,
          heartbeat.summary || '',
          heartbeat.lastError || issues[0] || null,
        ],
        kpiRows,
      });

      serviceViews.push({
        slug,
        name,
        tier,
        mode,
        overallState,
        issues,
        summary: heartbeat.summary || '',
        lastError: heartbeat.lastError || null,
        heartbeatAgeSec,
        maxAgeSec: heartbeat.maxAgeSec ?? null,
        kpis,
        pm2: pm2Proc
          ? {
              id: pm2Proc.pm_id,
              status: pm2Status,
              restarts,
              restartDelta,
              cpuPct,
              memoryMb,
            }
          : { id: doc.runtime?.pm2Id ?? null, status: pm2Status, restarts: null, restartDelta: 0, cpuPct: null, memoryMb: null },
        probe: probe
          ? { ok: probe.ok, httpStatus: probe.httpStatus, latencyMs: probe.latencyMs }
          : null,
      });
    }

    if (dbBatch.length > 0) {
      runInTransaction(() => {
        for (const rec of dbBatch) {
          stmts.upsertService.run(...rec.serviceParams);
          stmts.insertSnapshot.run(...rec.snapshotParams);
          for (const kpi of rec.kpiRows) {
            stmts.insertKpi.run(...kpi);
          }
        }
      });
    }

    this.latestState = {
      collectedAt: now,
      healthDir: HEALTH_DIR,
      host: getHostMetrics(),
      pm2Available: pm2.ok,
      services: serviceViews,
      recentTransitions: this.latestState.recentTransitions,
    };

    return this.latestState;
  }

  getLatestState() {
    return this.latestState;
  }
}

module.exports = new HealthCollector();