#!/usr/bin/env node
/**
 * offer-trace.mjs — trazas persistentes por oferta (evitar re-presentar descartadas/bajas).
 * Estados: no_jd | prefiltered_low | ag_pending | ag_done | discarded_reason
 * Key: hash estable (scripts/telegram-bot.mjs offerHash).
 * Datos en data/automation/offer-traces.json (user layer). No escribe perfil/CV.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { getCareerOpsRoot } from '../path-resolver.mjs';

export const TRACE_STATES = new Set(['no_jd', 'prefiltered_low', 'ag_pending', 'ag_done', 'discarded_reason']);

function resolveRoot(root) {
  return root || getCareerOpsRoot();
}

export function tracesPath(root) {
  return join(resolveRoot(root), 'data', 'automation', 'offer-traces.json');
}

function empty() {
  return { version: 1, items: {} };
}

export function loadTraces(root) {
  const file = tracesPath(root);
  if (!existsSync(file)) return empty();
  try {
    const d = JSON.parse(readFileSync(file, 'utf-8'));
    if (!d || d.version !== 1 || !d.items || typeof d.items !== 'object') return empty();
    return { version: 1, items: d.items };
  } catch {
    return empty();
  }
}

export function saveTraces(data, root) {
  const file = tracesPath(root);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, items: data.items || {} }, null, 2) + '\n', 'utf-8');
  renameSync(tmp, file);
}

export function getTrace(hash, root) {
  if (!hash) return null;
  const d = loadTraces(root);
  return d.items[String(hash)] || null;
}

export function setTrace(hash, patch, root) {
  if (!hash) return;
  const d = loadTraces(root);
  const key = String(hash);
  const prev = d.items[key] || {};
  const state = patch.state && TRACE_STATES.has(patch.state) ? patch.state : prev.state || 'ag_pending';
  d.items[key] = {
    hash: key,
    url: patch.url ?? prev.url ?? '',
    company: patch.company ?? prev.company ?? '',
    role: patch.role ?? prev.role ?? '',
    state,
    reason: patch.reason ?? prev.reason ?? '',
    reportNum: patch.reportNum ?? prev.reportNum ?? null,
    at: patch.at || prev.at || new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };
  saveTraces(d, root);
  return d.items[key];
}

export function listTracesByState(state, root) {
  if (!TRACE_STATES.has(state)) return [];
  const d = loadTraces(root);
  return Object.values(d.items).filter((t) => t.state === state);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--hash') args.hash = argv[++i];
    else if (a === '--url') args.url = argv[++i];
    else if (a === '--state') args.state = argv[++i];
    else if (a === '--reason') args.reason = argv[++i];
    else if (a === '--company') args.company = argv[++i];
    else if (a === '--role') args.role = argv[++i];
    else if (a === '--report') args.reportNum = Number(argv[++i]);
    else if (a === '--list') args.list = argv[++i];
    else if (a === '--json') args.json = true;
  }
  return args;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  const root = resolveRoot(undefined);
  if (args.list) {
    const rows = listTracesByState(args.list, root);
    if (args.json) console.log(JSON.stringify(rows, null, 2));
    else for (const r of rows) console.log(`${r.hash}\t${r.state}\t${r.company} — ${r.role}\t${r.reason || ''}`);
    process.exit(0);
  }
  if (args.hash && args.state) {
    const t = setTrace(args.hash, {
      state: args.state,
      url: args.url,
      company: args.company,
      role: args.role,
      reason: args.reason,
      reportNum: args.reportNum,
    }, root);
    console.log(JSON.stringify(t, null, 2));
    process.exit(0);
  }
  console.log('Usage: node scripts/offer-trace.mjs --hash <h> --state <state> [--reason ...] [--url ...] | --list <state> [--json]');
  process.exit(1);
}
