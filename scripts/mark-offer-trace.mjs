#!/usr/bin/env node
/**
 * mark-offer-trace.mjs — cambia traza de una oferta (cuando el usuario aporta JD o decide estado).
 * No escribe perfil/CV. No envía nada.
 */
import { getCareerOpsRoot } from '../path-resolver.mjs';
import { setTrace, TRACE_STATES } from './offer-trace.mjs';
import { offerHash } from './telegram-bot.mjs';

const ROOT = getCareerOpsRoot();
const args = process.argv.slice(2);
function flag(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; }
const hash = flag('--hash');
const url = flag('--url');
const company = flag('--company') || '';
const role = flag('--role') || '';
const state = flag('--state');
const reason = flag('--reason') || '';

if (!state || !TRACE_STATES.has(state)) {
  console.error(`Uso: node scripts/mark-offer-trace.mjs --state <${[...TRACE_STATES].join('|')}> [--hash H | --url U] [--company C --role R] [--reason "..."]`);
  process.exit(2);
}
let h = hash;
if (!h && url) h = offerHash({ company, role, url });
if (!h) {
  console.error('Necesito --hash o --url (con --company/--role opcionales para el hash).');
  process.exit(2);
}
const t = setTrace(h, { state, url: url || '', company, role, reason }, ROOT);
console.log(JSON.stringify(t, null, 2));
