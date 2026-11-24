#!/usr/bin/env node
/**
 * scripts/telegram-log-review.mjs — revisor de la conversación de Telegram.
 *
 * Lee `data/automation/telegram-conversations.jsonl` (escrito por
 * `lib/telegram-log.mjs`) y busca señales de fricción: errores salientes,
 * entradas sin respuesta en 120 s, frases de frustración, comandos repetidos,
 * y mide latencia y callbacks. Solo señala; nunca cambia scores, keywords ni
 * envía nada.
 *
 * Modos:
 *   (sin flags)      imprime el informe; nunca escribe.
 *   --auto           analiza solo eventos posteriores al último `lastTs` del
 *                    estado; si hay señales, añade UN ítem a data/agent-inbox.md
 *                    y actualiza el estado. Sin señales no escribe nada.
 *
 * Uso:
 *   node scripts/telegram-log-review.mjs [--days 7] [--json]
 *     [--file <jsonl>] [--state <json>] [--inbox <md>] [--auto]
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';
import { readTelegramEvents, telegramLogPath, truncateText } from '../lib/telegram-log.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(SCRIPT_DIR);
const RESPONSE_WINDOW_MS = 120_000;
const MAX_SAMPLES = 3;
const DEFAULT_DAYS = 7;

const ERROR_MARKERS = [
  /❌/,
  /⚠/,
  /\bfalló\b/i,
  /\berror\b/i,
  /no encontré/i,
  /\buncertain\b/i,
];

const FRICTION_PHRASES = [
  'no funciona',
  'no entiendo',
  'otra vez',
  'sigue igual',
  'no aparece',
  'no me aparece',
  'no sirve',
  'sigue sin',
  'no lo veo',
  'no se ve',
  "doesn't work",
  'does not work',
  'not working',
  "don't understand",
  'do not understand',
  'still the same',
  'not showing',
  'not appearing',
  'again and again',
  'still not',
];

const USAGE = `Usage:
  node scripts/telegram-log-review.mjs [--days N] [--json]
    [--file data/automation/telegram-conversations.jsonl]
    [--state data/automation/telegram-review-state.json]
    [--inbox data/agent-inbox.md] [--auto]
`;

function tsMs(ts) {
  const n = new Date(ts).getTime();
  return Number.isNaN(n) ? 0 : n;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function sample(event) {
  return {
    ts: event.ts,
    ...(event.source ? { source: event.source } : {}),
    text: truncateText(event.text ?? event.data ?? '', 160),
  };
}

function pushSample(list, event) {
  if (list.length < MAX_SAMPLES) list.push(sample(event));
}

/**
 * Analiza una lista de eventos ya leídos. Exportado para tests.
 * `since`/`until` solo describen la ventana en el informe.
 */
export function analyzeEvents(events = [], { since = null, until = null } = {}) {
  const sorted = [...events].sort((a, b) => tsMs(a.ts) - tsMs(b.ts));
  const inbound = sorted.filter((e) => e.dir === 'in');
  const outbound = sorted.filter((e) => e.dir === 'out');
  const authorizedIn = inbound.filter((e) => e.authorized !== false);
  const outTimes = outbound.map((e) => tsMs(e.ts));

  const outgoingErrors = { count: 0, samples: [] };
  for (const e of outbound) {
    const text = String(e.text || '');
    if (e.ok === false || ERROR_MARKERS.some((re) => re.test(text))) {
      outgoingErrors.count++;
      pushSample(outgoingErrors.samples, e);
    }
  }

  const unanswered = { count: 0, samples: [] };
  for (const e of authorizedIn) {
    const t = tsMs(e.ts);
    const answered = outTimes.some((ot) => ot >= t && ot - t <= RESPONSE_WINDOW_MS);
    if (!answered) {
      unanswered.count++;
      pushSample(unanswered.samples, e);
    }
  }

  const friction = { count: 0, samples: [] };
  for (const e of authorizedIn) {
    const text = String(e.text || '').toLowerCase();
    if (!text) continue;
    if (FRICTION_PHRASES.some((p) => text.includes(p))) {
      friction.count++;
      pushSample(friction.samples, e);
    }
  }

  const commandCounts = new Map();
  for (const e of authorizedIn) {
    const m = String(e.text || '').trim().match(/^\/([a-zA-Z0-9_]+)/);
    if (!m) continue;
    commandCounts.set(m[1], (commandCounts.get(m[1]) || 0) + 1);
  }
  const repeatedCommands = [...commandCounts]
    .filter(([, count]) => count >= 3)
    .map(([command, count]) => ({ command, count }))
    .sort((a, b) => b.count - a.count || a.command.localeCompare(b.command));

  const callbackCounts = new Map();
  for (const e of inbound) {
    if (e.kind !== 'callback' || !e.data) continue;
    const type = String(e.data).split(':')[0] || String(e.data);
    callbackCounts.set(type, (callbackCounts.get(type) || 0) + 1);
  }

  const latencies = [];
  for (const e of authorizedIn) {
    const t = tsMs(e.ts);
    const next = outbound.find((o) => tsMs(o.ts) >= t);
    if (next) latencies.push(tsMs(next.ts) - t);
  }

  return {
    window: {
      since: since ?? (sorted.length ? sorted[0].ts : null),
      until: until ?? (sorted.length ? sorted[sorted.length - 1].ts : null),
      events: sorted.length,
      inbound: inbound.length,
      outbound: outbound.length,
    },
    outgoingErrors,
    unanswered,
    friction,
    repeatedCommands: { count: repeatedCommands.length, commands: repeatedCommands },
    callbacks: {
      total: [...callbackCounts.values()].reduce((a, b) => a + b, 0),
      byType: [...callbackCounts].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    },
    latencyMs: { median: median(latencies), samples: latencies.length },
  };
}

export function hasSignals(report) {
  return Boolean(
    report?.outgoingErrors?.count
    || report?.unanswered?.count
    || report?.friction?.count
    || report?.repeatedCommands?.count,
  );
}

export function formatReport(report) {
  const w = report.window;
  const lines = [
    `Telegram log review — ${w.events} evento(s) (${w.since ?? 'sin datos'} → ${w.until ?? 'sin datos'})`,
    `  Entrantes: ${w.inbound} · Salientes: ${w.outbound}`,
    `  Errores salientes: ${report.outgoingErrors.count}`,
    ...report.outgoingErrors.samples.map((s) => `    - [${s.ts}] ${s.text}`),
    `  Sin respuesta en 120 s: ${report.unanswered.count}`,
    ...report.unanswered.samples.map((s) => `    - [${s.ts}] ${s.text}`),
    `  Frases de fricción: ${report.friction.count}`,
    ...report.friction.samples.map((s) => `    - [${s.ts}] ${s.text}`),
  ];
  if (report.repeatedCommands.commands.length) {
    lines.push(`  Comandos repetidos (≥3): ${report.repeatedCommands.commands.map((c) => `/${c.command}×${c.count}`).join(', ')}`);
  } else {
    lines.push('  Comandos repetidos (≥3): 0');
  }
  lines.push(`  Callbacks: ${report.callbacks.total}${report.callbacks.byType.length ? ` (${report.callbacks.byType.map((c) => `${c.type}×${c.count}`).join(', ')})` : ''}`);
  lines.push(`  Latencia mediana: ${report.latencyMs.median === null ? 'n/d' : `${(report.latencyMs.median / 1000).toFixed(1)} s`} (${report.latencyMs.samples} respuesta(s))`);
  if (!hasSignals(report)) lines.push('  Sin señales de fricción.');
  return lines.join('\n');
}

export function buildInboxItem(report, { logFile }) {
  const parts = [];
  if (report.outgoingErrors.count) parts.push(`errores salientes ${report.outgoingErrors.count}`);
  if (report.unanswered.count) parts.push(`sin respuesta ${report.unanswered.count}`);
  if (report.friction.count) parts.push(`fricción ${report.friction.count}`);
  if (report.repeatedCommands.count) {
    parts.push(`comandos repetidos ${report.repeatedCommands.commands.map((c) => `/${c.command}×${c.count}`).join(', ')}`);
  }
  const samples = [
    ...report.outgoingErrors.samples.map((s) => s.text),
    ...report.unanswered.samples.map((s) => s.text),
    ...report.friction.samples.map((s) => s.text),
  ].filter(Boolean).slice(0, 3);
  const oneLine = parts.join('; ');
  return `TELEGRAM-REVIEW: ${oneLine}.${samples.length ? ` Muestras: ${samples.map((s) => JSON.stringify(s)).join(' | ')}.` : ''} Revisar ${logFile} (${report.window.since} → ${report.window.until}).`;
}

export function loadReviewState(path) {
  if (!existsSync(path)) return { lastTs: null };
  try {
    const data = JSON.parse(readFileSync(path, 'utf-8'));
    return { ...data, lastTs: data?.lastTs ?? null };
  } catch {
    return { lastTs: null };
  }
}

export function saveReviewState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  renameSync(tmp, path);
}

export function appendInboxItem(text, { root, inboxPath }) {
  execFileSync(process.execPath, [join(REPO_ROOT, 'agent-inbox.mjs'), 'add', text], {
    cwd: root,
    env: { ...process.env, CAREER_OPS_ROOT: root, CAREER_OPS_INBOX: inboxPath },
    stdio: 'pipe',
    timeout: 30_000,
  });
}

/**
 * Analiza el log y (solo con `auto`) escribe un ítem en el inbox cuando hay
 * señales nuevas. Devuelve un resumen serializable; nunca lanza por señales.
 */
export function runReview(opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date(opts.now ?? Date.now());
  const days = Number.isFinite(opts.days) && opts.days > 0 ? opts.days : DEFAULT_DAYS;
  const root = opts.root ?? process.env.CAREER_OPS_ROOT ?? process.cwd();
  const logFile = opts.file ?? telegramLogPath(root);
  const statePath = opts.state ?? join(root, 'data', 'automation', 'telegram-review-state.json');
  const inboxPath = opts.inbox ?? join(root, 'data', 'agent-inbox.md');

  const baseSince = new Date(now.getTime() - days * 86_400_000).toISOString();
  let since = baseSince;
  let previous = { lastTs: null };
  if (opts.auto) {
    previous = loadReviewState(statePath);
    if (previous.lastTs && tsMs(previous.lastTs) > tsMs(since)) since = previous.lastTs;
  }

  const events = readTelegramEvents(logFile, { since });
  const report = analyzeEvents(events, { since });

  let inboxItem = null;
  if (opts.auto && hasSignals(report)) {
    inboxItem = buildInboxItem(report, { logFile });
    if (typeof opts.appendInbox === 'function') opts.appendInbox(inboxItem);
    else appendInboxItem(inboxItem, { root, inboxPath });
    const lastTs = report.window.until ?? previous.lastTs ?? null;
    saveReviewState(statePath, {
      lastTs,
      lastRun: now.toISOString(),
      signals: {
        outgoingErrors: report.outgoingErrors.count,
        unanswered: report.unanswered.count,
        friction: report.friction.count,
        repeatedCommands: report.repeatedCommands.count,
      },
    });
  }

  return {
    status: opts.auto ? (inboxItem ? 'signals' : 'clean') : 'report',
    report,
    inboxItem,
    logFile,
    statePath,
    inboxPath,
    since,
  };
}

function parseArgs(argv) {
  const out = { days: DEFAULT_DAYS, json: false, auto: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes('=') ? arg.split(/=(.*)/s) : [arg, undefined];
    const next = () => inline ?? argv[++i];
    if (flag === '--days') out.days = Number(next());
    else if (flag === '--file') out.file = next();
    else if (flag === '--state') out.state = next();
    else if (flag === '--inbox') out.inbox = next();
    else if (flag === '--json') out.json = true;
    else if (flag === '--auto') out.auto = true;
    else if (flag === '--help' || flag === '-h') out.help = true;
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  const result = runReview(args);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${formatReport(result.report)}\n`);
  if (args.auto) {
    process.stdout.write(result.inboxItem
      ? `→ Señales nuevas: ítem añadido a ${result.inboxPath}\n`
      : '→ Sin señales nuevas; no se escribió nada.\n');
  }
}

if (isMainModule(import.meta.url)) main();
