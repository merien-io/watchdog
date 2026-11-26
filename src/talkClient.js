'use strict';

const DEFAULT_NEXTCLOUD_URL = 'https://work.ioplus.nl';
const DEFAULT_TALK_ROOM = '524fbsqb';
const MAX_CHUNK_CHARS = 3500;

function getTalkConfig() {
  return {
    baseUrl: (process.env.NEXTCLOUD_URL || DEFAULT_NEXTCLOUD_URL).replace(/\/+$/, ''),
    roomToken: (process.env.NEXTCLOUD_TALK_ROOM || DEFAULT_TALK_ROOM).trim(),
    user: (process.env.NEXTCLOUD_USER || '').trim(),
    appPassword: (process.env.NEXTCLOUD_APP_PASSWORD || '').trim(),
  };
}

function splitMessage(text, maxLen = MAX_CHUNK_CHARS) {
  const str = String(text || '').trim();
  if (!str) return [];
  if (str.length <= maxLen) return [str];

  const chunks = [];
  let current = '';
  for (const line of str.split('\n')) {
    if ((current + '\n' + line).length > maxLen) {
      if (current) chunks.push(current.trim());
      current = line.length > maxLen ? line.slice(0, maxLen) : line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current.trim());
  return chunks;
}
function formatTalkBriefing(result) {
  const s = result.structured;
  if (!s) return result.report;

  const dossier = result.dossier || {};
  const h = dossier.host || {};
  const badge =
    s.status === 'healthy' ? '🟢 HEALTHY'
      : s.status === 'critical' ? '🔴 CRITICAL'
        : '🟡 ATTENTION';

  const lines = [];
  lines.push(`**${badge} — ${s.headline}**`);
  if (h.hostname) {
    lines.push(`_${h.hostname} · Load ${h.load1m} · RAM ${h.ramUsedPct}% · Disk ${h.diskUsedPct ?? '?'}%_`);
  }
  lines.push('');
  lines.push(s.intro);

  if (s.needsAttention.length > 0) {
    lines.push('');
    lines.push('**⚠️ Needs Attention**');
    for (const item of s.needsAttention) {
      lines.push(`- ${item}`);
    }
  }

  // Mobile-friendly compact scorecard bullets from real dossier numbers
  if (Array.isArray(dossier.services) && dossier.services.length > 0) {
    lines.push('');
    lines.push('**📊 Service Scorecard**');
    for (const svc of dossier.services) {
      const icon =
        svc.presence?.classification === 'ghost_dev' ? '⚪'
          : svc.presence?.classification === 'ghost_alert' ? '🔴'
            : svc.current.overallState === 'ok' ? '🟢'
              : svc.current.overallState === 'degraded' ? '🟡'
                : '🔴';
      const up = svc.windowStats?.uptimePct != null ? `${svc.windowStats.uptimePct}% up` : 'no snaps';
      const mem = svc.current.memoryMb != null ? `${Math.round(svc.current.memoryMb)}MB` : '-';
      const drift = svc.windowStats?.memDriftMb >= 25 ? ` (+${Math.round(svc.windowStats.memDriftMb)}MB)` : '';
      const kpi = svc.kpis?.[0] ? ` · ${svc.kpis[0].key}=${svc.kpis[0].current}` : '';
      lines.push(`- ${icon} **${svc.name}** (${svc.tier}): ${up} · ${mem}${drift}${kpi}`);
    }
  }

  if (Array.isArray(s.serviceReviews) && s.serviceReviews.length > 0) {
    lines.push('');
    lines.push('**🔍 Service-by-Service**');
    for (const r of s.serviceReviews) {
      const tag = r.verdict === 'ok' ? 'OK' : r.verdict.toUpperCase();
      lines.push(`- **${r.name}** [${tag}]: ${r.review}`);
    }
  }

  if (s.resolvedAndNoise.length > 0) {
    lines.push('');
    lines.push('**🧹 Resolved & Expected Noise**');
    for (const item of s.resolvedAndNoise) {
      lines.push(`- ${item}`);
    }
  }

  if (s.dailyTip) {
    lines.push('');
    lines.push(`**💡 Daily Tip (${s.dailyTip.target}) — ${s.dailyTip.title}**`);
    lines.push(s.dailyTip.tip);
  }

  const meta = result.meta || {};
  lines.push('');
  lines.push(`_Window: last ${meta.windowHours || 24}h · Model: ${meta.modelKey || meta.model || 'fallback'}_`);

  return lines.join('\n');
}

async function sendTalkMessage(message, { silent = false } = {}) {
  const { baseUrl, roomToken, user, appPassword } = getTalkConfig();

  if (!user || !appPassword) {
    throw new Error('Missing NEXTCLOUD_USER or NEXTCLOUD_APP_PASSWORD in .env');
  }
  if (!roomToken) {
    throw new Error('Missing NEXTCLOUD_TALK_ROOM');
  }

  const auth = Buffer.from(`${user}:${appPassword}`).toString('base64');
  const url = `${baseUrl}/ocs/v2.php/apps/spreed/api/v1/chat/${encodeURIComponent(roomToken)}`;
  const chunks = splitMessage(message);
  const messageIds = [];

  for (const chunk of chunks) {
    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'OCS-APIRequest': 'true',
      },
      body: JSON.stringify({
        message: chunk,
        silent: Boolean(silent),
      }),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = data?.ocs?.meta?.message || `HTTP ${res.status}`;
      throw new Error(`Nextcloud Talk error: ${detail}`);
    }

    const id = data?.ocs?.data?.id;
    if (id !== undefined) messageIds.push(id);
  }

  return {
    sent: true,
    roomToken,
    chunks: chunks.length,
    messageIds,
  };
}

async function sendBriefingToTalk(briefingResult, { silent = false } = {}) {
  const text = formatTalkBriefing(briefingResult);
  return sendTalkMessage(text, { silent });
}

module.exports = {
  sendTalkMessage,
  sendBriefingToTalk,
  formatTalkBriefing,
};