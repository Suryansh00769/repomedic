import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

const MAX_OUTPUT = 1024 * 1024;
const WORKER_TIMEOUT_MS = 10 * 60 * 1000;
const TEST_TIMEOUT_MS = 10 * 60 * 1000;

type Result = { ok: boolean; output: string };
type Change = { path: string; staged: boolean };

// Never use a shell: prompts, filenames, and test arguments are all data.
function run(command: string, args: string[], cwd: string, timeout: number): Promise<Result> {
  return new Promise((resolve) => {
    let output = '';
    let bytes = 0;
    let failed = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ ok: ok && !failed, output });
    };
    try {
      const child = spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const capture = (chunk: Buffer) => {
        const available = MAX_OUTPUT - bytes;
        if (available > 0) output += chunk.subarray(0, available).toString('utf8');
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT && !failed) {
          failed = true;
          output += '\n[output limit exceeded]';
          child.kill();
          finish(false);
        }
      };
      child.stdout.on('data', capture);
      child.stderr.on('data', capture);
      child.on('error', (error) => { output += `\n${error.message}`; finish(false); });
      child.on('close', (code) => finish(code === 0));
      timer = setTimeout(() => {
        failed = true;
        output += '\n[timed out]';
        child.kill();
        // Do not wait forever for descendants holding inherited pipes open.
        finish(false);
      }, timeout);
    } catch (error) {
      output += String(error);
      finish(false);
    }
  });
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await run('git', ['--no-optional-locks', '-C', root, ...args], root, 30_000);
  if (!result.ok) throw new Error(`git ${args[0]} failed: ${result.output}`);
  return result.output;
}

async function head(root: string): Promise<string> {
  const value = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
  if (!/^[0-9a-f]{40,64}$/i.test(value)) throw new Error('Invalid HEAD');
  return value;
}

async function changes(root: string): Promise<Change[]> {
  const status = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  if (!status) return [];
  if (!status.endsWith('\0')) throw new Error('Malformed git status');
  return status.slice(0, -1).split('\0').map((entry) => {
    if (entry.length < 4 || entry[2] !== ' ') throw new Error('Malformed git status');
    const xy = entry.slice(0, 2);
    // Renames/copies have a second pathname; conflicts and unknown statuses are unsafe.
    if (xy !== '??' && (!/^[ MADT][ MDT]$/.test(xy) || xy === '  ')) {
      throw new Error(`Unsafe git status: ${xy}`);
    }
    return { path: entry.slice(3), staged: xy !== '??' && xy[0] !== ' ' };
  });
}

export async function inspectCleanRepo(root: string): Promise<string> {
  const top = (await git(root, ['rev-parse', '--show-toplevel'])).trim();
  if (await realpath(root) !== await realpath(top)) throw new Error('Root must be the worktree root');
  const current = await head(root);
  if ((await changes(root)).length) throw new Error('Git worktree is not clean');
  return current;
}

export async function getChanges(root: string): Promise<string[]> {
  return (await changes(root)).map((change) => change.path);
}

export async function verifyChanges(root: string, allowedPath: string, baseHead: string): Promise<{ ok: boolean; reason: string; paths: string[] }> {
  let paths: string[] = [];
  try {
    if (!allowedPath || allowedPath.includes('\\') || allowedPath.includes('\0') || path.posix.isAbsolute(allowedPath) || allowedPath.split('/').some((part) => !part || part === '.' || part === '..') || /^[a-z]:/i.test(allowedPath)) {
      throw new Error('Invalid allowed path');
    }
    const top = (await git(root, ['rev-parse', '--show-toplevel'])).trim();
    if (await realpath(root) !== await realpath(top)) throw new Error('Root must be the worktree root');
    if (await head(root) !== baseHead) throw new Error('HEAD changed');
    const entries = await changes(root);
    paths = entries.map((entry) => entry.path);
    if (entries.some((entry) => entry.staged)) throw new Error('Staged changes are not allowed');
    if (!entries.length) throw new Error('No changes');
    if (entries.some((entry) => entry.path !== allowedPath)) throw new Error('Changes outside allowed path');
    // On Windows core.symlinks=false can materialize an indexed symlink as a plain file.
    const indexEntry = await git(root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', allowedPath]);
    if (indexEntry.split('\0').some((entry) => entry.startsWith('120000 '))) throw new Error('Symlinks are not allowed');
    let current = root;
    const parts = allowedPath.split('/');
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      try {
        const stat = await lstat(current);
        if (stat.isSymbolicLink()) throw new Error('Symlinks are not allowed');
        if (i === parts.length - 1 && !stat.isFile()) throw new Error('Target is not a regular file');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        break; // A deleted target is allowed.
      }
    }
    return { ok: true, reason: 'Verified', paths };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), paths };
  }
}

export async function runWorker(root: string, prompt: string): Promise<Result> {
  return run('tirion', ['--prompt', prompt, '--prompt-permission-mode', 'fail-on-ask', '--timeout', String(WORKER_TIMEOUT_MS / 1000)], root, WORKER_TIMEOUT_MS + 5000);
}

export async function runTests(root: string, argv: string[]): Promise<Result> {
  if (!argv.length || !argv[0]) return { ok: false, output: 'Empty test command' };
  return run(argv[0], argv.slice(1), root, TEST_TIMEOUT_MS);
}
