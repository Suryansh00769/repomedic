import { spawn } from 'node:child_process';
import { open, readFile, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Task = { id: string; kind: 'worker' | 'tests'; root: string; prompt?: string; argv?: string[] };
export type TaskReceipt = { id: string; kind: Task['kind']; ok: boolean; output: string; finishedAt: string };
export async function writeAtomic(file: string, value: unknown): Promise<void> {
  const temp = `${file}.${process.pid}.tmp`;
  const handle = await open(temp, 'w', 0o600);
  try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
  await rename(temp, file);
}
function paths(dir: string, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid task identity');
  return { input: join(dir, 'tasks', `${id}.input.json`), started: join(dir, 'tasks', `${id}.started.json`), receipt: join(dir, 'tasks', `${id}.receipt.json`) };
}
async function readJson(file: string): Promise<unknown | undefined> {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
export async function readReceipt(dir: string, id: string, kind: Task['kind']): Promise<TaskReceipt | undefined> {
  const value = await readJson(paths(dir, id).receipt);
  if (value === undefined) return undefined;
  const r = value as Partial<TaskReceipt> | null;
  if (!r || r.id !== id || r.kind !== kind || typeof r.ok !== 'boolean' || typeof r.output !== 'string' || typeof r.finishedAt !== 'string' || !Number.isFinite(Date.parse(r.finishedAt))) throw new Error('Invalid task completion receipt');
  return r as TaskReceipt;
}
/** PID observations are diagnostic only: a live PID may have been reused. */
export async function taskObservation(dir: string, id: string, kind: Task['kind']): Promise<string> {
  const value = await readJson(paths(dir, id).started) as { id?: unknown; kind?: unknown; pid?: unknown } | undefined;
  if (!value || value.id !== id || value.kind !== kind || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) return 'No valid supervisor-start marker; dispatch may or may not have occurred';
  try { process.kill(value.pid as number, 0); return `Supervisor PID ${value.pid} exists or was reused; completion is unknown`; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? `Supervisor PID ${value.pid} is not running; completion is unknown` : `Supervisor PID ${value.pid} cannot be reconciled; completion is unknown`; }
}
export async function runDurableTask(dir: string, task: Task): Promise<TaskReceipt | undefined> {
  const p = paths(dir, task.id);
  await mkdir(join(dir, 'tasks'), { recursive: true, mode: 0o700 });
  await writeAtomic(p.input, task);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./task-supervisor.js', import.meta.url)), p.input, p.started, p.receipt], { detached: true, stdio: 'ignore', windowsHide: true });
  let exited = false;
  child.on('error', () => { exited = true; });
  child.on('exit', () => { exited = true; });
  child.unref();
  // A missing receipt is uncertain, not a failed or successful test. Never dispatch it again.
  const deadline = Date.now() + 12 * 60_000;
  while (Date.now() < deadline) {
    let receipt: TaskReceipt | undefined;
    try { receipt = await readReceipt(dir, task.id, task.kind); }
    catch { return undefined; }
    if (receipt) return receipt;
    if (exited) return undefined;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return undefined;
}
