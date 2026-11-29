#!/usr/bin/env node
/**
 * drain-telegram-inbox.mjs — procesa intents seguros del agent inbox.
 *
 * Diseñado para automatización: solo ejecuta tareas allowlisted y nunca
 * aplica cambios de perfil/CV, nunca envía postulaciones, nunca ejecuta
 * comandos arbitrarios. Los intents ambiguos/peligrosos quedan pendientes.
 *
 * Uso:
 *   node scripts/drain-telegram-inbox.mjs [--dry-run] [--json]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = process.env.CAREER_OPS_ROOT || process.cwd();
const INBOX = process.env.CAREER_OPS_INBOX || join(ROOT, 'data', 'agent-inbox.md');
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const AS_JSON = args.includes('--json');

const SAFE_TASKS = {
  prefilter: { cmd: ['scripts/prefilter-shortlist.mjs', '--limit', '20', '--check-anki'], label: 'prefilter shortlist' },
  report: { cmd: ['scripts/automation-report.mjs', '--send'], label: 'automation report' },
  scan: { cmd: ['scripts/scan-report.mjs', '--telegram'], label: 'scan report' },
  status: { cmd: ['scripts/scheduler-status.mjs'], label: 'scheduler status' },
  queue: { cmd: ['scripts/auto-run.mjs', '--queue-only'], label: 'auto-run queue-only' },
  traces: { cmd: ['scripts/offer-trace.mjs', '--list', 'ag_pending'], label: 'offer traces ag_pending' },
  gaps: { cmd: null, label: 'skill gaps summary' },
};

function runNode(cmdArgs) {
  return execFileSync(process.execPath, cmdArgs, {
    cwd: ROOT,
    env: { ...process.env, CAREER_OPS_ROOT: ROOT },
    encoding: 'utf8',
    timeout: 300_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function parseInbox() {
  if (!existsSync(INBOX)) return [];
  return readFileSync(INBOX, 'utf8').split('\n').map((line, i) => {
    const m = /^- \[([ xX])\]\s*(.*)$/.exec(line.trim());
    if (!m) return null;
    return { num: i + 1 /* placeholder, replaced below */, line: i, done: m[1].toLowerCase() === 'x', text: m[2] };
  }).filter(Boolean).map((it, idx) => ({ ...it, num: idx + 1 }));
}

function normalize(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

function detectSafeTask(text) {
  const t = normalize(text);
  // Only process telegram-originated intents or explicit /run-like intents.
  const telegramIntent = t.includes('[telegram intent') || t.includes('[telegram unknown command');
  const explicitRun = /\b(run|ejecuta|corre|actualiza)\b/.test(t);
  if (!telegramIntent && !explicitRun) return { task: null, reason: 'not-telegram-intent' };

  // Dangerous/unconfirmed actions must stay pending.
  const dangerous = /\b(apply|postul|submit|enviar|send|email|cv\.md|profile\.yml|_profile\.md|article-digest|escribe perfil|actualiza perfil|modifica perfil|borra|delete|remove|commit|push)\b/;
  if (dangerous.test(t)) return { task: null, reason: 'needs-human-or-agent-session' };

  if (/\b(prefilter|pre-filtro|shortlist|gaps?\b.*actualiza|actualiza.*gaps?)\b/.test(t)) return { task: 'prefilter', reason: 'matched' };
  if (/\b(report|reporte|resumen)\b/.test(t)) return { task: 'report', reason: 'matched' };
  if (/\b(scan)\b/.test(t)) return { task: 'scan', reason: 'matched' };
  if (/\b(status|estado|scheduler)\b/.test(t)) return { task: 'status', reason: 'matched' };
  if (/\b(queue|cola)\b/.test(t)) return { task: 'queue', reason: 'matched' };
  if (/\b(traces|trazas)\b/.test(t)) return { task: 'traces', reason: 'matched' };
  if (/\b(gaps|brechas)\b/.test(t)) return { task: 'gaps', reason: 'matched' };
  return { task: null, reason: telegramIntent ? 'no-safe-task-matched' : 'not-telegram-intent' };
}

function resolveItem(item, result) {
  const expect = item.text.slice(0, 40);
  if (DRY_RUN) return { ok: true, dryRun: true };
  try {
    const out = runNode(['agent-inbox.mjs', 'resolve', String(item.num), '--expect', expect, '--result', result.slice(0, 180)]);
    return { ok: true, output: out.trim() };
  } catch (e) {
    return { ok: false, error: (e.stderr || e.stdout || e.message || String(e)).toString().slice(0, 300) };
  }
}

function runTask(task) {
  if (task === 'gaps') {
    const p = join(ROOT, 'data', 'skill-gaps.md');
    const txt = existsSync(p) ? readFileSync(p, 'utf8').slice(0, 1200) : '';
    return { ok: true, output: txt ? `gaps read (${txt.length} chars)` : 'no skill-gaps.md' };
  }
  const spec = SAFE_TASKS[task];
  if (!spec || !spec.cmd) return { ok: false, error: 'unknown task' };
  if (DRY_RUN) return { ok: true, dryRun: true, output: `would run ${spec.cmd.join(' ')}` };
  try {
    const out = runNode(spec.cmd);
    return { ok: true, output: out.trim().slice(0, 400) };
  } catch (e) {
    return { ok: false, error: (e.stderr || e.stdout || e.message || String(e)).toString().slice(0, 400) };
  }
}

export function drainInbox({ dryRun = DRY_RUN } = {}) {
  const items = parseInbox().filter((i) => !i.done);
  const summary = { ok: true, dryRun, scanned: items.length, resolved: 0, skipped: 0, failed: 0, details: [] };

  // Process newest-first? No, oldest-first is fair; but resolving changes numbers? No, resolve uses stable file positions at call time; our parse computed positions from current file. To avoid drift, reparse after each resolve.
  for (let guard = 0; guard < 200; guard++) {
    const current = parseInbox().filter((i) => !i.done);
    const next = current.find((i) => detectSafeTask(i.text).task);
    if (!next) break;
    const { task } = detectSafeTask(next.text);
    const taskRes = runTask(task);
    if (!taskRes.ok) {
      summary.failed++;
      summary.details.push({ num: next.num, task, status: 'failed', error: taskRes.error });
      // Do not resolve failed task; avoid infinite loop by breaking on first failure for this item.
      break;
    }
    const resolveRes = resolveItem(next, `auto-drain: ${task} ok${dryRun ? ' (dry-run)' : ''}`);
    if (resolveRes.ok) {
      summary.resolved++;
      summary.details.push({ num: next.num, task, status: 'resolved' });
    } else {
      summary.failed++;
      summary.details.push({ num: next.num, task, status: 'resolve-failed', error: resolveRes.error });
      break;
    }
  }

  const remaining = parseInbox().filter((i) => !i.done);
  summary.skipped = remaining.length;
  return summary;
}

if (isMainModule(import.meta.url)) {
  const result = drainInbox({ dryRun: DRY_RUN });
  if (AS_JSON) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`inbox-drain: scanned=${result.scanned} resolved=${result.resolved} skipped=${result.skipped} failed=${result.failed}${result.dryRun ? ' (dry-run)' : ''}`);
    for (const d of result.details) console.log(` - #${d.num} ${d.task}: ${d.status}${d.error ? ` — ${d.error}` : ''}`);
  }
  process.exit(result.failed ? 1 : 0);
}
