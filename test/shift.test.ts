import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runShift } from '../src/shift.js';

async function fixture(fn: (root: string, dir: string) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), 'shift-'));
  try { const root = join(base, 'repo'), dir = join(base, 'state'); await mkdir(root); await mkdir(dir); await fn(root, dir); }
  finally { await rm(base, { recursive: true, force: true }); }
}
const config = (root: string, stateDir: string) => ({ root, stateDir, sonarUrl: 'https://sonar.example/', sonarProject: 'proj', sonarToken: 'topsecret', provider: 'test', model: 'test' });
const finding = (key: string) => ({ key, rule: 'r', path: 'x.ts', message: '<script>topsecret</script>' });

test('six hour cadence records real scans, changes, gate and only triages new findings', async () => fixture(async (root, dir) => {
  let time = Date.parse('2026-01-01T00:00:00Z'), scans = 0, reviews = 0;
  const deps = { now: () => time, sleep: async (ms: number) => { time += ms; }, head: async () => 'a'.repeat(40),
    scan: async () => { scans++; return scans === 1 ? [finding('one')] : scans === 2 ? [finding('one'), finding('two')] : [finding('two')]; },
    gate: async () => 'OK', review: async () => { reviews++; return 'private topsecret'; } };
  const state = await runShift(config(root, dir), deps);
  assert.equal(scans, 25); assert.equal(reviews, 2);
  assert.equal(Date.parse(state.finished!) - Date.parse(state.started), 6 * 60 * 60_000);
  assert.deepEqual(state.passes[1].added, ['two']); assert.deepEqual(state.passes[2].resolved, ['one']);
  assert.equal(state.passes[3].unchanged?.length, 1); assert.equal(state.passes[0].gate, 'OK');
  const handover = await readFile(join(dir, 'handover.md'), 'utf8');
  assert.match(handover, /Sonar issue/); assert.doesNotMatch(handover, /topsecret|<script>/);
  assert.match(handover, /Current triage: 1 issues; pending 0, running 0, done 1, failed 0, interrupted 0/);
  assert.match(handover, /Scans: 0 failed; 0 interrupted or in progress\. Latest scan gate: OK/);
  assert.ok(handover.indexOf('[Sonar issue]') < handover.indexOf('<details>'));
  assert.match(handover, /<summary>Scan history<\/summary>/);
  await runShift(config(root, dir), deps); assert.equal(scans, 25);
}));

test('restart preserves checkpoint, records gaps and does not replay missed passes or leak errors', async () => fixture(async (root, dir) => {
  let time = Date.parse('2026-01-01T00:00:00Z'), scans = 0, failSleep = true;
  const deps = { now: () => time, sleep: async (ms: number) => { if (failSleep) throw new Error('stop'); time += ms; }, head: async () => 'b'.repeat(40),
    scan: async () => { scans++; if (scans === 2) throw new Error('topsecret'); return [finding('one')]; },
    gate: async () => { throw new Error('topsecret'); }, review: async () => 'ok' };
  await assert.rejects(runShift(config(root, dir), deps), /stop/);
  time += 60 * 60_000; failSleep = false;
  const state = await runShift(config(root, dir), deps);
  assert.equal(state.sessions.length, 2); assert.equal(state.passes[1].start, new Date(Date.parse(state.started) + 60 * 60_000).toISOString());
  assert.match(state.passes[1].error!, /failed/); assert.equal(state.passes[2].added?.length, 0);
  const handover = await readFile(join(dir, 'handover.md'), 'utf8');
  assert.match(handover, /not evidence of uninterrupted/); assert.doesNotMatch(handover, /topsecret/);
  assert.match(handover, /Scans: 1 failed; 0 interrupted or in progress\. Latest scan gate: unavailable/);
  assert.match(handover, /gate: unavailable; findings: unknown; new: unknown, resolved: unknown, unchanged: unknown; scan failed or interrupted/);
  assert.doesNotMatch(handover, /gate: OK/);
}));
