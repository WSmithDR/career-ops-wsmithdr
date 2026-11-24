/**
 * lib/telegram-log.mjs — logger de la conversación de Telegram (JSONL).
 *
 * Registra los mensajes que el bot envía y recibe para poder revisar después
 * fricción, errores y comandos repetidos sin depender de la memoria de una
 * sesión. Es un log local (data/automation/telegram-conversations.jsonl): no
 * sale de la máquina, no envía nada y no cambia ninguna decisión.
 *
 * Reglas:
 *   - `TELEGRAM_LOG=off` desactiva el logging (útil en scripts/tests).
 *   - El texto se trunca a 4000 chars; el token nunca se registra.
 *   - Un fallo de escritura del log NUNCA rompe el bot (best effort).
 *   - Chats no autorizados: solo se guarda el chatId, jamás el texto.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const MAX_TEXT = 4000;

function envRoot() {
  return process.env.CAREER_OPS_ROOT || process.cwd();
}

export function telegramLogPath(root = envRoot()) {
  return join(root, 'data', 'automation', 'telegram-conversations.jsonl');
}

function loggingDisabled() {
  return String(process.env.TELEGRAM_LOG || '').trim().toLowerCase() === 'off';
}

export function truncateText(value, max = MAX_TEXT) {
  if (value === undefined || value === null) return undefined;
  const text = String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Añade un evento al log. `event.ts` es opcional (por defecto ahora).
 * Devuelve la ruta escrita o null si el logging está desactivado o falló.
 */
export function logTelegramEvent(event = {}, root = envRoot()) {
  if (loggingDisabled()) return null;
  try {
    const file = telegramLogPath(root);
    mkdirSync(dirname(file), { recursive: true });
    const { ts, ...rest } = event;
    const record = {
      ts: ts || new Date().toISOString(),
      ...rest,
    };
    if (record.text !== undefined) record.text = truncateText(record.text);
    if (record.error !== undefined) record.error = truncateText(record.error, 1000);
    appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf-8');
    return file;
  } catch {
    return null;
  }
}

/**
 * Lee el JSONL y devuelve los eventos cuyo `ts` es posterior a `since`
 * (string ISO o epoch ms). Las líneas corruptas se ignoran.
 */
export function readTelegramEvents(file, { since } = {}) {
  if (!existsSync(file)) return [];
  const sinceMs = since === undefined || since === null ? null : new Date(since).getTime();
  const events = [];
  for (const line of readFileSync(file, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try { event = JSON.parse(trimmed); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    if (sinceMs !== null && !(new Date(event.ts).getTime() > sinceMs)) continue;
    events.push(event);
  }
  return events;
}

function responseOk(res) {
  if (res && typeof res === 'object' && res.ok === false) return false;
  if (res && typeof res === 'object' && res.error) return false;
  return true;
}

function responseError(res) {
  if (!res || typeof res !== 'object') return undefined;
  return res.description || res.error || undefined;
}

/**
 * Envuelve una API de Telegram para registrar las llamadas salientes.
 * No intercepta getUpdates (spam de polling). No altera las respuestas.
 */
export function withLoggedApi(api, root = envRoot(), { source = 'bot' } = {}) {
  const call = async (kind, meta, fn, extract = () => ({})) => {
    try {
      const res = await fn();
      const ok = responseOk(res);
      logTelegramEvent({
        dir: 'out',
        kind,
        source,
        ...meta,
        ...extract(res),
        ok,
        ...(ok ? {} : { error: responseError(res) || 'unknown' }),
      }, root);
      return res;
    } catch (e) {
      logTelegramEvent({
        dir: 'out',
        kind,
        source,
        ...meta,
        ok: false,
        error: e?.message || String(e),
      }, root);
      throw e;
    }
  };

  const wrapped = { ...api };

  if (typeof api.sendMessage === 'function') {
    wrapped.sendMessage = (chatId, text, opts = {}) => call(
      'sendMessage',
      { chatId, text },
      () => api.sendMessage(chatId, text, opts),
      (res) => ({ messageId: res?.result?.message_id ?? null }),
    );
  }
  if (typeof api.editMessageText === 'function') {
    wrapped.editMessageText = (chatId, messageId, text, opts = {}) => call(
      'editMessageText',
      { chatId, messageId, text },
      () => api.editMessageText(chatId, messageId, text, opts),
    );
  }
  if (typeof api.editMessageReplyMarkup === 'function') {
    wrapped.editMessageReplyMarkup = (chatId, messageId, replyMarkup = {}) => call(
      'editMessageReplyMarkup',
      { chatId, messageId },
      () => api.editMessageReplyMarkup(chatId, messageId, replyMarkup),
    );
  }
  if (typeof api.answerCallbackQuery === 'function') {
    wrapped.answerCallbackQuery = (id, opts = {}) => call(
      'answerCallbackQuery',
      { chatId: null, callbackQueryId: id, text: opts.text || '' },
      () => api.answerCallbackQuery(id, opts),
    );
  }

  return wrapped;
}

/**
 * Registra una actualización entrante. Para chats no autorizados solo se
 * guarda el chatId: ni texto ni datos de callback.
 */
export function logIncomingUpdate(update = {}, ctx = {}) {
  const cq = update?.callback_query;
  const msg = cq ? cq.message : (update?.message || update?.edited_message);
  const chatId = msg?.chat?.id ?? cq?.from?.id ?? null;
  const authorized = ctx?.chatId !== undefined && ctx?.chatId !== null && String(chatId) === String(ctx.chatId);

  let kind = 'other';
  let text;
  let data;
  if (cq) {
    kind = 'callback';
    if (authorized) data = cq.data;
  } else if (msg?.photo) {
    kind = 'photo';
  } else if (msg?.document) {
    kind = 'document';
  } else if (typeof msg?.text === 'string') {
    kind = 'message';
  }

  if (authorized && msg) text = msg.text ?? msg.caption ?? undefined;

  return logTelegramEvent({
    dir: 'in',
    kind,
    chatId,
    updateId: update?.update_id ?? null,
    messageId: msg?.message_id ?? null,
    authorized,
    ...(text !== undefined ? { text } : {}),
    ...(data !== undefined ? { data } : {}),
  }, ctx?.root ?? envRoot());
}
