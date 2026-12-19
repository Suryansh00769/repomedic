import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireRunLock } from '../src/lock.js';

test('exclusive lock refuses a second holder and ignores a dead legacy owner without unlinking it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'repomedic-lock-'));
  try {
    const child = spawn(process.execPath, ['-e', '']);
    const pid = child.pid!;
    await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', () => resolve()); });
    await writeFile(join(dir, 'run.lock'), String(pid));
    const release = await acquireRunLock(dir);
    try { await assert.rejects(acquireRunLock(dir), /locked|acquired/i); }
    finally { release(); }
    assert.equal(await readFile(join(dir, 'run.lock'), 'utf8'), String(pid));
    const again = await acquireRunLock(dir); again();
    await writeFile(join(dir, 'run.lock'), String(process.pid));
    await assert.rejects(acquireRunLock(dir), /alive/);
    await writeFile(join(dir, 'run.lock'), '');
    await assert.rejects(acquireRunLock(dir), /identity/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
