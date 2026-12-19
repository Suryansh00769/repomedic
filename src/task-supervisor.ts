import { readFile } from 'node:fs/promises';
import { runWorker, runTests } from './git.js';
import { writeAtomic, type Task } from './task.js';

async function main() {
  const [input, started, receipt] = process.argv.slice(2);
  if (!input || !started || !receipt) throw new Error('Missing task paths');
  const task = JSON.parse(await readFile(input, 'utf8')) as Task;
  if (!task || !/^[0-9a-f-]{36}$/.test(task.id) || typeof task.root !== 'string' || (task.kind !== 'worker' && task.kind !== 'tests')) throw new Error('Invalid task');
  if (task.kind === 'worker' && typeof task.prompt !== 'string') throw new Error('Invalid prompt');
  if (task.kind === 'tests' && (!Array.isArray(task.argv) || task.argv.length === 0 || task.argv.some(x => typeof x !== 'string' || !x))) throw new Error('Invalid test command');
  await writeAtomic(started, { id: task.id, kind: task.kind, pid: process.pid, startedAt: new Date().toISOString() });
  const result = task.kind === 'worker' ? await runWorker(task.root, task.prompt!) : await runTests(task.root, task.argv!);
  await writeAtomic(receipt, { id: task.id, kind: task.kind, ok: result.ok, output: task.kind === 'tests' ? result.output : '', finishedAt: new Date().toISOString() });
}
main().catch(() => { process.exitCode = 1; });
