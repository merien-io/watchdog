'use strict';

const { execFile } = require('child_process');

function fetchPm2List() {
  return new Promise((resolve) => {
    execFile('pm2', ['jlist'], { timeout: 5000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) {
        return resolve({ ok: false, error: err?.message || 'pm2 jlist failed', processes: [] });
      }

      const startIdx = stdout.indexOf('[');
      if (startIdx === -1) {
        return resolve({ ok: false, error: 'Invalid pm2 jlist output', processes: [] });
      }

      try {
        const list = JSON.parse(stdout.slice(startIdx));
        return resolve({ ok: true, processes: Array.isArray(list) ? list : [] });
      } catch (parseErr) {
        return resolve({ ok: false, error: parseErr.message, processes: [] });
      }
    });
  });
}

function matchPm2Process(processes, healthDoc) {
  const pm2Id = healthDoc?.runtime?.pm2Id;
  const pm2Name = healthDoc?.runtime?.pm2Name;
  const serviceName = healthDoc?.service?.name;
  const slug = healthDoc?.service?.slug;

  if (pm2Id !== null && pm2Id !== undefined) {
    const byId = processes.find((p) => p.pm_id === pm2Id);
    if (byId) return byId;
  }

  const candidates = [pm2Name, serviceName, slug].filter(Boolean).map((s) => String(s).toLowerCase());
  return processes.find((p) => candidates.includes(String(p.name || '').toLowerCase())) || null;
}

module.exports = {
  fetchPm2List,
  matchPm2Process,
};