#!/usr/bin/env node
/**
 * scripts/notify-new-shortlist.mjs — Envía ofertas del shortlist por Telegram.
 *
 * Lee `data/shortlist.md`, numera las ofertas y envía por Telegram las ofertas
 * con empresa, rol, contexto, URL y comandos sugeridos (/apply N, /cv N, /skip N).
 *
 * Por defecto envía solo la sección "Worth a look" y solo ofertas no notificadas
 * antes (delta). El estado se guarda en data/automation/telegram-notified.json.
 *
 * Variables de entorno:
 *   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
 *
 * Uso:
 *   node scripts/notify-new-shortlist.mjs                 # delta, Worth a look
 *   node scripts/notify-new-shortlist.mjs --all           # todas las secciones
 *   node scripts/notify-new-shortlist.mjs --section worth # sección concreta
 *   node scripts/notify-new-shortlist.mjs --force         # reenvía aunque ya notificadas
 *   node scripts/notify-new-shortlist.mjs --dry-run       # preview, no envía
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { offerHash, encodeCallback } from './telegram-bot.mjs';
import { logTelegramEvent } from '../lib/telegram-log.mjs';
import { getTrace } from './offer-trace.mjs';

const DATA_ROOT = process.env.CAREER_OPS_ROOT || process.cwd();
const SHORTLIST = join(DATA_ROOT, 'data', 'shortlist.md');
const STATE_FILE = join(DATA_ROOT, 'data', 'automation', 'telegram-notified.json');

function loadTelegramEnv() {
  const f = join(DATA_ROOT, 'config', 'telegram.env');
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, 'utf-8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key]) continue;
    process.env[key] = t.slice(eq + 1).trim();
  }
}
loadTelegramEnv();

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const DRY_RUN = process.argv.includes('--dry-run');
const SEND_ALL = process.argv.includes('--all');
const FORCE = process.argv.includes('--force');
const ONLY_SECTION_ARG = process.argv.find((a) => a === '--section' || a.startsWith('--section='));
const SECTION = ONLY_SECTION_ARG
  ? ONLY_SECTION_ARG.split('=')[1] || process.argv[process.argv.indexOf(ONLY_SECTION_ARG) + 1] || ''
  : '';

const USAGE = `Usage:
  node scripts/notify-new-shortlist.mjs [--all] [--section <name>] [--force] [--dry-run]
`;

function log(...args) { console.log(...args); }
function err(...args) { console.error(...args); }

function loadState() {
  if (!existsSync(STATE_FILE)) return { version: 1, notified: {} };
  try {
    const data = JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
    if (!data || typeof data !== 'object') return { version: 1, notified: {} };
    if (!data.notified || typeof data.notified !== 'object') data.notified = {};
    data.version = 1;
    return data;
  } catch {
    return { version: 1, notified: {} };
  }
}

function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf-8');
  writeFileSync(STATE_FILE, readFileSync(tmp, 'utf-8'), 'utf-8');
}

function offerKey(offer) {
  return offer.url || `${offer.company}||${offer.role}`.toLowerCase();
}

function parseShortlist(text) {
  const sections = {};
  let current = null;
  let counter = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const mSec = line.match(/^##\s+(.+)$/);
    if (mSec) {
      current = mSec[1].trim().toLowerCase();
      sections[current] = sections[current] || [];
      continue;
    }

    const mOffer = line.match(/^-\s+(.+)$/);
    if (mOffer && current) {
      const body = mOffer[1];
      const urlMatch = body.match(/\s(https?:\/\/\S+)$/);
      const url = urlMatch ? urlMatch[1].trim() : '';
      const withoutUrl = url ? body.replace(urlMatch[0], '').trim() : body;
      const parts = withoutUrl.split(/—/).map((p) => p.trim());
      const company = parts[0] || '';
      const role = parts.slice(1, -1).join(' — ').trim() || parts[1] || '';
      const context = parts[parts.length - 1] || '';

      counter++;
      const offer = { id: counter, company, role, context, url };
      offer.hash = offerHash(offer);
      // Skip offers marked as low-fit/discarded via traces
      const tr = getTrace(offer.hash, DATA_ROOT);
      if (tr && (tr.state === 'prefiltered_low' || tr.state === 'discarded_reason')) continue;
      sections[current].push(offer);
    }
  }

  return { sections, total: counter };
}

function telegramSendOnce(chatId, body) {
  const payload = JSON.stringify(body);
  const script = `
    import { request } from 'node:https';
    const data = ${JSON.stringify(payload)};
    const opts = {
      hostname: 'api.telegram.org', port: 443,
      path: '/bot${TOKEN}/sendMessage', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    };
    const req = request(opts, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => { process.stdout.write(body); process.exit(res.statusCode >= 200 && res.statusCode < 300 ? 0 : 1); });
    });
    req.on('error', (e) => { console.error(e.message); process.exit(1); });
    req.write(data); req.end();
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe', timeout: 30_000, encoding: 'utf-8' });
    return { ok: true, raw: out };
  } catch (e) {
    const raw = String(e?.stdout || e?.stderr || e?.message || e);
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    return { ok: false, raw, parsed };
  }
}

function telegramSendMessage(chatId, text, replyMarkup) {
  if (DRY_RUN) {
    log('[dry-run] Telegram:', text.slice(0, 140).replace(/\n/g, ' | '));
    return { ok: true };
  }
  if (!TOKEN || !CHAT_ID) throw new Error('Faltan TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID');

  const body = { chat_id: chatId, text, disable_web_page_preview: true };
  if (replyMarkup) body.reply_markup = replyMarkup;
  let res = telegramSendOnce(chatId, body);
  logTelegramEvent({
    dir: 'out', kind: 'sendMessage', source: 'notify-shortlist', chatId, text, ok: res.ok,
    ...(res.ok ? {} : { error: String(res.parsed?.description || res.raw).slice(0, 500) }),
  }, DATA_ROOT);
  if (!res.ok) err(`✗ Telegram error: ${String(res.parsed?.description || res.raw).slice(0, 200)}`);
  return { ok: res.ok };
}

import { findReportForOffer } from '../scripts/telegram-bot.mjs';

function readFileSafe(file) {
  try { return readFileSync(file, 'utf-8'); } catch { return ''; }
}

function findReportFile(num, root) {
  const dir = join(root, 'reports');
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.startsWith(`${num}-`) && f.endsWith('.md')).sort();
  return files.length ? join(dir, files[0]) : null;
}

function extractSection(text, heading) {
  const start = String(text || '').indexOf(heading);
  if (start < 0) return '';
  const body = String(text || '').slice(start).split('\n').slice(1);
  const lines = [];
  for (const line of body) {
    if (/^##\s+/.test(line)) break;
    lines.push(line);
  }
  return lines.join('\n').replace(/\s+/g, ' ').trim();
}

function compactRequirements(text, maxItems = 3, maxLen = 260) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const parts = clean.split(/(?<=[.;:])\s+|\s+[•\-]\s+|\n+/).map((s) => s.replace(/^[•\-]\s*/, '').trim()).filter(Boolean);
  const items = [];
  let total = 0;
  for (const p of parts.length ? parts : [clean]) {
    const item = p.length > 110 ? `${p.slice(0, 107)}…` : p;
    if (total + item.length > maxLen) break;
    items.push(item);
    total += item.length;
    if (items.length >= maxItems) break;
  }
  return items;
}

function readReportInfo(num, root) {
  const file = findReportFile(num, root);
  if (!file) return null;
  const text = readFileSafe(file);
  const scoreM = text.match(/\*\*Score:\*\*\s*([^\n]+)/);
  const recM = text.match(/\*\*Recommendation:\*\*\s*([^\n]+)/);
  const fitM = text.match(/Fit reasoning:\s*([^\n]+)/);
  return {
    scoreLine: scoreM ? scoreM[1].trim() : '',
    recommendation: recM ? recM[1].trim() : '',
    fitLine: fitM ? fitM[1].trim() : '',
    mustHave: extractSection(text, '### B.1 Must-have requirements'),
    niceToHave: extractSection(text, '### B.2 Nice-to-have requirements'),
  };
}

function offerRequirementLines(offer) {
  const found = findReportForOffer(offer, { root: DATA_ROOT });
  if (!found?.num) return ['Requisitos: sin reporte/JD archivada (no confirmo desde el título).'];
  const info = readReportInfo(found.num, DATA_ROOT);
  if (!info) return ['Requisitos: reporte señalado pero no pude leerlo.'];
  const lines = [];
  const meta = [info.scoreLine, info.recommendation, info.fitLine].filter(Boolean).join(' | ');
  if (meta) lines.push(`Reporte: ${meta}`);
  const must = compactRequirements(info.mustHave, 3);
  const nice = compactRequirements(info.niceToHave, 2);
  if (must.length) { lines.push('Must-have:'); for (const m of must) lines.push(`- ${m}`); }
  if (nice.length) { lines.push('Nice-to-have:'); for (const n of nice) lines.push(`- ${n}`); }
  if (!must.length && !nice.length) lines.push('Requisitos: sin secciones B.1/B.2 legibles.');
  return lines;
}

function buildOfferMessage(offer) {
  const reqLines = offerRequirementLines(offer);
  return [
    `${offer.company} — ${offer.role}`,
    `Ubicación/contexto: ${offer.context || 'No especificada'}`,
    ...reqLines,
    `Link: ${offer.url}`,
  ].join('\n');
}

function buildOfferKeyboard(offer) {
  return {
    inline_keyboard: [[
      { text: 'Elegir', callback_data: encodeCallback({ type: 'o', hash: offer.hash }) },
      { text: 'Por qué no', callback_data: encodeCallback({ type: 'w', hash: offer.hash }) },
    ]],
  };
}

function buildControlKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '✅ Preparar seleccionadas', callback_data: encodeCallback({ type: 'p' }) }],
      [
        { text: '💬 ¿Por qué no?', callback_data: encodeCallback({ type: 'w' }) },
        { text: '🔄 Actualizar', callback_data: encodeCallback({ type: 'l' }) },
        { text: '❌ Cerrar', callback_data: encodeCallback({ type: 'x' }) },
      ],
    ],
  };
}

function buildSummary(count, sectionLabel, skipped) {
  const delta = skipped > 0 ? ` (${skipped} ya notificadas)` : '';
  return `Shortlist ${sectionLabel}\n${count} oferta(s) nueva(s)${delta}. Usa los botones por oferta.`;
}

async function main() {
  if (!existsSync(SHORTLIST)) {
    err(`✗ No existe ${SHORTLIST}`);
    process.exit(1);
  }

  const text = readFileSync(SHORTLIST, 'utf-8');
  const { sections } = parseShortlist(text);
  const state = loadState();

  const targetSections = SEND_ALL
    ? Object.keys(sections)
    : SECTION
      ? [SECTION.toLowerCase()]
      : ['worth a look'];

  let sent = 0;
  let skipped = 0;

  for (const section of targetSections) {
    const offers = sections[section];
    if (!offers || offers.length === 0) continue;

    const label = section === 'worth a look' ? 'Worth a look' : section.charAt(0).toUpperCase() + section.slice(1);
    const fresh = [];
    for (const offer of offers) {
      const key = offerKey(offer);
      if (!FORCE && state.notified[key]) { skipped++; continue; }
      fresh.push(offer);
    }

    if (fresh.length === 0) {
      log(`Sin ofertas nuevas en "${label}" (${offers.length} ya notificadas).`);
      continue;
    }

    await telegramSendMessage(CHAT_ID, buildSummary(fresh.length, label, skipped), buildControlKeyboard());

    for (const offer of fresh) {
      const res = await telegramSendMessage(CHAT_ID, buildOfferMessage(offer), buildOfferKeyboard(offer));
      if (res.ok) {
        sent++;
        state.notified[offerKey(offer)] = { at: new Date().toISOString(), section, company: offer.company, role: offer.role };
        if (!DRY_RUN) saveState(state);
      }
      if (!DRY_RUN) await new Promise((r) => setTimeout(r, 1200));
    }
  }

  if (!DRY_RUN) saveState(state);
  log(`✅ Telegram: ${sent} enviada(s), ${skipped} ya notificada(s).`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }
  main().catch((e) => {
    console.error('Fatal:', e.message);
    process.exit(1);
  });
}
