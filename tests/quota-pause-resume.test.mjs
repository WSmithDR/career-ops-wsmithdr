import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function setupTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'career-ops-quota-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'data'), { recursive: true });
  mkdirSync(join(dir, 'reports'), { recursive: true });
  mkdirSync(join(dir, 'batch', 'tracker-additions'), { recursive: true });
  writeFileSync(join(dir, 'reserve-report-num.mjs'), 'console.log("999");\n', 'utf-8');
  return dir;
}

function writeJson(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf-8');
}

test('auto-run queue marks quota exhaustion as blocked_quota without consuming attempts', () => {
  const dir = setupTempRepo();
  const fakeEval = join(dir, 'scripts', 'evaluate-url.mjs');
  writeFileSync(fakeEval, `#!/usr/bin/env node
const out = { ok:false, paused:true, pausedQuota:true, reason:'quota_exhausted', quotaUntil:'2099-01-01T00:00:00.000Z', message:'OpenRouter daily free-tier quota exhausted' };
console.log(JSON.stringify(out));
process.exit(75);
`, 'utf-8');
  chmodSync(fakeEval, 0o755);

  writeJson(join(dir, 'data', 'auto-queue.json'), {
    version: 2,
    pending: [{
      id: 't1',
      action: 'evaluate',
      target: 'https://example.com/job/1',
      dedupeKey: 'evaluate:https://example.com/job/1',
      cmd: ['scripts/evaluate-url.mjs', '__RESERVE__', 'https://example.com/job/1'],
      attempts: 0,
      maxAttempts: 3,
      nextAttemptAt: '2000-01-01T00:00:00.000Z',
      createdAt: '2000-01-01T00:00:00.000Z',
      updatedAt: '2000-01-01T00:00:00.000Z',
      status: 'pending',
    }],
    completed: [],
    failed: [],
    deadLetter: [],
  });

  const res = execFileSync(process.execPath, [join(ROOT, 'scripts', 'auto-run.mjs'), '--queue-only', '--queue-limit', '5', '--dry-run=false'], {
    cwd: dir,
    env: { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_EVAL_LLM: '1' },
    encoding: 'utf-8',
    timeout: 60000,
  });

  assert.match(res, /pausada\(s\) por cuota|Pausando cola de evaluación por cuota agotada/);
  const q = JSON.parse(readFileSync(join(dir, 'data', 'auto-queue.json'), 'utf-8'));
  assert.equal(q.pending.length, 1);
  assert.equal(q.deadLetter.length, 0);
  assert.equal(q.pending[0].status, 'blocked_quota');
  assert.equal(q.pending[0].blockedQuota, true);
  assert.equal(q.pending[0].attempts, 0);
  assert.equal(q.pending[0].quotaUntil, '2099-01-01T00:00:00.000Z');
  assert.equal(q.pending[0].nextAttemptAt, '2099-01-01T00:00:00.000Z');
});

test('auto-run requeues blocked_quota task after nextAttemptAt passes', () => {
  const dir = setupTempRepo();
  const fakeEval = join(dir, 'scripts', 'evaluate-url.mjs');
  writeFileSync(fakeEval, `#!/usr/bin/env node
console.log(JSON.stringify({ok:true,mode:'heuristic'}));
process.exit(0);
`, 'utf-8');
  chmodSync(fakeEval, 0o755);

  writeJson(join(dir, 'data', 'auto-queue.json'), {
    version: 2,
    pending: [{
      id: 't2',
      action: 'evaluate',
      target: 'https://example.com/job/2',
      dedupeKey: 'evaluate:https://example.com/job/2',
      cmd: ['scripts/evaluate-url.mjs', '__RESERVE__', 'https://example.com/job/2'],
      attempts: 0,
      maxAttempts: 3,
      nextAttemptAt: '2000-01-01T00:00:00.000Z',
      quotaUntil: '2000-01-01T00:00:00.000Z',
      blockedQuota: true,
      status: 'blocked_quota',
      lastError: 'quota exhausted',
      createdAt: '2000-01-01T00:00:00.000Z',
      updatedAt: '2000-01-01T00:00:00.000Z',
    }],
    completed: [],
    failed: [],
    deadLetter: [],
  });

  const res = execFileSync(process.execPath, [join(ROOT, 'scripts', 'auto-run.mjs'), '--queue-only', '--queue-limit', '5'], {
    cwd: dir,
    env: { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_EVAL_LLM: '1' },
    encoding: 'utf-8',
    timeout: 60000,
  });

  assert.match(res, /1 ejecutadas, 1 OK/);
  const q = JSON.parse(readFileSync(join(dir, 'data', 'auto-queue.json'), 'utf-8'));
  assert.equal(q.pending.length, 0);
  assert.equal(q.deadLetter.length, 0);
  assert.equal(q.completed.length, 1);
  assert.equal(q.completed[0].target, 'https://example.com/job/2');
});
