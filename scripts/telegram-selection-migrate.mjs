#!/usr/bin/env node
/**
 * Migrate/clean legacy telegram-selection.json to avoid MESSAGE_TOO_LONG edits.
 * - Backs up to data/automation/telegram-selection.json.bak.<timestamp>
 * - Caps selected list (default 8) and clears decided map if oversized.
 * - Sets messageId null so next render sends a fresh compact message (idempotent).
 * - Safe: never throws in a way that prevents the bot from starting.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { getCareerOpsRoot } from '../path-resolver.mjs';

const ROOT = getCareerOpsRoot();
const MAX_SELECTED = Number(process.env.TELEGRAM_SELECTION_MAX_SELECTED || 8);

function selectionPath() {
  return join(ROOT, 'data', 'automation', 'telegram-selection.json');
}

function backup(file, raw) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = `${file}.bak.${ts}`;
  try {
    mkdirSync(join(ROOT, 'data', 'automation'), { recursive: true });
    writeFileSync(bak, raw, 'utf-8');
    return bak;
  } catch {
    return null;
  }
}

export function migrate() {
  const file = selectionPath();
  if (!existsSync(file)) {
    return { changed: false };
  }
  let raw;
  try {
    raw = readFileSync(file, 'utf-8');
  } catch (e) {
    console.error('telegram-selection: cannot read:', e.message);
    return { changed: false, error: e.message };
  }
  let d;
  try {
    d = JSON.parse(raw);
  } catch (e) {
    const bak = backup(file, raw);
    console.error('telegram-selection: invalid JSON, backed up to', bak || '(failed)');
    const empty = { version: 1, chatId: '', messageId: null, selected: [], decided: {}, pendingPortal: null, updatedAt: new Date().toISOString() };
    try {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(empty, null, 2) + '\n', 'utf-8');
      renameSync(tmp, file);
    } catch {}
    return { changed: true, reset: true };
  }
  if (!d || typeof d !== 'object') return { changed: false };
  const before = JSON.stringify(d);
  if (Array.isArray(d.selected) && d.selected.length > MAX_SELECTED) {
    d.selected = d.selected.slice(0, MAX_SELECTED);
  }
  if (d.decided && typeof d.decided === 'object' && !Array.isArray(d.decided)) {
    const keys = Object.keys(d.decided);
    if (keys.length > MAX_SELECTED) {
      const keep = new Set(d.selected || []);
      const next = {};
      for (const k of keys) {
        if (keep.has(k)) next[k] = d.decided[k];
      }
      d.decided = next;
    }
  } else {
    d.decided = {};
  }
  d.messageId = null;
  d.updatedAt = new Date().toISOString();
  const after = JSON.stringify(d);
  if (before === after) return { changed: false };
  backup(file, raw);
  try {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', 'utf-8');
    renameSync(tmp, file);
    return { changed: true };
  } catch (e) {
    console.error('telegram-selection: write failed:', e.message);
    return { changed: false, error: e.message };
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = migrate();
  if (r.changed) console.log('telegram-selection: migrated.');
  else console.log('telegram-selection: no changes.');
}
