import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('./fixtures/recovery-child.js', import.meta.url));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Running = {
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output: () => string;
};

function start(base: string, phase: string, mode: string): Running {
  const child = spawn(process.execPath, [fixture, base, phase, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', chunk => { output += chunk.toString(); });
  child.stderr!.on('data', chunk => { output += chunk.toString(); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, exited, output: () => output };
}

async function waitForReady(run: Running, path: string) {
  let earlyExit = false;
  void run.exited.then(() => { earlyExit = true; }, () => { earlyExit = true; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try { return await readFile(path, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (earlyExit) throw new Error(`Child exited before dispatch: ${run.output()}`);
    await sleep(50);
  }
  throw new Error(`Timed out waiting for child dispatch: ${run.output()}`);
}

async function waitForExit(run: Running) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run.exited,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Child did not exit: ${run.output()}`)), 15_000); })
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

for (const completeBeforeRestart of [true, false]) {
  test(`detached test ${completeBeforeRestart ? 'receipt is recovered' : 'without receipt is deferred'} after parent termination`, { timeout: 45_000 }, async () => {
    const base = await mkdtemp(join(tmpdir(), 'repomedic-supervisor-'));
    const stateDir = join(base, 'state');
    const children: Running[] = [];
    try {
      const first = start(base, 'supervisor', 'initial'); children.push(first);
      const testPid = Number(await waitForReady(first, join(base, 'ready')));
      assert.notEqual(testPid, first.child.pid);
      const checkpoint = JSON.parse(await readFile(join(stateDir, 'checkpoint.json'), 'utf8'));
      assert.equal(checkpoint.phase, 'tests_started');
      const receiptPath = join(stateDir, 'tasks', `${checkpoint.task.id}.receipt.json`);
      const before = await readFile(join(base, 'dispatches.jsonl'), 'utf8');
      assert.deepEqual(before.trim().split('\n').map(line => JSON.parse(line).name), ['scan', 'review', 'worker', 'tests']);
      first.child.kill(); await waitForExit(first);
      if (completeBeforeRestart) {
        await writeFile(join(base, 'release'), 'release');
        await waitForReady({ ...first, exited: new Promise(() => {}) }, receiptPath);
      }
      const resumed = start(base, 'supervisor', 'resume'); children.push(resumed);
      const exit = await waitForExit(resumed);
      assert.equal(exit.code, 0, resumed.output());
      const result = JSON.parse(await readFile(join(stateDir, 'report.json'), 'utf8'));
      assert.match(result.outcome, completeBeforeRestart ? /passed tests/ : /deferred/i);
      assert.equal(await readFile(join(base, 'dispatches.jsonl'), 'utf8'), before);
      if (!completeBeforeRestart) {
        assert.match(result.deferred.observation, /Supervisor PID/);
        await writeFile(join(base, 'release'), 'release');
        await waitForReady({ ...first, exited: new Promise(() => {}) }, receiptPath);
      }
    } finally {
      await writeFile(join(base, 'release'), 'release').catch(() => {});
      for (const run of children) { if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill(); await run.exited.catch(() => {}); }
      await rm(base, { recursive: true, force: true });
    }
  });
}

for (const interrupted of ['worker', 'tests'] as const) {
  test(`process restart defers uncertain ${interrupted} dispatch`, { timeout: 40_000 }, async () => {
    const base = await mkdtemp(join(tmpdir(), 'repomedic-recovery-'));
    const stateDir = join(base, 'state');
    const children: Running[] = [];
    try {
      const first = start(base, interrupted, 'initial');
      children.push(first);
      assert.equal(await waitForReady(first, join(base, 'ready')), String(first.child.pid));
      const checkpoint = JSON.parse(await readFile(join(stateDir, 'checkpoint.json'), 'utf8'));
      assert.equal(checkpoint.phase, `${interrupted}_started`);
      const before = await readFile(join(base, 'dispatches.jsonl'), 'utf8');
      assert.deepEqual(before.trim().split('\n').map(line => JSON.parse(line).name),
        interrupted === 'worker' ? ['scan', 'review', 'worker'] : ['scan', 'review', 'worker', 'tests']);

      assert.equal(first.child.kill(), true, 'terminate the running child');
      await waitForExit(first);
      // The restarted process must recover without removing any lock file.
      const second = start(base, interrupted, 'resume');
      children.push(second);
      const result = await waitForExit(second);
      assert.equal(result.code, 0, `resume failed: ${second.output()}`);
      assert.equal(result.signal, null);
      assert.equal(await readFile(join(base, 'dispatches.jsonl'), 'utf8'), before, 'resume must not repeat scan, review, worker, or tests');
      const state = JSON.parse(await readFile(join(base, 'result.json'), 'utf8'));
      const report = JSON.parse(await readFile(join(stateDir, 'report.json'), 'utf8'));
      const saved = JSON.parse(await readFile(join(stateDir, 'checkpoint.json'), 'utf8'));
      for (const item of [state, report, saved]) {
        assert.equal(item.phase, 'done');
        assert.match(item.outcome, /deferred/i);
      }
    } finally {
      for (const run of children) {
        if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill();
        await run.exited.catch(() => {});
      }
      await rm(base, { recursive: true, force: true });
    }
  });
}
