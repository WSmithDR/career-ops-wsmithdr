#!/usr/bin/env node
/**
 * scan-report.mjs — resumen de último scan por portal.
 * Lee data/scan-runs.tsv (última fila) y data/scan-history.tsv (first_seen == fecha última corrida).
 * Uso:
 *   node scripts/scan-report.mjs            # texto
 *   node scripts/scan-report.mjs --json
 *   node scripts/scan-report.mjs --telegram  # texto compacto para Telegram
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCareerOpsRoot } from '../path-resolver.mjs';
import { SCAN_HISTORY_COLUMNS, parseScanHistoryLine } from '../lib/scan-history-columns.mjs';

const ROOT = getCareerOpsRoot();
const args = process.argv.slice(2);
const WANT_JSON = args.includes('--json');
const WANT_TG = args.includes('--telegram');

function readTsv(file) {
  if (!existsSync(file)) return { header: [], rows: [] };
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return { header: [], rows: [] };
  const header = lines[0].split('\t');
  const rows = lines.slice(1).map(l => {
    const cols = l.split('\t');
    const o = {};
    header.forEach((h, i) => { o[h] = cols[i] ?? ''; });
    return o;
  });
  return { header, rows };
}

function latestRun() {
  const { rows } = readTsv(join(ROOT, 'data', 'scan-runs.tsv'));
  return rows.length ? rows[rows.length - 1] : null;
}

function byPortalForDate(date) {
  const file = join(ROOT, 'data', 'scan-history.tsv');
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  const idx = Object.fromEntries(SCAN_HISTORY_COLUMNS.map((c, i) => [c, i]));
  const map = new Map();
  for (const line of lines.slice(1)) {
    const c = line.split('\t');
    if ((c[idx.first_seen] || '') !== date) continue;
    const portal = c[idx.portal] || 'unknown';
    const status = c[idx.status] || '';
    const r = map.get(portal) || { portal, total: 0, seen: 0, filtered: 0, expired: 0, other: 0 };
    r.total++;
    if (status === 'seen') r.seen++;
    else if (status === 'skipped_expired') r.expired++;
    else if (status.startsWith('skipped_')) r.filtered++;
    else r.other++;
    map.set(portal, r);
  }
  return [...map.values()].sort((a, b) => b.total - a.total || a.portal.localeCompare(b.portal));
}

function buildReport() {
  const run = latestRun();
  const runDate = run?.timestamp ? String(run.timestamp).slice(0, 10) : null;
  const portals = runDate ? byPortalForDate(runDate) : [];
  return { generatedAt: new Date().toISOString(), run, runDate, portals };
}

function fmtText(r) {
  if (!r.run) return 'No hay scan-runs.tsv.';
  const p = r.run;
  const lines = [
    `Scan: ${p.timestamp} (${p.status})`,
    `Empresas: ${p.companies} | Boards: ${p.boards} | Encontradas: ${p.found} | Nuevas: ${p.new_added} | Errores: ${p.errors}`,
    `Filtradas: título ${p.filtered_title}, ubicación ${p.filtered_location}, edad ${p.filtered_posting_age}, dupes ${p.dupes}`,
    '',
    'Por portal (first_seen del día del scan):',
    ...r.portals.map(x => `- ${x.portal}: ${x.total} (seen ${x.seen}, filtradas ${x.filtered}, expiradas ${x.expired}, otras ${x.other})`),
  ];
  return lines.join('\n');
}

function fmtTelegram(r) {
  if (!r.run) return '📡 *Scan*: sin datos aún.';
  const p = r.run;
  const lines = [
    `📡 *Último scan*`,
    `Fecha: ${String(p.timestamp).slice(0, 16).replace('T', ' ')} UTC · ${p.status}`,
    `Empresas: ${p.companies} · Boards: ${p.boards} · Encontradas: ${p.found}`,
    `Nuevas: ${p.new_added} · Dupes: ${p.dupes} · Errores: ${p.errors}`,
    `Filtros: título ${p.filtered_title}, ubicación ${p.filtered_location}, edad ${p.filtered_posting_age}`,
  ];
  if (r.portals.length) {
    lines.push('', '*Por portal:*');
    for (const x of r.portals.slice(0, 15)) {
      lines.push(`• ${x.portal}: ${x.total} (${x.seen} nuevas, ${x.filtered} filtradas)`);
    }
    if (r.portals.length > 15) lines.push(`• … +${r.portals.length - 15} portales`);
  }
  return lines.join('\n');
}

const report = buildReport();
if (WANT_JSON) console.log(JSON.stringify(report, null, 2));
else console.log(WANT_TG ? fmtTelegram(report) : fmtText(report));
