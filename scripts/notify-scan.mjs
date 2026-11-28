#!/usr/bin/env node
/**
 * notify-scan.mjs — envía resumen del último scan por Telegram.
 * Uso: node scripts/notify-scan.mjs [--dry-run]
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';

const DATA_ROOT = process.env.CAREER_OPS_ROOT || process.cwd();
const DRY_RUN = process.argv.includes('--dry-run');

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
if (!TOKEN || !CHAT_ID) { console.log('Saltado: faltan TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID'); process.exit(0); }

const text = execFileSync(process.execPath, [join(DATA_ROOT, 'scripts/scan-report.mjs'), '--telegram'], {
  cwd: DATA_ROOT, env: { ...process.env, CAREER_OPS_ROOT: DATA_ROOT }, encoding: 'utf8', timeout: 30000,
}).trim();
if (!text) { console.log('Sin reporte de scan.'); process.exit(0); }
if (DRY_RUN) { console.log('[dry-run]\n' + text); process.exit(0); }

const payload = JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: 'Markdown', disable_web_page_preview: true });
const script = `import{request}from'node:https';const data=${JSON.stringify(payload)};const req=request({hostname:'api.telegram.org',port:443,path:'/bot${TOKEN}/sendMessage',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>{process.stdout.write(b);process.exit(res.statusCode>=200&&res.statusCode<300?0:1)});});req.on('error',e=>{console.error(e.message);process.exit(1)});req.write(data);req.end();`;
try {
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe', timeout: 30000, encoding: 'utf8' });
  console.log('✅ Scan report enviado por Telegram.');
} catch (e) {
  console.error('✗ Telegram error:', String(e?.stdout || e?.message || e).slice(0, 300));
  process.exit(1);
}
