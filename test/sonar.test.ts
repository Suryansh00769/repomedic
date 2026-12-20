import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkCandidateGate, scanSonar } from '../src/sonar.js';

const options = (root: string) => ({ url: 'https://sonar.example', token: 'secret', project: 'proj', root });
const issue = (component: string, key = component) => ({ key, rule: 'rule', message: 'message', component, line: 3 });
const response = (issues: unknown[], total = issues.length, page = 1) => new Response(JSON.stringify({
  issues, paging: { pageIndex: page, pageSize: 100, total },
}), { status: 200 });

test('candidate gate passes only on an exact analyzed commit with an OK gate', async () => {
  const original = globalThis.fetch;
  const revision = 'a'.repeat(40);
  let analyzedRevision = revision;
  let status = 'OK';
  let gateCalls = 0;
  try {
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/project_analyses/search') {
        assert.equal(url.searchParams.get('project'), 'proj');
        return Response.json({ analyses: [{ key: 'candidate-analysis', revision: analyzedRevision }] });
      }
      assert.equal(url.pathname, '/api/qualitygates/project_status');
      assert.equal(url.searchParams.get('analysisId'), 'candidate-analysis');
      gateCalls++;
      return Response.json({ projectStatus: { status } });
    };
    assert.equal((await checkCandidateGate(options(''), revision)).decision, 'passed');
    status = 'ERROR';
    assert.equal((await checkCandidateGate(options(''), revision)).decision, 'blocked');
    status = 'NONE';
    assert.equal((await checkCandidateGate(options(''), revision)).decision, 'unavailable');
    analyzedRevision = 'b'.repeat(40);
    assert.equal((await checkCandidateGate(options(''), revision)).decision, 'revision_mismatch');
    await assert.rejects(checkCandidateGate(options(''), 'abc'), /full Git commit SHA/);
    assert.equal(gateCalls, 3);
  } finally { globalThis.fetch = original; }
});

test('candidate gate rejects blank analysis IDs without fetching a gate', async () => {
  const original = globalThis.fetch;
  const revision = 'a'.repeat(40);
  let calls = 0;
  try {
    for (const key of ['', ' \t\n']) {
      globalThis.fetch = async input => {
        calls++;
        assert.equal(new URL(String(input)).pathname, '/api/project_analyses/search');
        return Response.json({ analyses: [{ key, revision }] });
      };
      assert.deepEqual(await checkCandidateGate(options(''), revision), { revision, decision: 'unavailable' });
    }
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; }
});

test('filters unsafe and non-source paths and maps valid issues', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sonar-test-'));
  const original = globalThis.fetch;
  try {
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src', 'ok.ts'), '');
    await writeFile(path.join(root, 'src', 'no.txt'), '');
    // Symlink creation may require special privileges on Windows.
    let hasLink = false;
    try { await symlink(path.join(root, 'src'), path.join(root, 'link'), 'dir'); hasLink = true; } catch (error) {
      if (process.platform !== 'win32') throw error;
    }
    const issues = [issue('proj:src/ok.ts', 'good'), issue('other:src/ok.ts'), issue('proj:../src/ok.ts'),
      issue('proj:/src/ok.ts'), issue('proj:C:/src/ok.ts'), issue('proj:src\\ok.ts'),
      issue('proj:src/no.txt'), issue('proj:src/missing.js'), issue('proj:link/ok.ts')];
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/api/issues/search');
      assert.equal(url.searchParams.get('projectKeys'), 'proj');
      assert.equal(url.searchParams.get('types'), 'CODE_SMELL');
      assert.equal(url.searchParams.get('resolved'), 'false');
      assert.equal(new Headers(init?.headers).get('authorization'), `Basic ${Buffer.from('secret:').toString('base64')}`);
      assert.equal(url.toString().includes('secret'), false);
      return response(issues);
    };
    assert.deepEqual(await scanSonar(options(root)), [{ key: 'good', rule: 'rule', message: 'message', path: 'src/ok.ts', line: 3 }]);
    if (hasLink) assert.equal((await scanSonar(options(root))).length, 1);
  } finally { globalThis.fetch = original; await rm(root, { recursive: true, force: true }); }
});

test('paginates and rejects HTTP and malformed responses', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sonar-test-'));
  const original = globalThis.fetch;
  try {
    await writeFile(path.join(root, 'ok.js'), '');
    globalThis.fetch = async input => {
      const page = Number(new URL(String(input)).searchParams.get('p'));
      return response(Array.from({ length: page === 1 ? 100 : 1 }, (_, i) => issue('proj:ok.js', `${page}-${i}`)), 101, page);
    };
    assert.equal((await scanSonar(options(root))).length, 101);
    globalThis.fetch = async () => new Response('secret', { status: 403 });
    await assert.rejects(scanSonar(options(root)), error => error instanceof Error && /HTTP 403/.test(error.message) && !error.message.includes('secret'));
    globalThis.fetch = async () => response([issue('proj:ok.js')], 10001);
    await assert.rejects(scanSonar(options(root)), /oversized/);
    globalThis.fetch = async () => response([{ key: 'x' }]);
    await assert.rejects(scanSonar(options(root)), /Malformed/);
    globalThis.fetch = async () => new Response('not json');
    await assert.rejects(scanSonar(options(root)), /Malformed/);
  } finally { globalThis.fetch = original; await rm(root, { recursive: true, force: true }); }
});
