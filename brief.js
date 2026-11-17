'use strict';

const collector = require('./src/collector');
const { buildDossier, generateBriefing } = require('./src/briefing');

const PORT = Number(process.env.MONITOR_PORT || process.env.PORT) || 5399;
const HOST = process.env.MONITOR_HOST || '127.0.0.1';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

function printUsage() {
  console.log(`
Usage: node brief.js [options] [focus prompt]

Options:
  --hours <n>   Lookback window in hours (default: 24, max: 168)
  --no-poll     Skip refreshing .health/PM2 before generating briefing
  --raw         Print the gathered monitoring dossier JSON (no AI call)
  --json        Print the full AI briefing response JSON (structured + meta)
  --local       Bypass watchdog daemon and read SQLite/.health directly
  -h, --help    Show this help

Examples:
  npm run brief
  npm run brief -- "focus on scraping and errors"
  node brief.js --hours 12
  node brief.js --json
  node brief.js --raw
`);
}

function parseArgs(argv) {
  const opts = {
    hours: 24,
    poll: true,
    raw: false,
    json: false,
    local: false,
    help: false,
    promptParts: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--no-poll') {
      opts.poll = false;
    } else if (arg === '--raw') {
      opts.raw = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--local') {
      opts.local = true;
    } else if (arg === '--hours') {
      const val = Number(argv[++i]);
      if (Number.isFinite(val) && val > 0) opts.hours = Math.min(168, val);
    } else if (arg.startsWith('--hours=')) {
      const val = Number(arg.slice('--hours='.length));
      if (Number.isFinite(val) && val > 0) opts.hours = Math.min(168, val);
    } else {
      opts.promptParts.push(arg);
    }
  }

  return {
    ...opts,
    prompt: opts.promptParts.join(' ').trim(),
  };
}

async function fetchFromDaemon(opts) {
  const url = `http://${HOST}:${PORT}/brief`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(70_000),
    body: JSON.stringify({
      hours: opts.hours,
      poll: opts.poll,
      raw: opts.raw,
      prompt: opts.prompt,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Daemon HTTP ${res.status}`);
  }
  return data;
}

async function runLocally(opts) {
  const liveState = opts.poll ? await collector.runOnce() : null;
  if (opts.raw) {
    return {
      dossier: buildDossier({ hours: opts.hours, liveState }),
    };
  }
  return generateBriefing({
    hours: opts.hours,
    focus: opts.prompt,
    liveState,
  });
}

function statusBadge(status) {
  if (status === 'healthy') return `${C.green}${C.bold}● HEALTHY${C.reset}`;
  if (status === 'critical') return `${C.red}${C.bold}✖ CRITICAL${C.reset}`;
  return `${C.yellow}${C.bold}▲ ATTENTION${C.reset}`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  let result;
  let source = 'daemon';

  if (opts.local) {
    source = 'local';
    result = await runLocally(opts);
  } else {
    try {
      result = await fetchFromDaemon(opts);
    } catch {
      source = 'local';
      result = await runLocally(opts);
    }
  }

  if (opts.raw) {
    console.log(JSON.stringify(result.dossier, null, 2));
    return;
  }

  if (opts.json) {
    const { dossier: _omit, ...output } = result;
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  const meta = result.meta || {};
  const modelLabel = result.aiUsed
    ? `${meta.modelKey || meta.model} via ${meta.route} (${meta.durationMs}ms${meta.totalTokens ? `, ${meta.totalTokens} tok` : ''}, parse=${meta.parseMethod})`
    : `${C.yellow}deterministic fallback${C.reset}`;

  console.log('');
  console.log(`${C.bold}${C.cyan}FIRST ENGINEER STATUS BRIEFING${C.reset} ${C.dim}(last ${opts.hours}h | ${source} | ${modelLabel})${C.reset}`);
  if (result.structured?.status) {
    console.log(`${statusBadge(result.structured.status)}  ${C.bold}${result.structured.headline}${C.reset}`);
  }
  console.log(`${C.dim}${'─'.repeat(78)}${C.reset}`);
  console.log('');
  console.log(result.report);
  console.log('');
}

main().catch((err) => {
  console.error(`Error generating briefing: ${err.message}`);
  process.exit(1);
});