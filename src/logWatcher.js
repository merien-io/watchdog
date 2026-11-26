'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { stmts } = require('./db');

const MAX_READ_BYTES = 256 * 1024;
const INITIAL_TAIL_BYTES = 16 * 1024;

function normalizeErrorEvent(raw) {
  return String(raw)
    .replace(/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<TIME>')
    .replace(/\b\d{2}:\d{2}:\d{2}\b/g, '<CLOCK>')
    .replace(/https?:\/\/[^\s'"]+/gi, '<URL>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
    .replace(/\b\d{3,}\b/g, '<NUM>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
}

function isContinuationLine(line) {
  const t = line.trim();
  return (
    /^\s+at\s+/.test(line) ||
    /^\s+/.test(line) ||
    /^[}\]],?;?$/.test(t) ||
    /^Caused by:/i.test(t) ||
    /^\.\.\.\s+\d+\s+more/.test(t) ||
    /^\[Symbol\([^\]]+\)\]:/.test(t)
  );
}

function isNoisyObjectDumpLine(line) {
  const t = line.trim();
  return (
    /^['"][^'"]+['"]:\s*/.test(t) ||
    /^(headers|body|bodyUsed|ok|redirected|type|status|statusText|cookies|Symbol\()/.test(t) ||
    /^[}\]],?$/.test(t)
  );
}

function groupLogEvents(chunk) {
  const lines = chunk.split(/\r?\n/);
  const events = [];

  for (const line of lines) {
    if (!line.trim()) continue;

    if (isContinuationLine(line)) {
      if (events.length === 0) continue;
      if (!isNoisyObjectDumpLine(line) && events[events.length - 1].length < 800) {
        events[events.length - 1] += '\n' + line;
      }
    } else {
      events.push(line);
    }
  }

  return events;
}

function inspectErrorLog(slug, logPath) {
  if (!logPath || !fs.existsSync(logPath)) {
    return { newEvents: 0, newFingerprints: [] };
  }

  let stat;
  try {
    stat = fs.statSync(logPath);
  } catch {
    return { newEvents: 0, newFingerprints: [] };
  }

  const cursor = stmts.getCursor.get(logPath);
  let startOffset = 0;

  if (!cursor) {
    startOffset = Math.max(0, stat.size - INITIAL_TAIL_BYTES);
  } else if (cursor.inode !== stat.ino || stat.size < cursor.byte_offset) {
    startOffset = 0;
  } else {
    startOffset = cursor.byte_offset;
  }

  const now = new Date().toISOString();

  if (stat.size <= startOffset) {
    stmts.upsertCursor.run(logPath, stat.ino, stat.size, now);
    return { newEvents: 0, newFingerprints: [] };
  }

  const bytesToRead = Math.min(MAX_READ_BYTES, stat.size - startOffset);
  const readEnd = startOffset + bytesToRead;
  const buf = Buffer.alloc(bytesToRead);

  const fd = fs.openSync(logPath, 'r');
  try {
    fs.readSync(fd, buf, 0, bytesToRead, startOffset);
  } finally {
    fs.closeSync(fd);
  }

  stmts.upsertCursor.run(logPath, stat.ino, readEnd, now);

  let text = buf.toString('utf8');
  if (startOffset > 0 && !cursor) {
    const firstNewline = text.indexOf('\n');
    if (firstNewline !== -1) text = text.slice(firstNewline + 1);
  }

  const events = groupLogEvents(text);
  const grouped = new Map();

  for (const raw of events) {
    const pattern = normalizeErrorEvent(raw);
    if (!pattern) continue;
    const fp = crypto.createHash('sha256').update(`${slug}:${pattern}`).digest('hex').slice(0, 16);

    const existing = grouped.get(fp);
    if (existing) {
      existing.count++;
      existing.sampleRaw = raw.slice(0, 600);
    } else {
      grouped.set(fp, { fingerprint: fp, pattern, sampleRaw: raw.slice(0, 600), count: 1 });
    }
  }

  const newFingerprints = [];
  for (const item of grouped.values()) {
    const existed = Boolean(stmts.getFingerprint.get(item.fingerprint));
    stmts.upsertFingerprint.run(
      item.fingerprint,
      slug,
      item.pattern,
      item.sampleRaw,
      now,
      now,
      item.count,
      item.count
    );
    if (!existed) {
      newFingerprints.push(item);
    }
  }

  return {
    newEvents: events.length,
    newFingerprints,
  };
}

module.exports = {
  inspectErrorLog,
};