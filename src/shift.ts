import { mkdir, open, readFile, realpath, rename } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { acquireRunLock } from './lock.js';
import { inspectCleanRepo } from './git.js';
import { scanSonar, qualityGate, latestAnalysis, type Finding } from './sonar.js';
import { reviewWithOmega } from './omega.js';

const CADENCE = 15 * 60_000;
const DURATION = 6 * 60 * 60_000;
const REVIEW_LIMIT = 20;
type Config = { root: string; stateDir: string; sonarUrl: string; sonarProject: string; sonarToken: string; sourcePrefix?: string; provider: string; model: string };
type Pass = { start: string; end?: string; head?: string; gate?: string; error?: string; total?: number; added?: string[]; resolved?: string[]; unchanged?: string[] };
type Item = { finding: Finding; status: 'pending'|'running'|'done'|'failed'|'interrupted'; review?: string };
type State = { version: 1; identity: string; started: string; deadline: string; next: number; passes: Pass[]; current: string[]; items: Record<string, Item>; sessions: string[]; reviewBlocked?: boolean; finished?: string };
type Dependencies = { now: () => number; sleep: (ms: number) => Promise<void>; scan: typeof scanSonar; gate: typeof qualityGate; analysis?: typeof latestAnalysis; head: typeof inspectCleanRepo; review: typeof reviewWithOmega };
const defaults: Dependencies = { now: Date.now, sleep: ms => new Promise(r => setTimeout(r, ms)), scan: scanSonar, gate: qualityGate, analysis: latestAnalysis, head: inspectCleanRepo, review: reviewWithOmega };
async function writeAtomic(file: string, data: string) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(tmp, 'wx', 0o600);
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
  await rename(tmp, file);
}
function escape(text: string): string { return text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\\`*_{}\[\]()<>#!|~]/g, '\\$&'); }
function report(state: State, config: Config): string {
  const base = new URL(config.sonarUrl);
  const project = new URL('/dashboard', base); project.searchParams.set('id', config.sonarProject);
  const safeLink = (url: URL) => !config.sonarToken || !decodeURIComponent(url.toString()).includes(config.sonarToken);
  const latest = state.passes.at(-1);
  const gate = (p?: Pass) => p && !p.error && p.end && ['OK', 'WARN', 'ERROR', 'NONE'].includes(p.gate ?? '') ? p.gate! : 'unavailable';
  const count = (status: Item['status']) => state.current.filter(key => state.items[key].status === status).length;
  const failed = state.passes.filter(p => p.end && p.error).length;
  const interrupted = state.passes.filter(p => !p.end).length;
  const lines = ['# RepoMedic morning handover', '', '## Actions', '', 'Review the current Sonar issues and the private checkpoint’s advisory triage before taking action. No automatic changes were made.', `Current triage: ${state.current.length} issues; pending ${count('pending')}, running ${count('running')}, done ${count('done')}, failed ${count('failed')}, interrupted ${count('interrupted')}.`, `Scans: ${failed} failed; ${interrupted} interrupted or in progress. Latest scan gate: ${gate(latest)}.`, ''];
  for (const key of state.current) {
    const item = state.items[key];
    const issue = new URL('/project/issues', base); issue.searchParams.set('id', config.sonarProject); issue.searchParams.set('open', key);
    // Do not publish issue messages, paths, model output, tokens, or raw errors.
    lines.push(`- ${safeLink(issue) ? `[Sonar issue](<${issue.toString().replace(/>/g, '%3E')}>)` : 'Issue link withheld'} — triage ${escape(item.status)}.`);
  }
  lines.push('', safeLink(project) ? `[Sonar project](<${project.toString().replace(/>/g, '%3E')}>)` : 'Project link withheld.', '', 'Advisory only; no repair, test, commit, or remote write was performed.', `Sessions: ${state.sessions.length}. Restarts and gaps are not evidence of uninterrupted operation.`, `Started: ${state.started}; scheduled end: ${state.deadline}; ${state.finished ? `ended: ${state.finished}` : 'in progress'}.`, '', '<details>', '<summary>Scan history</summary>', '', '## Passes');
  for (const p of state.passes) lines.push(`- ${p.start} – ${p.end ?? 'interrupted or in progress'}; commit: ${p.head ?? 'unavailable'}; gate: ${gate(p)}; findings: ${p.total ?? 'unknown'}; new: ${p.added?.length ?? 'unknown'}, resolved: ${p.resolved?.length ?? 'unknown'}, unchanged: ${p.unchanged?.length ?? 'unknown'}${p.error ? '; scan failed or interrupted' : ''}`);
  lines.push('', '</details>');
  return lines.join('\n') + '\n';
}

/** A shift is advisory and has a fixed wall-clock deadline; restarts do not extend it. */
export async function runShift(config: Config, deps: Dependencies = defaults): Promise<State> {
  const root = await realpath(config.root);
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const dir = await realpath(config.stateDir);
  const inside = (a: string, b: string) => { const r = relative(a, b); return !r || (r !== '..' && !r.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(r)); };
  if (inside(root, dir) || inside(dir, root)) throw new Error('State directory and target must be separate, non-nested directories');
  const release = await acquireRunLock(dir);
  try {
    const file = join(dir, 'shift-checkpoint.json');
    const identity = createHash('sha256').update(JSON.stringify({ root, url: config.sonarUrl, project: config.sonarProject, provider: config.provider, model: config.model, sourcePrefix: config.sourcePrefix })).digest('hex');
    let state: State;
    try { state = JSON.parse(await readFile(file, 'utf8')) as State; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const start = deps.now();
      state = { version: 1, identity, started: new Date(start).toISOString(), deadline: new Date(start + DURATION).toISOString(), next: start, passes: [], current: [], items: Object.create(null) as Record<string, Item>, sessions: [] };
    }
    if (state.version !== 1 || state.identity !== identity || !Array.isArray(state.passes) || !Array.isArray(state.sessions)) throw new Error('Shift checkpoint is incompatible or corrupt');
    if (state.finished) return state;
    const save = async () => { await writeAtomic(file, JSON.stringify(state, null, 2)); await writeAtomic(join(dir, 'handover.md'), report(state, config)); };
    state.sessions.push(new Date(deps.now()).toISOString());
    const last = state.passes.at(-1);
    if (last && !last.end) last.error = 'Interrupted; actual end unknown';
    for (const item of Object.values(state.items)) if (item.status === 'running') { item.status = 'interrupted'; state.reviewBlocked = true; }
    await save();
    const deadline = Date.parse(state.deadline);
    let waitedForSlot = false;
    while (state.next <= deadline) {
      const now = deps.now();
      if (now < state.next) { await deps.sleep(state.next - now); waitedForSlot = true; continue; }
      // Missed slots are not replayed; a restart after the deadline does not invent a pass.
      if (now > deadline && !waitedForSlot) break;
      waitedForSlot = false;
      const pass: Pass = { start: new Date(now).toISOString() };
      state.passes.push(pass);
      state.next = now >= deadline ? deadline + 1 : Math.min(deadline, Date.parse(state.started) + (Math.floor((now - Date.parse(state.started)) / CADENCE) + 1) * CADENCE);
      await save();
      try {
        pass.head = await deps.head(root);
        const connection = { url: config.sonarUrl, token: config.sonarToken, project: config.sonarProject };
        const analysis = await deps.analysis?.(connection);
        const findings = await deps.scan({ root, ...connection, sourcePrefix: config.sourcePrefix });
        if (analysis && (await deps.analysis?.(connection))?.id !== analysis.id) throw new Error('Analysis changed during the scan');
        const unique = new Map(findings.map(f => [f.key, f]));
        if (unique.size !== findings.length) throw new Error('duplicate issue keys');
        const previous = new Set(state.current), current = new Set(unique.keys());
        pass.added = [...current].filter(k => !previous.has(k));
        pass.resolved = [...previous].filter(k => !current.has(k));
        pass.unchanged = [...current].filter(k => previous.has(k));
        pass.total = current.size;
        for (const key of pass.added) Object.defineProperty(state.items, key, { value: { finding: unique.get(key)!, status: 'pending' }, writable: true, enumerable: true, configurable: true });
        state.current = [...current];
        try {
          if (!deps.analysis || analysis?.revision === pass.head) {
            pass.gate = await deps.gate({ ...connection, analysisId: analysis?.id });
          }
        } catch { /* Gate is optional. */ }
        await save();
        let reviews = 0;
        for (const key of state.current) {
          const item = state.items[key];
          if (state.reviewBlocked || item.status !== 'pending' || reviews >= REVIEW_LIMIT) continue;
          reviews++; item.status = 'running'; await save();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let timedOut = false;
          try {
            item.review = await Promise.race([deps.review(dir, randomUUID(), config.provider, config.model, JSON.stringify(item.finding)), new Promise<never>((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error('timeout')); }, 120_000); })]);
            item.status = 'done';
          } catch { item.status = 'failed'; }
          finally { if (timer) clearTimeout(timer); }
          await save();
          // A timed-out provider may still be running; avoid starting overlapping calls.
          if (timedOut) { state.reviewBlocked = true; await save(); break; }
        }
      } catch { pass.error = 'Scan or repository inspection failed'; }
      pass.end = new Date(deps.now()).toISOString();
      await save();
    }
    state.finished = new Date(deps.now()).toISOString();
    await save();
    return state;
  } finally { release(); }
}
