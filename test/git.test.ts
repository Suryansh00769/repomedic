import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getChanges, inspectCleanRepo, runTests, verifyChanges } from '../src/git.js';

async function repo(fn: (root: string, base: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'repomedic-git-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  try {
    git('init');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    await writeFile(path.join(root, 'tracked.txt'), 'original');
    git('add', 'tracked.txt');
    git('commit', '-m', 'initial');
    await fn(root, await inspectCleanRepo(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function git(root: string, ...args: string[]) {
  execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
}

test('clean, modified, untracked and exact scope', async () => repo(async (root, base) => {
  assert.deepEqual(await getChanges(root), []);
  assert.equal((await verifyChanges(root, 'tracked.txt', base)).ok, false);
  await writeFile(path.join(root, 'tracked.txt'), 'changed');
  assert.deepEqual(await getChanges(root), ['tracked.txt']);
  assert.equal((await verifyChanges(root, 'tracked.txt', base)).ok, true);
  await assert.rejects(inspectCleanRepo(root));
  await mkdir(path.join(root, 'nested'));
  await writeFile(path.join(root, 'nested', 'new file.txt'), 'new');
  assert.deepEqual(new Set(await getChanges(root)), new Set(['tracked.txt', 'nested/new file.txt']));
  assert.equal((await verifyChanges(root, 'tracked.txt', base)).ok, false);
}));

test('untracked paths and deletion can be verified', async () => repo(async (root, base) => {
  await writeFile(path.join(root, 'new.txt'), 'new');
  assert.equal((await verifyChanges(root, 'new.txt', base)).ok, true);
  await rm(path.join(root, 'new.txt'));
  await rm(path.join(root, 'tracked.txt'));
  assert.equal((await verifyChanges(root, 'tracked.txt', base)).ok, true);
}));

test('rejects staged changes, unsafe paths, changed HEAD and renames', async () => repo(async (root, base) => {
  await writeFile(path.join(root, 'tracked.txt'), 'changed');
  git(root, 'add', 'tracked.txt');
  assert.match((await verifyChanges(root, 'tracked.txt', base)).reason, /Staged/);
  assert.equal((await verifyChanges(root, '../tracked.txt', base)).ok, false);
  git(root, 'commit', '-m', 'second');
  assert.match((await verifyChanges(root, 'tracked.txt', base)).reason, /HEAD changed/);
  git(root, 'mv', 'tracked.txt', 'renamed.txt');
  await assert.rejects(getChanges(root), /Unsafe git status/);
}));

test('rejects symlink targets where supported', async (t) => repo(async (root, base) => {
  try {
    await symlink('tracked.txt', path.join(root, 'link.txt'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) { t.skip('symlink unavailable'); return; }
    throw error;
  }
  assert.match((await verifyChanges(root, 'link.txt', base)).reason, /Symlinks/);
}));

test('rejects indexed symlinks even when represented as regular files', async () => repo(async (root, base) => {
  const hash = execFileSync('git', ['-C', root, 'hash-object', '-w', 'tracked.txt'], { encoding: 'utf8' }).trim();
  git(root, 'update-index', '--add', '--cacheinfo', `120000,${hash},link.txt`);
  git(root, 'commit', '-m', 'add symlink');
  const symlinkHead = await inspectCleanRepo(root).catch(() => '');
  // A manually indexed symlink may appear deleted; create its plain-file representation.
  await writeFile(path.join(root, 'link.txt'), 'different');
  const result = await verifyChanges(root, 'link.txt', symlinkHead || execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
  assert.match(result.reason, /Symlinks/);
  assert.notEqual(base, symlinkHead);
}));

test('test commands run directly and report failures', async () => repo(async (root) => {
  const literal = 'hello; not a shell command';
  const result = await runTests(root, [process.execPath, '-e', 'console.log(process.argv[1])', literal]);
  assert.equal(result.ok, true);
  assert.equal(result.output.trim(), literal);
  assert.equal((await runTests(root, [process.execPath, '-e', 'process.exit(3)'])).ok, false);
  assert.equal((await runTests(root, [])).ok, false);
  assert.equal((await runTests(root, ['repomedic-missing-command'])).ok, false);
}));
