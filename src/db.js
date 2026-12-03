'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.MONITOR_DATA_DIR || path.resolve(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'monitor.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA synchronous = NORMAL;');

db.exec(`
CREATE TABLE IF NOT EXISTS services (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tier TEXT NOT NULL,
  mode TEXT NOT NULL,
  description TEXT,
  dependencies_json TEXT,
  prompt_instructions TEXT,
  endpoints_json TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS health_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  pm2_id INTEGER,
  pm2_status TEXT,
  restarts_total INTEGER,
  cpu_pct REAL,
  memory_mb REAL,
  http_status INTEGER,
  latency_ms INTEGER,
  heartbeat_status TEXT,
  heartbeat_age_sec INTEGER,
  overall_state TEXT NOT NULL,
  summary TEXT,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_slug_time ON health_snapshots(slug, recorded_at);

CREATE TABLE IF NOT EXISTS kpi_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  kpi_key TEXT NOT NULL,
  kpi_type TEXT NOT NULL,
  kpi_kind TEXT NOT NULL,
  unit TEXT,
  label TEXT,
  value REAL NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kpi_lookup ON kpi_samples(slug, kpi_key, recorded_at);

CREATE TABLE IF NOT EXISTS log_cursors (
  log_path TEXT PRIMARY KEY,
  inode INTEGER NOT NULL,
  byte_offset INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS log_fingerprints (
  fingerprint TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  normalized_pattern TEXT NOT NULL,
  sample_raw TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  total_count INTEGER NOT NULL DEFAULT 1,
  last_delta INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_fp_slug_time ON log_fingerprints(slug, last_seen_at);

CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_time ON health_snapshots(recorded_at);
CREATE INDEX IF NOT EXISTS idx_kpis_time ON kpi_samples(recorded_at);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status, opened_at);
`);

const stmts = {
  upsertService: db.prepare(`
    INSERT INTO services (slug, name, tier, mode, description, dependencies_json, prompt_instructions, endpoints_json, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      name = excluded.name,
      tier = excluded.tier,
      mode = excluded.mode,
      description = excluded.description,
      dependencies_json = excluded.dependencies_json,
      prompt_instructions = excluded.prompt_instructions,
      endpoints_json = excluded.endpoints_json,
      last_seen_at = excluded.last_seen_at
  `),

  insertSnapshot: db.prepare(`
    INSERT INTO health_snapshots (
      slug, recorded_at, pm2_id, pm2_status, restarts_total, cpu_pct, memory_mb,
      http_status, latency_ms, heartbeat_status, heartbeat_age_sec, overall_state, summary, last_error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),

  insertKpi: db.prepare(`
    INSERT INTO kpi_samples (slug, kpi_key, kpi_type, kpi_kind, unit, label, value, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),

  getCursor: db.prepare(`SELECT * FROM log_cursors WHERE log_path = ?`),
  upsertCursor: db.prepare(`
    INSERT INTO log_cursors (log_path, inode, byte_offset, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(log_path) DO UPDATE SET
      inode = excluded.inode,
      byte_offset = excluded.byte_offset,
      updated_at = excluded.updated_at
  `),

  getFingerprint: db.prepare(`SELECT * FROM log_fingerprints WHERE fingerprint = ?`),
  upsertFingerprint: db.prepare(`
    INSERT INTO log_fingerprints (fingerprint, slug, normalized_pattern, sample_raw, first_seen_at, last_seen_at, total_count, last_delta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(fingerprint) DO UPDATE SET
      sample_raw = excluded.sample_raw,
      last_seen_at = excluded.last_seen_at,
      total_count = log_fingerprints.total_count + excluded.total_count,
      last_delta = excluded.last_delta
  `),

  getOpenIncident: db.prepare(`
    SELECT * FROM incidents WHERE slug = ? AND title = ? AND status = 'open' LIMIT 1
  `),
  openIncident: db.prepare(`
    INSERT INTO incidents (slug, severity, title, detail, status, opened_at, last_seen_at)
    VALUES (?, ?, ?, ?, 'open', ?, ?)
  `),
  touchIncident: db.prepare(`
    UPDATE incidents SET detail = ?, last_seen_at = ?, severity = ? WHERE id = ?
  `),
  resolveOpenIncidents: db.prepare(`
    UPDATE incidents SET status = 'resolved', resolved_at = ?
    WHERE slug = ? AND status = 'open'
  `),
  resolveOtherIncidents: db.prepare(`
    UPDATE incidents SET status = 'resolved', resolved_at = ?
    WHERE slug = ? AND status = 'open' AND title != ?
  `),
  // purge service statements
  deleteService: db.prepare(`DELETE FROM services WHERE slug = ?`),
  deleteSnapshots: db.prepare(`DELETE FROM health_snapshots WHERE slug = ?`),
  deleteKpis: db.prepare(`DELETE FROM kpi_samples WHERE slug = ?`),
  deleteIncidents: db.prepare(`DELETE FROM incidents WHERE slug = ?`),
  deleteFingerprints: db.prepare(`DELETE FROM log_fingerprints WHERE slug = ?`),
};

function runInTransaction(fn) {
  db.exec('BEGIN');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function getKpi24hSummary() {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const rows = db.prepare(`
    SELECT slug, kpi_key, kpi_type, kpi_kind, unit,
           MIN(value) AS min_val, MAX(value) AS max_val,
           ROUND(AVG(value), 1) AS avg_val, SUM(value) AS sum_val,
           COUNT(*) AS samples
    FROM kpi_samples
    WHERE recorded_at >= ?
    GROUP BY slug, kpi_key
  `).all(since);

  const map = {};
  for (const r of rows) {
    map[`${r.slug}:${r.kpi_key}`] = r;
  }
  return map;
}

function getRestarts24hBySlug() {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const rows = db.prepare(`
    SELECT slug,
           SUM(CASE WHEN prev_r IS NOT NULL AND restarts_total > prev_r THEN restarts_total - prev_r ELSE 0 END) AS restarts_24h
    FROM (
      SELECT slug,
             restarts_total,
             LAG(restarts_total) OVER (PARTITION BY slug ORDER BY id) AS prev_r
      FROM health_snapshots
      WHERE recorded_at >= ? AND restarts_total IS NOT NULL
    )
    GROUP BY slug
  `).all(since);

  const map = {};
  for (const r of rows) {
    map[r.slug] = r.restarts_24h || 0;
  }
  return map;
}

function getDashboardHistory(slug, hours = 24) {
  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();

  const snapshots = db.prepare(`
    SELECT recorded_at, overall_state, memory_mb, cpu_pct, restarts_total, latency_ms, heartbeat_status
    FROM health_snapshots
    WHERE slug = ? AND recorded_at >= ?
    ORDER BY recorded_at ASC
    LIMIT 1440
  `).all(slug, since);

  const kpis = db.prepare(`
    SELECT kpi_key, kpi_type, kpi_kind, unit, label,
           MIN(value) AS min_val, MAX(value) AS max_val, AVG(value) AS avg_val, SUM(value) AS sum_val,
           COUNT(*) AS samples
    FROM kpi_samples
    WHERE slug = ? AND recorded_at >= ?
    GROUP BY kpi_key
  `).all(slug, since);

  const errors = db.prepare(`
    SELECT fingerprint, normalized_pattern, sample_raw, first_seen_at, last_seen_at, total_count, last_delta
    FROM log_fingerprints
    WHERE slug = ?
    ORDER BY last_seen_at DESC
    LIMIT 25
  `).all(slug);

  const incidents = db.prepare(`
    SELECT * FROM incidents
    WHERE slug = ?
    ORDER BY opened_at DESC
    LIMIT 20
  `).all(slug);

  return { snapshots, kpis, errors, incidents };
}

let cachedSummary = null;
let lastSummaryAt = 0;
const SUMMARY_TTL_MS = 5000;

function getSummaryForStatus() {
  const now = Date.now();
  if (cachedSummary && (now - lastSummaryAt) < SUMMARY_TTL_MS) {
    return cachedSummary;
  }

  const openIncidents = db.prepare(`
    SELECT * FROM incidents WHERE status = 'open' ORDER BY opened_at DESC LIMIT 20
  `).all();

  const recentErrors = db.prepare(`
    SELECT slug, fingerprint, normalized_pattern, sample_raw, first_seen_at, last_seen_at, total_count, last_delta
    FROM log_fingerprints
    ORDER BY last_seen_at DESC
    LIMIT 15
  `).all();

  const dbStats = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM health_snapshots) AS snapshotCount,
      (SELECT COUNT(*) FROM kpi_samples) AS kpiCount,
      (SELECT COUNT(*) FROM log_fingerprints) AS fingerprintCount
  `).get();

  cachedSummary = {
    openIncidents,
    recentErrors,
    kpi24h: getKpi24hSummary(),
    restarts24h: getRestarts24hBySlug(),
    dbStats,
    dbPath: DB_PATH,
  };
  lastSummaryAt = now;

  return cachedSummary;
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function getBriefingData(hours = 24) {
  const windowHours = Math.min(168, Math.max(1, Number(hours) || 24));
  const nowMs = Date.now();
  const since = new Date(nowMs - windowHours * 3600 * 1000).toISOString();
  const midpoint = new Date(nowMs - (windowHours / 2) * 3600 * 1000).toISOString();
  const prevSince = new Date(nowMs - windowHours * 2 * 3600 * 1000).toISOString();
  const ghostCutoff = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();

  const services = db.prepare(`
    SELECT slug, name, tier, mode, description, dependencies_json, prompt_instructions,
           endpoints_json, first_seen_at, last_seen_at
    FROM services
    WHERE last_seen_at >= ?
    ORDER BY
      CASE tier WHEN 'critical' THEN 1 WHEN 'standard' THEN 2 ELSE 3 END,
      name ASC
  `).all(ghostCutoff).map((row) => ({
    slug: row.slug,
    name: row.name,
    tier: row.tier,
    mode: row.mode,
    description: row.description || '',
    dependencies: safeJsonParse(row.dependencies_json, []),
    promptInstructions: row.prompt_instructions || '',
    endpoints: safeJsonParse(row.endpoints_json, null),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  }));

  const allTimeStats = db.prepare(`
    SELECT slug, COUNT(*) AS total_snapshots, MIN(recorded_at) AS first_recorded_at
    FROM health_snapshots
    GROUP BY slug
  `).all();

  const latestSnapshots = db.prepare(`
    SELECT s.*
    FROM health_snapshots s
    INNER JOIN (
      SELECT slug, MAX(id) AS max_id
      FROM health_snapshots
      GROUP BY slug
    ) latest ON s.id = latest.max_id
  `).all();

  const snapshotRollups = db.prepare(`
    SELECT slug,
           COUNT(*) AS samples,
           SUM(CASE WHEN overall_state IN ('ok', 'degraded') THEN 1 ELSE 0 END) AS up_count,
           SUM(CASE WHEN overall_state = 'ok' THEN 1 ELSE 0 END) AS ok_count,
           SUM(CASE WHEN overall_state = 'degraded' THEN 1 ELSE 0 END) AS degraded_count,
           SUM(CASE WHEN overall_state = 'error' THEN 1 ELSE 0 END) AS error_count,
           ROUND(AVG(latency_ms), 1) AS avg_latency_ms,
           MAX(latency_ms) AS max_latency_ms,
           ROUND(AVG(CASE WHEN recorded_at < ? THEN latency_ms END), 1) AS early_avg_latency_ms,
           ROUND(AVG(CASE WHEN recorded_at >= ? THEN latency_ms END), 1) AS late_avg_latency_ms,
           ROUND(AVG(memory_mb), 1) AS avg_memory_mb,
           MAX(memory_mb) AS max_memory_mb,
           ROUND(AVG(CASE WHEN recorded_at < ? THEN memory_mb END), 1) AS early_avg_memory_mb,
           ROUND(AVG(CASE WHEN recorded_at >= ? THEN memory_mb END), 1) AS late_avg_memory_mb
    FROM health_snapshots
    WHERE recorded_at >= ?
    GROUP BY slug
  `).all(midpoint, midpoint, midpoint, midpoint, since);

  const prevSnapshotRollups = db.prepare(`
    SELECT slug,
           COUNT(*) AS samples,
           SUM(CASE WHEN overall_state IN ('ok', 'degraded') THEN 1 ELSE 0 END) AS up_count,
           SUM(CASE WHEN overall_state = 'ok' THEN 1 ELSE 0 END) AS ok_count,
           ROUND(AVG(latency_ms), 1) AS avg_latency_ms,
           ROUND(AVG(memory_mb), 1) AS avg_memory_mb
    FROM health_snapshots
    WHERE recorded_at >= ? AND recorded_at < ?
    GROUP BY slug
  `).all(prevSince, since);

  const restartDeltas = db.prepare(`
    SELECT slug,
           SUM(CASE WHEN recorded_at >= ? AND prev_r IS NOT NULL AND restarts_total > prev_r THEN restarts_total - prev_r ELSE 0 END) AS restarts_observed,
           SUM(CASE WHEN recorded_at < ? AND prev_r IS NOT NULL AND restarts_total > prev_r THEN restarts_total - prev_r ELSE 0 END) AS prev_restarts_observed
    FROM (
      SELECT slug,
             recorded_at,
             restarts_total,
             LAG(restarts_total) OVER (PARTITION BY slug ORDER BY id) AS prev_r
      FROM health_snapshots
      WHERE recorded_at >= ? AND restarts_total IS NOT NULL
    )
    GROUP BY slug
  `).all(since, since, prevSince);

  const windowLastErrors = db.prepare(`
    SELECT slug, last_error, COUNT(*) AS hits, MAX(recorded_at) AS last_seen_at
    FROM health_snapshots
    WHERE recorded_at >= ? AND last_error IS NOT NULL AND TRIM(last_error) != ''
    GROUP BY slug, last_error
    ORDER BY last_seen_at DESC
  `).all(since);

  const kpiRollups = db.prepare(`
    SELECT slug, kpi_key, kpi_type, kpi_kind, unit, label,
           MIN(value) AS min_val, MAX(value) AS max_val,
           ROUND(AVG(value), 1) AS avg_val,
           COUNT(*) AS samples
    FROM kpi_samples
    WHERE recorded_at >= ?
    GROUP BY slug, kpi_key
  `).all(since);

  const prevKpiRollups = db.prepare(`
    SELECT slug, kpi_key,
           MIN(value) AS min_val, MAX(value) AS max_val,
           ROUND(AVG(value), 1) AS avg_val,
           COUNT(*) AS samples
    FROM kpi_samples
    WHERE recorded_at >= ? AND recorded_at < ?
    GROUP BY slug, kpi_key
  `).all(prevSince, since);

  const latestKpis = db.prepare(`
    SELECT k.slug, k.kpi_key, k.value AS latest_val, k.recorded_at AS latest_at
    FROM kpi_samples k
    INNER JOIN (
      SELECT slug, kpi_key, MAX(id) AS max_id
      FROM kpi_samples
      WHERE recorded_at >= ?
      GROUP BY slug, kpi_key
    ) latest ON k.id = latest.max_id
  `).all(since);

  const openIncidents = db.prepare(`
    SELECT id, slug, severity, title, detail, status, opened_at, last_seen_at
    FROM incidents
    WHERE status = 'open'
    ORDER BY
      CASE severity WHEN 'critical' THEN 1 ELSE 2 END,
      opened_at DESC
    LIMIT 25
  `).all();

  const resolvedIncidents = db.prepare(`
    SELECT id, slug, severity, title, detail, status, opened_at, last_seen_at, resolved_at
    FROM incidents
    WHERE status = 'resolved' AND (resolved_at >= ? OR opened_at >= ?)
    ORDER BY resolved_at DESC
    LIMIT 25
  `).all(since, since);

  const recentErrors = db.prepare(`
    SELECT slug, fingerprint, normalized_pattern, sample_raw, first_seen_at, last_seen_at, total_count, last_delta
    FROM log_fingerprints
    WHERE last_seen_at >= ?
    ORDER BY last_seen_at DESC
    LIMIT 25
  `).all(since);

  return {
    windowHours,
    since,
    services,
    allTimeStats,
    latestSnapshots,
    snapshotRollups,
    prevSnapshotRollups,
    restartDeltas,
    windowLastErrors,
    kpiRollups,
    prevKpiRollups,
    latestKpis,
    openIncidents,
    resolvedIncidents,
    recentErrors,
  };
}

function purgeService(slug) {
  if (!slug || typeof slug !== 'string') {
    throw new Error('Valid service slug required for purge');
  }
  return runInTransaction(() => {
    const snapshots = stmts.deleteSnapshots.run(slug).changes;
    const kpis = stmts.deleteKpis.run(slug).changes;
    const incidents = stmts.deleteIncidents.run(slug).changes;
    const fingerprints = stmts.deleteFingerprints.run(slug).changes;
    const services = stmts.deleteService.run(slug).changes;

    return {
      slug,
      deleted: services > 0,
      snapshots,
      kpis,
      incidents,
      fingerprints,
    };
  });
}

module.exports = {
  db,
  DB_PATH,
  stmts,
  runInTransaction,
  purgeService,
  getDashboardHistory,
  getSummaryForStatus,
  getBriefingData,
};
