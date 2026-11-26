'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const collector = require('./src/collector');
const { getDashboardHistory, getSummaryForStatus } = require('./src/db');
const { buildDossier, generateBriefing } = require('./src/briefing');
const { sendBriefingToTalk } = require('./src/talkClient');

const PORT = Number(process.env.MONITOR_PORT || process.env.PORT) || 5399;
const HOST = process.env.MONITOR_HOST || '127.0.0.1';
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 15_000;

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    const state = collector.getLatestState();
    return sendJson(res, 200, {
      status: 'ok',
      uptimeSec: Math.floor(process.uptime()),
      servicesTracked: state.services.length,
    });
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    const state = collector.getLatestState();
    const dbSummary = getSummaryForStatus();
    return sendJson(res, 200, {
      uptimeSec: Math.floor(process.uptime()),
      ...state,
      ...dbSummary,
    });
  }

  if (req.method === 'GET' && url.pathname === '/history') {
    const slug = url.searchParams.get('slug');
    if (!slug) return sendJson(res, 400, { error: 'Missing ?slug= parameter' });
    const hours = Math.min(168, Math.max(1, Number(url.searchParams.get('hours')) || 24));
    return sendJson(res, 200, getDashboardHistory(slug, hours));
  }

  if (req.method === 'POST' && url.pathname === '/poll') {
    const state = await collector.runOnce();
    return sendJson(res, 200, state);
  }

  if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/brief') {
    let body = {};
    if (req.method === 'POST') {
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    const hoursParam = body.hours ?? url.searchParams.get('hours');
    const hours = Math.min(168, Math.max(1, Number(hoursParam) || 24));
    const shouldPoll =
      body.poll !== undefined
        ? Boolean(body.poll)
        : url.searchParams.get('poll') !== 'false';
    const rawOnly =
      body.raw !== undefined
        ? Boolean(body.raw)
        : url.searchParams.get('raw') === 'true';
    const sendTalk =
      body.talk !== undefined
        ? Boolean(body.talk)
        : url.searchParams.get('talk') === 'true';
    const silent =
      body.silent !== undefined
        ? Boolean(body.silent)
        : url.searchParams.get('silent') === 'true';
    const focus = String(body.prompt ?? url.searchParams.get('prompt') ?? '');

    try {
      const liveState = shouldPoll ? await collector.runOnce() : collector.getLatestState();
      if (rawOnly) {
        const dossier = buildDossier({
          hours,
          liveState,
          uptimeSec: Math.floor(process.uptime()),
        });
        return sendJson(res, 200, { dossier });
      }

      const result = await generateBriefing({
        hours,
        focus,
        liveState,
        uptimeSec: Math.floor(process.uptime()),
      });

      if (sendTalk) {
        try {
          result.talk = await sendBriefingToTalk(result, { silent });
        } catch (talkErr) {
          result.talk = { sent: false, error: talkErr.message };
        }
      }

      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  return sendJson(res, 404, { error: 'Not found' });
});

async function start() {
  await collector.runOnce();

  setInterval(() => {
    collector.runOnce().catch((err) => {
      console.error('[health-sentinel] Poll error:', err.message);
    });
  }, POLL_INTERVAL_MS).unref();

  server.listen(PORT, HOST, () => {
    console.log(`health-sentinel daemon listening on http://${HOST}:${PORT}`);
    console.log(`Watching .health files in: ${collector.getLatestState().healthDir}`);
    console.log(`Run CLI dashboard with: npm run top`);
  });
}

function shutdown(sig) {
  console.log(`\nReceived ${sig}, shutting down...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start();

// NOTE: watchdog should run under systemd (NOT PM2) so it survives PM2 crashes.
// See instructions/ for the unit file. Manage with:
//   sudo systemctl start|stop|restart watchdog
//   sudo systemctl status watchdog
//   journalctl -u watchdog -f
