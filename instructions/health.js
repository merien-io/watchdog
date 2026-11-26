

// health.js copy this file to your project to create the standardised health reports
// version 1.1



'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const DEFAULT_HEALTH_DIR = process.env.HEALTH_DIR || path.join(os.homedir(), 'health');

function toSlug(input) {
  return String(input || 'unnamed-service')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unnamed-service';
}

function normalizeKpis(kpis) {
  if (!kpis || typeof kpis !== 'object') return {};
  const out = {};

  for (const [key, raw] of Object.entries(kpis)) {
    if (raw === null || raw === undefined) continue;

    if (typeof raw === 'number') {
      out[key] = {
        value: raw,
        type: 'technical',
        kind: 'gauge',
        unit: 'count',
        label: key,
      };
      continue;
    }

    if (typeof raw === 'object' && typeof raw.value === 'number') {
      out[key] = {
        value: raw.value,
        type: raw.type === 'commercial' ? 'commercial' : 'technical',
        kind: ['delta', 'counter', 'gauge'].includes(raw.kind) ? raw.kind : 'gauge',
        unit: String(raw.unit || 'count'),
        label: String(raw.label || key),
      };
    }
  }

  return out;
}

function getRuntimeInfo(startedAt) {
  const pm2Id = process.env.pm_id !== undefined ? Number(process.env.pm_id) : null;
  const pm2Name = process.env.name || null;

  return {
    pid: process.pid,
    pm2Id: Number.isFinite(pm2Id) ? pm2Id : null,
    pm2Name,
    host: os.hostname(),
    nodeVersion: process.version,
    startedAt,
    uptimeSec: Math.floor(process.uptime()),
  };
}

function atomicWriteSync(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

async function atomicWriteAsync(filePath, data) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await fsp.writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fsp.rename(tmpPath, filePath);
}

/**
 * Initialize health reporting for a service.
 *
 * @param {object} config
 * @param {string} config.name - Human/service name (falls back to PM2 name)
 * @param {'critical'|'standard'|'legacy'} [config.tier='standard']
 * @param {string} config.description - What this service does
 * @param {'push'|'pull'|'hybrid'} [config.mode='push']
 * @param {number|null} [config.maxAgeSec=1800] - Expected max seconds between updates (null if on-demand)
 * @param {string[]} [config.dependencies=[]] - Names/slugs of upstream services this depends on
 * @param {{ localUrl?: string, publicUrl?: string }} [config.endpoints]
 * @param {string} [config.promptInstructions=''] - Guidance for the AI triage monitor
 * @param {object} [config.initialKpis={}] - Initial 2-4 commercial/technical KPIs
 * @param {string} [config.healthDir] - Override directory (default: ~/health or $HEALTH_DIR)
 */
function createHealthReporter(config = {}) {
  const startedAt = new Date().toISOString();
  const serviceName = config.name || process.env.name || path.basename(process.cwd());
  const slug = toSlug(serviceName);
  const healthDir = config.healthDir || DEFAULT_HEALTH_DIR;
  const filePath = path.join(healthDir, `${slug}.health`);

  const envReportHealth = String(process.env.REPORT_HEALTH ?? 'true').trim().toLowerCase();
  const enabled = config.enabled !== undefined
    ? Boolean(config.enabled)
    : !['false', '0', 'no', 'off'].includes(envReportHealth);

  const state = {
    schemaVersion: 1,
    service: {
      name: serviceName,
      slug,
      tier: ['critical', 'standard', 'legacy'].includes(config.tier) ? config.tier : 'standard',
      description: String(config.description || ''),
      dependencies: Array.isArray(config.dependencies) ? config.dependencies.map(toSlug) : [],
    },
    mode: ['push', 'pull', 'hybrid'].includes(config.mode) ? config.mode : 'push',
    endpoints: config.endpoints
      ? {
          localUrl: config.endpoints.localUrl || null,
          publicUrl: config.endpoints.publicUrl || null,
        }
      : null,
    promptInstructions: String(config.promptInstructions || ''),
    runtime: getRuntimeInfo(startedAt),
    heartbeat: {
      updatedAt: startedAt,
      maxAgeSec: config.maxAgeSec === null ? null : Number(config.maxAgeSec ?? 1800),
      status: 'ok',
      durationMs: null,
      summary: 'Service started',
      lastError: null,
    },
    kpis: normalizeKpis(config.initialKpis),
  };

  // Write initial descriptor on startup so the monitor discovers the service immediately
if (enabled) {
    try {
      atomicWriteSync(filePath, state);
    } catch (err) {
      console.error(`[health.js] Failed initial write to ${filePath}:`, err.message);
    }
  }

  function buildPayload(update = {}) {
    state.runtime = getRuntimeInfo(startedAt);
    state.heartbeat = {
      updatedAt: new Date().toISOString(),
      maxAgeSec:
        update.maxAgeSec !== undefined
          ? update.maxAgeSec
          : state.heartbeat.maxAgeSec,
      status: ['ok', 'degraded', 'error'].includes(update.status)
        ? update.status
        : 'ok',
      durationMs:
        typeof update.durationMs === 'number' ? Math.round(update.durationMs) : null,
      summary: update.summary !== undefined ? String(update.summary) : state.heartbeat.summary,
      lastError: update.lastError ? String(update.lastError).slice(0, 1000) : null,
    };

    if (update.kpis) {
      state.kpis = {
        ...state.kpis,
        ...normalizeKpis(update.kpis),
      };
    }

    return state;
  }

  /**
   * Report current health, summary, and KPIs to `<slug>.health`.
   * Safe to call frequently; never throws into application code.
   */
  async function report(update = {}) {
    const payload = buildPayload(update);
    if (!enabled) {
      return { ok: true, disabled: true, filePath, payload };
    }
    try {
      await atomicWriteAsync(filePath, payload);
      return { ok: true, filePath, payload };
    } catch (err) {
      console.error(`[health.js] Failed to write ${filePath}:`, err.message);
      return { ok: false, filePath, error: err.message };
    }
  }

  /**
   * Live HTTP handler for servers (works with Express, Fastify/Connect, or raw Node http).
   * Optional liveCheckFn should return { status, summary, checks, kpis, lastError }.
   */
  function httpHandler(liveCheckFn) {
    return async (req, res) => {
      const start = Date.now();
      let live = {};

      if (typeof liveCheckFn === 'function') {
        try {
          live = (await liveCheckFn()) || {};
        } catch (err) {
          live = {
            status: 'error',
            summary: 'Live health check threw an exception',
            lastError: err.message,
          };
        }
      }

      const payload = buildPayload({
        status: live.status || 'ok',
        durationMs: Date.now() - start,
        summary: live.summary || 'HTTP service healthy',
        lastError: live.lastError || null,
        kpis: live.kpis,
      });

      const responseBody = {
        ...payload,
        checks: live.checks || {},
      };

      // Also refresh disk file opportunistically (non-blocking)
      if (enabled) {
        atomicWriteAsync(filePath, payload).catch(() => {});
      }

      const httpCode = payload.heartbeat.status === 'error' ? 503 : 200;
      const json = JSON.stringify(responseBody, null, 2);

      if (typeof res.status === 'function' && typeof res.json === 'function') {
        return res.status(httpCode).json(responseBody);
      }
      res.writeHead(httpCode, { 'Content-Type': 'application/json' });
      res.end(json);
    };
  }

  /**
   * Helper for wrapping a worker cycle and timing it automatically.
   */
  async function trackRun(fn) {
    const start = Date.now();
    try {
      const result = (await fn()) || {};
      await report({
        status: result.status || 'ok',
        durationMs: Date.now() - start,
        summary: result.summary || 'Cycle completed',
        kpis: result.kpis,
        lastError: result.lastError || null,
      });
      return result;
    } catch (err) {
      await report({
        status: 'error',
        durationMs: Date.now() - start,
        summary: 'Cycle failed with exception',
        lastError: err.stack || err.message,
      });
      throw err;
    }
  }

  return {
    filePath,
    slug,
    report,
    trackRun,
    httpHandler,
    getState: () => state,
  };
}

module.exports = {
  createHealthReporter,
  toSlug,
  DEFAULT_HEALTH_DIR,
};