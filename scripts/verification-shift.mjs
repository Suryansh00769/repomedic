import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, rename, writeFile, realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { acquireRunLock } from '../dist/src/lock.js';
import { fileURLToPath } from 'node:url';
import { checkCandidateGate, latestAnalysis, scanSonar } from '../dist/src/sonar.js';

const exec = promisify(execFile);
const minute = 60_000;
const R = 'RepoMedic';
const A = 'AxisPark';
const A_BASELINE = 'AxisPark (analyzed baseline)';
const git = async (cwd, ...args) => (await exec('git', args, { cwd, timeout: 30_000 })).stdout.trim();
const testEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/key|token|secret|password|credential|omega|^git_config_(count|value_|parameters)/i.test(key)));
const stamp = (time = Date.now()) => new Date(time).toISOString();
const shortError = error => ({
  exitCode: typeof error.code === 'number' ? error.code : null,
  timedOut: error.killed === true,
});
const [planFile, output] = process.argv.slice(2);
if (!planFile || !output) throw new Error('Usage: node scripts/verification-shift.mjs <plan.json> <new-run-directory>');
const plan = JSON.parse(await readFile(planFile, 'utf8'));
const root = resolve(output);
const { durationMinutes, jobs, targets } = plan;
if (!Number.isFinite(durationMinutes) || durationMinutes <= 0 ||
    !Array.isArray(jobs) || !jobs.length || !Array.isArray(targets)) throw new Error('Invalid shift plan');
const repos = new Map();
for (const target of targets) {
  if (![A, A_BASELINE, R].includes(target.name) || repos.has(target.name) || !/^[a-f0-9]{40}$/.test(target.revision)) throw new Error('Invalid target');
  repos.set(target.name, { ...target, root: await realpath(resolve(target.root)) });
}
for (const [i, job] of jobs.entries()) {
  if (!repos.has(job.repo) || !['jest', 'node-test', 'evidence', 'typecheck', 'gate', 'sonar-scan'].includes(job.kind) ||
      !Number.isFinite(job.at) || job.at < 0 || job.at >= durationMinutes || (i && job.at <= jobs[i-1].at) ||
      typeof job.label !== 'string' || !job.label.trim()) throw new Error('Invalid job schedule');
  if (job.kind === 'jest' && (job.repo !== A || !/^(http-fastify|common|core)$/.test(job.package) ||
      !/^[a-z0-9|.\-]*$/i.test(job.pattern ?? ''))) throw new Error('Invalid AxisPark suite');
  if (job.repo !== R && ['typecheck', 'evidence', 'node-test', 'gate'].includes(job.kind)) throw new Error('This check needs a RepoMedic checkout');
  if (job.kind === 'sonar-scan' && ![A, A_BASELINE].includes(job.repo)) throw new Error('Sonar scan needs an AxisPark checkout');
  if (job.kind === 'node-test' && !/^(workflow|recovery.integration|omega|git|sonar|shift|lock|all)(\.test\.js)?$/.test(job.suite)) throw new Error('Invalid RepoMedic suite');
}

async function verifyCheckout(target) {
  if (await git(target.root, 'rev-parse', 'HEAD') !== target.revision ||
      await git(target.root, 'status', '--porcelain')) throw new Error('Checkout no longer clean at the pinned revision');
}

await mkdir(root, { recursive: false });
const release = await acquireRunLock(root);
const results = [];
const started = Date.now();
const deadline = started + durationMinutes * minute;
let current = null;
let phase = 'starting';
let heartbeat;
let active = 0;
let done = false;
const publicTargets = targets.map(({ name, revision }) => ({ name, revision }));
const log = async (event, fields = {}) => appendFile(join(root, 'run.jsonl'), JSON.stringify({ timestamp: stamp(), event, ...fields }) + '\n');
async function atomic(name, value) {
  const path = join(root, name);
  const temp = path + '.tmp';
  await writeFile(temp, value);
  await rename(temp, path);
}
const detail = result => {
  if (result.result === 'missed') return 'Scheduled slot elapsed before dispatch';
  if (result.gate) return 'Sonar gate ' + result.gate;
  if (result.findings) return result.findings.length + ' open maintainability findings at the pinned revision';
  if (result.detail) return result.detail;
  if (result.tests) return result.tests;
  return result.result === 'passed' ? 'Command completed successfully' : 'See local command output';
};
async function report() {
  const stats = Object.fromEntries(['passed','failed','missed','unavailable'].map(x => [x, results.filter(r => r.result === x).length]));
  const state = { started: stamp(started), scheduledEnd: stamp(deadline), updated: stamp(), pid: process.pid, phase,
    runningJob: current?.label ?? null, nextJob: jobs[results.length + (current ? 1 : 0)]?.label ?? null, finishedJobs: results.length, scheduledJobs: jobs.length,
    checks: stats, omegaReviews: results.filter(r => r.review).length, omegaReviewFailures: results.filter(r => r.reviewStatus === 'unavailable').length,
    elapsedSeconds: Math.round((Date.now() - started) / 1000), activeSeconds: Math.round(active / 1000) };
  await atomic('status.json', JSON.stringify(state, null, 2) + '\n');
  const summary = [
    '# RepoMedic morning report', '', '## Run status', '',
    '- Start ' + state.started, '- Scheduled finish ' + state.scheduledEnd, '- Last update ' + state.updated,
    '- Status ' + phase, '- Completed work ' + stats.passed + ' passed, ' + stats.failed + ' failed, ' + stats.unavailable + ' unavailable, ' + stats.missed + ' missed out of ' + jobs.length + ' scheduled checks.',
    '- Omega reviews ' + state.omegaReviews + ' completed, ' + state.omegaReviewFailures + ' unavailable.',
    '- Timing ' + state.activeSeconds + ' seconds of measured job execution and review across ' + state.elapsedSeconds + ' elapsed seconds. The scheduler waits between jobs.',
    '', '## Maintainer actions', '',
    ...(results.some(r => r.result !== 'passed') ? results.filter(r => r.result !== 'passed').map(r => '- Review ' + r.repo + ' · ' + r.label + ' (' + r.result + ').') : ['- All completed checks have passed.']),
    '', '## Pinned checkouts', '', ...publicTargets.map(r => '- ' + r.name + ' at `' + r.revision + '`'),
    '', '## Completed checks', '', '| Started (UTC) | Repository | Job | Result | Details |', '| --- | --- | --- | --- | --- |',
    ...results.map(r => '| ' + r.start + ' | ' + r.repo + ' | ' + r.label.replaceAll('|','/') + ' | ' + r.result + ' | ' + detail(r) + ' |'),
    '', '## Omega reviews', '',
    ...results.filter(r => r.review || r.reviewStatus === 'unavailable').flatMap(r => [
      '### ' + r.repo + ' · ' + r.label, '', r.review ? r.review.split('\n').map(l => '> ' + l).join('\n') : 'Model review unavailable.', ''
    ]),
    'See [run.jsonl](run.jsonl) for timestamps and [status.json](status.json) for live progress. The shift ran repository checks and advisory reviews.', '',
  ];
  await atomic('morning-report.md', summary.join('\n'));
}

async function runCheck(job, target, filename) {
  let args;
  switch (job.kind) {
    case 'jest':
      args = ['node_modules/jest/bin/jest.js', '--config', 'packages/' + job.package + '/jest.config.ts', '--runInBand', '--ci', '--coverage=false'];
      if (job.pattern) args.push('--testPathPatterns', job.pattern);
      break;
    case 'node-test':
      args = ['--test', '--test-concurrency=1', job.suite === 'all' ? 'dist/test/*.test.js' : 'dist/test/' + job.suite];
      break;
    case 'typecheck':
      args = ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json', '--noEmit'];
      break;
    case 'evidence':
      args = ['scripts/verify-evidence.mjs'];
      break;
    case 'sonar-scan': {
      const connection = { url: 'https://sonarcloud.io', project: 'axisparkjs-http-fastify', token: '' };
      const before = await latestAnalysis(connection);
      if (!before?.id || before.revision !== target.revision) return { result: 'unavailable' };
      const findings = await scanSonar({ ...connection, root: target.root, sourcePrefix: 'packages/http-fastify' });
      if ((await latestAnalysis(connection))?.id !== before.id) return { result: 'unavailable' };
      return { result: 'passed', findings: findings.map(({ path, rule, line }) => ({ path, rule, line })) };
    }
    case 'gate': {
      const outcome = await checkCandidateGate({ url: 'https://sonarcloud.io', project: 'Suryansh00769_repomedic', token: '' }, target.revision);
      return { result: outcome.decision === 'passed' ? 'passed' : outcome.decision === 'blocked' ? 'failed' : 'unavailable', gate: outcome.gate ?? 'unavailable' };
    }
  }
  try {
    const command = await exec(process.execPath, args, { cwd: target.root, timeout: 6 * minute, maxBuffer: 4_000_000,
      env: { ...testEnv, CI: 'true', NODE_ENV: 'test', NODE_OPTIONS: job.kind === 'jest' ? '--experimental-vm-modules' : '' }, windowsHide: true });
    await writeFile(join(root, filename), command.stdout + command.stderr);
    const tests = (command.stdout + command.stderr).split(/\r?\n/).filter(l => /^(Tests:|ℹ pass |ℹ skipped |# pass |# skipped )/.test(l)).join(', ');
    return { result: 'passed', ...(tests && { tests }), output: filename };
  } catch (error) {
    await writeFile(join(root, filename), (error.stdout ?? '') + (error.stderr ?? ''));
    return { result: 'failed', output: filename, ...shortError(error) };
  }
}

try {
  for (const repo of repos.values()) await verifyCheckout(repo);
  await atomic('manifest.json', JSON.stringify({ started: stamp(started), deadline: stamp(deadline), durationMinutes, targets: publicTargets, jobs,
    runnerSha256: createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex'), reviewSha256: createHash('sha256').update(await readFile(new URL('./verification-review.mjs', import.meta.url))).digest('hex') }, null, 2) + '\n');
  await log('shift_started', { pid: process.pid, durationMinutes, jobs: jobs.length, repositories: publicTargets });
  heartbeat = setInterval(() => {
    if (!done) {
      const snapshot = { timestamp: stamp(), phase, runningJob: current?.label ?? null, finishedJobs: results.length };
      void Promise.all([log('heartbeat', snapshot), atomic('heartbeat.json', JSON.stringify(snapshot, null, 2) + '\n')]).catch(console.error);
    }
  }, minute);
  for (const [i, job] of jobs.entries()) {
    const scheduled = started + job.at * minute;
    phase = 'waiting';
    current = null;
    await report();
    await sleep(Math.max(0, scheduled - Date.now()));
    const begin = Date.now();
    const target = repos.get(job.repo);
    const base = { id: i + 1, start: stamp(begin), scheduled: stamp(scheduled), label: job.label, repo: job.repo, revision: target.revision };
    if (begin >= deadline) {
      const record = { ...base, result: 'missed' };
      results.push(record);
      await log('job_finished', record);
      continue;
    }
    current = job;
    phase = 'running';
    await log('job_started', base);
    await report();
    let record;
    try {
      await verifyCheckout(target);
      record = { ...base, ...await runCheck(job, target, String(i + 1).padStart(2,'0') + '-command.log') };
      await verifyCheckout(target);
    } catch {
      record = { ...base, result: 'failed', detail: 'Checkout or check precondition failed' };
    }
    if (job.review) {
      phase = 'reviewing';
      await log('omega_review_started', { id: base.id });
      try {
        const reviewRoot = join(root, 'omega-private');
        await mkdir(reviewRoot, { recursive: true });
        const brief = { repository: job.repo, check: job.label, result: record.result, testSummary: record.tests, findings: record.findings,
          instructions: 'Review this verification outcome for a morning handover. This is an already-executed scheduled check. State the observed outcome and its coverage limit. Keep one short paragraph. Do not invent tests, code edits or findings.' };
        const options = { cwd: reviewRoot, timeout: 180_000, maxBuffer: 1_000_000, windowsHide: true };
        const provider = await new Promise((resolve, reject) => {
          const helper = execFile(process.execPath, [fileURLToPath(new URL('./verification-review.mjs', import.meta.url)), String(base.id)],
            options, (error, stdout) => error ? reject(error) : resolve(stdout));
          helper.stdin.on('error', reject);
          helper.stdin.end(JSON.stringify(brief), 'utf8');
        });
        const review = JSON.parse(provider);
        record.review = review.replace(/[<>]/g, '').slice(0, 900);
        record.reviewStatus = 'completed';
      } catch {
        record.reviewStatus = 'unavailable';
      }
      await log('omega_review_finished', { id: base.id, result: record.reviewStatus });
    }
    active += Date.now() - begin;
    record.end = stamp();
    record.activeSeconds = Math.round((Date.now() - begin) / 1000);
    await log('job_finished', record);
    results.push(record);
  }
  phase = 'waiting for scheduled finish';
  current = null;
  await report();
  await sleep(Math.max(0, deadline - Date.now()));
  done = true;
  phase = results.every(r => r.result === 'passed') ? 'completed' : 'completed with findings';
  await log('shift_finished', { phase, elapsedSeconds: (Date.now() - started) / 1000, jobs: results.length });
  await report();
} catch (error) {
  phase = 'stopped';
  await log('shift_stopped', { reason: error.name }).catch(() => {});
  await report().catch(() => {});
  throw error;
} finally {
  clearInterval(heartbeat);
  release();
}




