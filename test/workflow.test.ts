import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorkflow } from '../src/workflow.js';

async function fixture(fn: (root: string, dir: string) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), 'repomedic-flow-'));
  const root = join(base, 'repo'), dir = join(base, 'state');
  await mkdir(root); await mkdir(dir);
  const git = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { stdio: 'pipe' });
  try { git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test'); await writeFile(join(root, 'x.ts'), 'before'); git('add', 'x.ts'); git('commit', '-m', 'initial'); await fn(root, dir); }
  finally { await rm(base, { recursive: true, force: true }); }
}
function config(root: string, stateDir: string, apply = true) { return { root, stateDir, sonarUrl: 'https://sonar.example.invalid', sonarProject: 'project', sonarToken: 'secret', provider: 'openai', model: 'example', apply, testArgv: ['node', '--test'] }; }
function dependencies(root: string) { return {
  scan: async () => [{ key: '1', rule: 'r', message: 'm', path: 'x.ts' }],
  review: async () => 'review',
  worker: async () => { await writeFile(join(root, 'x.ts'), 'after'); return { ok: true, output: '' }; },
  tests: async () => ({ ok: true, output: 'passed' })
}; }

test('completed run reports evidence and is not replayed on restart', async () => fixture(async (root, dir) => {
  const deps = dependencies(root); let calls = 0;
  const worker = deps.worker; deps.worker = async () => { calls++; return worker(); };
  const result = await runWorkflow(config(root, dir), deps);
  assert.match(result.outcome!, /passed tests/); assert.equal(calls, 1);
  const again = await runWorkflow(config(root, dir), deps); assert.equal(again.outcome, result.outcome); assert.equal(calls, 1);
  const report = await readFile(join(dir, 'report.json'), 'utf8'); assert.doesNotMatch(report, /secret/);
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.every(e => !Number.isNaN(Date.parse(e.timestamp))));
}));

test('interrupted worker is never replayed', async () => fixture(async (root, dir) => {
  const deps = dependencies(root); let calls = 0;
  deps.worker = async () => { calls++; throw new Error('simulated interruption'); };
  await assert.rejects(runWorkflow(config(root, dir), deps), /simulated interruption/);
  const recovered = await runWorkflow(config(root, dir), deps);
  assert.match(recovered.outcome!, /deferred/i);
  assert.equal(recovered.deferred?.phase, 'worker_started');
  assert.equal(calls, 1);
}));

test('completed worker receipt resumes without another worker dispatch', async () => fixture(async (root, dir) => {
  const deps = dependencies(root); let workerCalls = 0; let testCalls = 0;
  deps.worker = async () => { workerCalls++; await writeFile(join(root, 'x.ts'), 'after'); throw new Error('parent interruption'); };
  deps.tests = async () => { testCalls++; return { ok: true, output: 'passed' }; };
  await assert.rejects(runWorkflow(config(root, dir), deps), /parent interruption/);
  const checkpoint = JSON.parse(await readFile(join(dir, 'checkpoint.json'), 'utf8'));
  await mkdir(join(dir, 'tasks'));
  await writeFile(join(dir, 'tasks', `${checkpoint.task.id}.receipt.json`), JSON.stringify({ id: checkpoint.task.id, kind: 'worker', ok: true, output: '', finishedAt: new Date().toISOString() }));
  const recovered = await runWorkflow(config(root, dir), deps);
  assert.match(recovered.outcome!, /passed tests/);
  assert.equal(workerCalls, 1); assert.equal(testCalls, 1);
}));

test('out-of-scope change prevents test dispatch', async () => fixture(async (root, dir) => {
  const deps = dependencies(root); let calls = 0;
  deps.worker = async () => { await writeFile(join(root, 'x.ts'), 'after'); await writeFile(join(root, 'other.ts'), 'new'); return { ok: true, output: '' }; };
  deps.tests = async () => { calls++; return { ok: true, output: '' }; };
  const state = await runWorkflow(config(root, dir), deps);
  assert.match(state.outcome!, /scope verification failed/); assert.equal(calls, 0);
}));

test('advisory mode never invokes worker or tests and mismatched config refuses resume', async () => fixture(async (root, dir) => {
  const deps = dependencies(root); deps.worker = async () => { throw new Error('unexpected'); };
  const state = await runWorkflow(config(root, dir, false), deps); assert.match(state.outcome!, /Advisory/);
  await assert.rejects(runWorkflow(config(root, dir, true), deps), /incompatible/);
}));

test('a stale analysis blocks edits before any model calls', async () => fixture(async (root, dir) => {
  const deps = { ...dependencies(root), analysis: async () => ({ id: 'old', revision: '0'.repeat(40) }) };
  deps.review = async () => { throw new Error('unexpected review'); };
  await assert.rejects(runWorkflow(config(root, dir), deps), /differs from HEAD/);
  assert.equal(await readFile(join(root, 'x.ts'), 'utf8'), 'before');
}));

test('a new analysis during review blocks Tirion even on the same commit', async () => fixture(async (root, dir) => {
  const revision = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  let id = 'original';
  const deps = { ...dependencies(root), analysis: async () => ({ id, revision }) };
  deps.review = async () => { id = 'replacement'; return 'review'; };
  await assert.rejects(runWorkflow(config(root, dir), deps), /analysis changed/);
  assert.equal(await readFile(join(root, 'x.ts'), 'utf8'), 'before');
}));

test('a passing test receipt does not certify a different file at the same path', async () => fixture(async (root, dir) => {
  const deps = dependencies(root);
  deps.tests = async () => {
    await writeFile(join(root, 'x.ts'), 'different');
    return { ok: true, output: 'passed' };
  };
  const result = await runWorkflow(config(root, dir), deps);
  assert.equal(result.scope?.ok, false);
  assert.match(result.outcome!, /Verification failed/);
}));
