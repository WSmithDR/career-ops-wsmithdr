import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'co-telegram-log-'));
process.env.CAREER_OPS_ROOT = root;
process.env.TELEGRAM_LOG = 'on';

const {
  logTelegramEvent,
  logIncomingUpdate,
  readTelegramEvents,
  telegramLogPath,
  truncateText,
  withLoggedApi,
} = await import('../lib/telegram-log.mjs');
const { analyzeEvents, hasSignals, runReview, formatReport, buildInboxItem } = await import('../scripts/telegram-log-review.mjs');

function clearLog() {
  mkdirSync(join(root, 'data', 'automation'), { recursive: true });
  writeFileSync(telegramLogPath(root), '', 'utf-8');
}

function readAll() {
  return readTelegramEvents(telegramLogPath(root));
}

test('logTelegramEvent escribe JSONL con ts y trunca el texto a 4000 chars', () => {
  clearLog();
  logTelegramEvent({ dir: 'out', kind: 'sendMessage', text: 'hola' }, root);
  logTelegramEvent({ dir: 'out', kind: 'sendMessage', text: 'x'.repeat(4500) }, root);

  const events = readAll();
  assert.equal(events.length, 2);
  assert.ok(events[0].ts);
  assert.equal(events[0].text, 'hola');
  assert.equal(events[1].text.length, 4001);
  assert.ok(events[1].text.endsWith('…'));
});

test('TELEGRAM_LOG=off desactiva el logging', () => {
  const offRoot = mkdtempSync(join(tmpdir(), 'co-telegram-log-off-'));
  process.env.TELEGRAM_LOG = 'off';
  const written = logTelegramEvent({ dir: 'out', kind: 'sendMessage', text: 'nada' }, offRoot);
  process.env.TELEGRAM_LOG = 'on';
  assert.equal(written, null);
  assert.equal(existsSync(telegramLogPath(offRoot)), false);
});

test('withLoggedApi registra salientes ok y errores, sin alterar la respuesta', async () => {
  clearLog();
  const api = {
    sendMessage: async () => ({ ok: true, result: { message_id: 42 } }),
    editMessageText: async () => ({ ok: false, description: 'Bad Request: message not modified' }),
    answerCallbackQuery: async () => ({ ok: true }),
  };
  const logged = withLoggedApi(api, root);

  const res = await logged.sendMessage(777, 'hola', { reply_markup: { inline_keyboard: [] } });
  assert.equal(res.result.message_id, 42);
  await logged.editMessageText(777, 5, 'editado');
  await logged.answerCallbackQuery('cb1', { text: '❌ error al preparar' });

  const events = readAll();
  assert.equal(events[0].dir, 'out');
  assert.equal(events[0].kind, 'sendMessage');
  assert.equal(events[0].chatId, 777);
  assert.equal(events[0].messageId, 42);
  assert.equal(events[0].ok, true);
  assert.equal(events[0].source, 'bot');
  assert.equal(events[1].kind, 'editMessageText');
  assert.equal(events[1].ok, false);
  assert.match(events[1].error, /Bad Request/);
  assert.equal(events[2].kind, 'answerCallbackQuery');
  assert.equal(events[2].text, '❌ error al preparar');

  const throwing = withLoggedApi({ sendMessage: async () => { throw new Error('boom'); } }, root);
  await assert.rejects(throwing.sendMessage(777, 'falla'), /boom/);
  const last = readAll().at(-1);
  assert.equal(last.ok, false);
  assert.equal(last.error, 'boom');
});

test('logIncomingUpdate guarda texto solo si el chat está autorizado', () => {
  clearLog();
  logIncomingUpdate({ update_id: 1, message: { message_id: 9, chat: { id: 777 }, text: '/status' } }, { chatId: '777' });
  logIncomingUpdate({ update_id: 2, message: { message_id: 10, chat: { id: 999 }, text: 'secreto' } }, { chatId: '777' });
  logIncomingUpdate({
    update_id: 3,
    callback_query: { data: 'o:abc', message: { chat: { id: 777 } }, from: { id: 777 } },
  }, { chatId: 777 });
  logIncomingUpdate({
    update_id: 4,
    callback_query: { data: 'ak:12', message: { chat: { id: 999 } }, from: { id: 999 } },
  }, { chatId: 777 });
  logIncomingUpdate({ update_id: 5, message: { message_id: 11, chat: { id: 777 }, photo: [{ file_id: 'p' }], caption: 'foto' } }, { chatId: 777 });

  const events = readAll();
  assert.equal(events[0].kind, 'message');
  assert.equal(events[0].text, '/status');
  assert.equal(events[0].authorized, true);
  assert.equal(events[1].chatId, 999);
  assert.equal(events[1].authorized, false);
  assert.equal('text' in events[1], false);
  assert.equal(events[2].kind, 'callback');
  assert.equal(events[2].data, 'o:abc');
  assert.equal(events[3].authorized, false);
  assert.equal('data' in events[3], false);
  assert.equal(events[4].kind, 'photo');
  assert.equal(events[4].text, 'foto');
});

function syntheticEvents(t0) {
  return [
    { ts: new Date(t0 - 10_000).toISOString(), dir: 'in', kind: 'message', authorized: true, text: 'hola' },
    { ts: new Date(t0 - 9_000).toISOString(), dir: 'out', kind: 'sendMessage', source: 'bot', ok: true, text: 'hola, ¿qué necesitas?' },
    { ts: new Date(t0).toISOString(), dir: 'out', kind: 'sendMessage', source: 'bot', ok: true, text: '❌ Error ejecutando /apply: boom' },
    { ts: new Date(t0 + 1_000).toISOString(), dir: 'in', kind: 'message', authorized: true, text: '/status' },
    { ts: new Date(t0 + 2_000).toISOString(), dir: 'in', kind: 'message', authorized: true, text: 'no funciona nada' },
    { ts: new Date(t0 + 3_000).toISOString(), dir: 'in', kind: 'message', authorized: true, text: '/apply 1' },
    { ts: new Date(t0 + 4_000).toISOString(), dir: 'in', kind: 'message', authorized: true, text: '/apply 2' },
    { ts: new Date(t0 + 5_000).toISOString(), dir: 'in', kind: 'message', authorized: true, text: '/apply 3' },
    { ts: new Date(t0 + 6_000).toISOString(), dir: 'in', kind: 'callback', authorized: true, data: 'o:abc' },
  ];
}

test('analyzeEvents detecta errores, sin respuesta, fricción y comandos repetidos', () => {
  const t0 = new Date('2026-11-24T11:00:00Z').getTime();
  const report = analyzeEvents(syntheticEvents(t0));

  assert.equal(report.window.events, 9);
  assert.equal(report.outgoingErrors.count, 1);
  assert.match(report.outgoingErrors.samples[0].text, /❌/);
  assert.equal(report.friction.count, 1);
  assert.match(report.friction.samples[0].text, /no funciona/);
  assert.equal(report.repeatedCommands.count, 1);
  assert.deepEqual(report.repeatedCommands.commands, [{ command: 'apply', count: 3 }]);
  assert.equal(report.callbacks.total, 1);
  assert.deepEqual(report.callbacks.byType, [{ type: 'o', count: 1 }]);
  assert.equal(report.latencyMs.median, 1000);
  assert.ok(report.unanswered.count >= 6);
  assert.equal(hasSignals(report), true);
  assert.match(formatReport(report), /Comandos repetidos/);
});

test('runReview --auto escribe un ítem y estado solo cuando hay señales nuevas', () => {
  const autoRoot = mkdtempSync(join(tmpdir(), 'co-telegram-review-'));
  const logFile = telegramLogPath(autoRoot);
  mkdirSync(join(autoRoot, 'data', 'automation'), { recursive: true });
  const t0 = new Date('2026-11-24T11:00:00Z').getTime();
  writeFileSync(logFile, `${syntheticEvents(t0).map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf-8');

  const now = new Date('2026-11-24T12:00:00Z');
  const inboxPath = join(autoRoot, 'data', 'agent-inbox.md');
  const first = runReview({ root: autoRoot, auto: true, now, inboxPath });
  assert.equal(first.status, 'signals');
  assert.ok(first.inboxItem.includes('TELEGRAM-REVIEW'));
  const inbox = readFileSync(inboxPath, 'utf-8');
  assert.equal(inbox.split('TELEGRAM-REVIEW').length - 1, 1);

  const state = JSON.parse(readFileSync(join(autoRoot, 'data', 'automation', 'telegram-review-state.json'), 'utf-8'));
  assert.equal(state.lastTs, new Date(t0 + 6_000).toISOString());

  const inboxBefore = readFileSync(inboxPath, 'utf-8');
  const second = runReview({ root: autoRoot, auto: true, now: new Date('2026-11-24T13:00:00Z'), inboxPath });
  assert.equal(second.status, 'clean');
  assert.equal(second.inboxItem, null);
  assert.equal(readFileSync(inboxPath, 'utf-8'), inboxBefore);
});

test('buildInboxItem resume las señales en una sola línea', () => {
  const t0 = new Date('2026-11-24T11:00:00Z').getTime();
  const report = analyzeEvents(syntheticEvents(t0));
  const item = buildInboxItem(report, { logFile: '/tmp/x/telegram-conversations.jsonl' });
  assert.equal(item.split('\n').length, 1);
  assert.match(item, /errores salientes 1/);
  assert.match(item, /comandos repetidos \/apply×3/);
  assert.ok(truncateText('abc', 2) === 'ab…');
});
