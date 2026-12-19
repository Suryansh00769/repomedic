import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileWorkflowRunStore } from '@future-agi/omega-core/workflow-runs';
import { createWorkflowCheckpointer } from '@future-agi/omega-core';
import { createMemoryEventLog } from '@future-agi/omega-memory/event-log';
import { reviewWithOmega } from '../src/omega.js';

test('real Omega workflow writes disk checkpoints and memory with a scripted model', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'repomedic-omega-'));
  process.env.OMEGA_STORE_KEY = Buffer.alloc(32, 7).toString('base64'); // Test-only deterministic key.
  let calls = 0;
  const provider = { id: 'scripted', supports: ['text'] as const, async generate() { calls++; return { content: 'Minimal repair guidance.' }; } };
  try {
    const output = await reviewWithOmega(dir, 'thread-1', 'unused', 'unused', 'finding', provider);
    assert.match(output, /Minimal repair/); assert.equal(calls, 2);
    const store = new FileWorkflowRunStore(join(dir, 'omega-runs.json'));
    const checkpointer = createWorkflowCheckpointer({ store, durability: 'sync' });
    const records = await checkpointer.store.list();
    assert.ok(records.length > 0);
    assert.ok((await readFile(join(dir, 'omega-memory.jsonl'), 'utf8')).includes('Minimal repair'));
    assert.equal(createMemoryEventLog({ filePath: join(dir, 'omega-memory.jsonl') }).list().length, 1);
  } finally { delete process.env.OMEGA_STORE_KEY; await rm(dir, { recursive: true, force: true }); }
});
