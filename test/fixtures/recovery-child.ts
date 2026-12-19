import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { runWorkflow } from '../../src/workflow.js';
import { runDurableTask } from '../../src/task.js';

const [base, interrupted, mode] = process.argv.slice(2);
if (!base || !['worker', 'tests', 'supervisor'].includes(interrupted) || !['initial', 'resume'].includes(mode)) {
  throw new Error('Expected base directory, interruption phase, and initial/resume mode');
}
const root = join(base, 'repo');
const stateDir = join(base, 'state');
const evidence = join(base, 'dispatches.jsonl');
const ready = join(base, 'ready');

if (mode === 'initial') {
  await mkdir(root);
  await mkdir(stateDir);
  const gitPath = process.env.REPOMEDIC_TEST_GIT ?? (process.platform === 'win32'
    ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'cmd', 'git.exe')
    : '/usr/bin/git');
  if (!isAbsolute(gitPath)) throw new Error('REPOMEDIC_TEST_GIT must be an absolute path');
  const git = (...args: string[]) => execFileSync(gitPath, ['-C', root, ...args], { stdio: 'pipe' });
  git('init');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await writeFile(join(root, 'x.ts'), 'before');
  git('add', 'x.ts');
  git('commit', '-m', 'initial');
}

async function dispatch(name: string) {
  await appendFile(evidence, JSON.stringify({ name, pid: process.pid }) + '\n');
  if (mode === 'initial' && name === interrupted) {
    await writeFile(ready, String(process.pid));
    // Keep the process alive until the parent terminates it while dispatch is in flight.
    await new Promise<void>(() => { setInterval(() => {}, 1000); });
  }
}

const testScript = `const fs = require('node:fs'); fs.appendFileSync(process.argv[1], JSON.stringify({name:'tests',pid:process.pid})+'\\n'); fs.writeFileSync(process.argv[2], String(process.pid)); const timer = setInterval(() => { if (fs.existsSync(process.argv[3])) { clearInterval(timer); console.log('passed'); } }, 50);`;
const testArgv = interrupted === 'supervisor' ? [process.execPath, '-e', testScript, evidence, ready, join(base, 'release')] : ['node', '--test'];

const state = await runWorkflow({
  root, stateDir, sonarUrl: 'https://sonar.example.invalid', sonarProject: 'project',
  sonarToken: 'secret', provider: 'openai', model: 'example', apply: true,
  testArgv
}, {
  scan: async () => { await dispatch('scan'); return [{ key: '1', rule: 'r', message: 'm', path: 'x.ts' }]; },
  review: async () => { await dispatch('review'); return 'review'; },
  worker: async () => { await dispatch('worker'); await writeFile(join(root, 'x.ts'), 'after'); return { ok: true, output: '' }; },
  tests: async () => { await dispatch('tests'); return { ok: true, output: 'passed' }; },
  ...(interrupted === 'supervisor' ? { task: async (dir: string, task: Parameters<typeof runDurableTask>[1]) => {
    if (task.kind === 'tests') return runDurableTask(dir, task);
    await dispatch('worker');
    await writeFile(join(root, 'x.ts'), 'after');
    return { id: task.id, kind: task.kind, ok: true, output: '', finishedAt: new Date().toISOString() };
  } } : {})
});
await writeFile(join(base, 'result.json'), JSON.stringify(state));
