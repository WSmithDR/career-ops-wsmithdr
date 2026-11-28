#!/usr/bin/env node
/**
 * automation-report.mjs — resumen operativo para Telegram.
 * Incluye: scan por portal, shortlist Worth a look, gaps priorizados,
 * y estado de follow-ups/cola. No escribe perfil ni envía nada por sí mismo.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { getCareerOpsRoot } from '../path-resolver.mjs';

const ROOT = getCareerOpsRoot();
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const AS_JSON = args.includes('--json');

function loadTelegramEnv() {
  const f = join(ROOT, 'config', 'telegram.env');
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, 'utf-8').split('\n')) {
    const t = line.trim(); if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('='); if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !process.env[k]) process.env[k] = t.slice(eq + 1).trim();
  }
}

function readSafe(p) { try { return readFileSync(p, 'utf8'); } catch { return ''; } }

function scanSection() {
  try {
    return execFileSync(process.execPath, [join(ROOT, 'scripts/scan-report.mjs'), '--telegram'], {
      cwd: ROOT, env: { ...process.env, CAREER_OPS_ROOT: ROOT }, encoding: 'utf8', timeout: 30000,
    }).trim();
  } catch { return '📡 Scan: sin datos.'; }
}

function shortlistSection() {
  const txt = readSafe(join(ROOT, 'data', 'shortlist.md'));
  const worth = [];
  let inWorth = false;
  for (const line of txt.split(/\r?\n/)) {
    if (/^##\s+Worth a look/i.test(line)) { inWorth = true; continue; }
    if (inWorth && /^##\s+/.test(line)) break;
    if (inWorth && /^- /.test(line)) worth.push(line.replace(/^- /, '').slice(0, 120));
  }
  const total = (txt.match(/^- /gm) || []).length;
  return [`🎯 *Shortlist*`, `Worth a look: ${worth.length} · Total: ${total}`, ...worth.slice(0, 5).map((w, i) => `${i + 1}. ${w}`)].join('\n');
}

function gapsSection() {
  const txt = readSafe(join(ROOT, 'data', 'skill-gaps.md'));
  if (!txt) return '🧠 Gaps: sin prefilter aún (lo ejecuta auto-run paso 6).';
  const rows = [...txt.matchAll(/^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/gm)]
    .map(m => ({ p: m[1], gap: m[2].trim(), count: m[3], anki: m[4].trim(), action: m[5].trim() }))
    .slice(0, 8);
  if (!rows.length) return '🧠 Gaps: sin gaps detectados.';
  return ['🧠 *Gaps priorizados (aprender primero)*', ...rows.map(r => `• ${r.gap} (${r.count}) — ${r.anki}`)].join('\n');
}

function prefilterSection() {
  const txt = readSafe(join(ROOT, 'data', 'shortlist-prefilter.md'));
  const offers = txt.match(/Offers analyzed: (\d+)/);
  const anki = txt.match(/^Anki:\s*(.+)$/m);
  if (!offers) return '🔎 Prefilter: sin corrida reciente.';
  return `🔎 Prefilter: ${offers[1]} ofertas analizadas · Anki ${anki ? anki[1].trim() : 'n/d'}. BAJO → solo gaps; BUENO/MIXTO → evaluar A-G si JD legible.`;
}

function queueSection() {
  const p = join(ROOT, 'data', 'auto-run-state.json');
  if (!existsSync(p)) return '♻️ Cola: sin estado.';
  try {
    const s = JSON.parse(readFileSync(p, 'utf8'));
    const q = s.queue || {};
    return `♻️ Cola: pending ${q.pending || 0} · failed ${q.failed || 0} · dead ${q.deadLetter || 0}`;
  } catch { return '♻️ Cola: estado ilegible.'; }
}

function buildMessage() {
  return [scanSection(), '', shortlistSection(), '', gapsSection(), '', prefilterSection(), queueSection(),
    '', 'Comandos: /scan /list /portals /apply N /cv N /skip N'].join('\n').slice(0, 3900);
}

async function sendTelegram(text) {
  loadTelegramEnv();
  const TOKEN = process.env.TELEGRAM_BOT_TOKEN, CHAT_ID = process.env.TELEGRAM_CHAT_ID;
  if (!TOKEN || !CHAT_ID) { console.log('Saltado: faltan credenciales Telegram'); return; }
  if (DRY_RUN) { console.log('[dry-run]\n' + text); return; }
  const payload = JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: 'Markdown', disable_web_page_preview: true });
  const script = `import{request}from'node:https';const data=${JSON.stringify(payload)};const req=request({hostname:'api.telegram.org',port:443,path:'/bot${TOKEN}/sendMessage',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>process.exit(res.statusCode>=200&&res.statusCode<300?0:1));});req.on('error',()=>process.exit(1));req.write(data);req.end();`;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit', timeout: 30000 });
}

const msg = buildMessage();
if (AS_JSON) console.log(JSON.stringify({ ok: true, message: msg }));
else if (args.includes('--send')) await sendTelegram(msg);
else console.log(msg);
