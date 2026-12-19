import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** SQLite's OS file locks are released by the kernel on process exit, including abrupt termination. */
export async function acquireRunLock(dir: string): Promise<() => void> {
  const db = new DatabaseSync(join(dir, 'run-lock.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
  } catch (error) {
    db.close();
    throw new Error(`Run directory is locked or its lock cannot be acquired: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    // Legacy versions used an exclusive PID sentinel. Do not remove it: leaving it in place
    // prevents old versions from starting while the new SQLite protocol is in use.
    let legacy: string | undefined;
    try { legacy = await readFile(join(dir, 'run.lock'), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (legacy !== undefined) {
      const text = legacy.trim();
      if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error('Legacy run.lock has no usable process identity; cannot safely reconcile it');
      try { process.kill(Number(text), 0); throw new Error('Legacy run.lock owner may still be alive; refusing concurrent execution'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    return () => { try { db.exec('ROLLBACK'); } finally { db.close(); } };
  } catch (error) { try { db.exec('ROLLBACK'); } finally { db.close(); } throw error; }
}
