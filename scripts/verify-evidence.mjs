import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const runs = new URL('../runs/', import.meta.url);
const shift = new URL('axispark-20261219T094429Z/', runs);
const firstDrill = new URL('axispark-live-recovery/', runs);
const secondDrill = new URL('axispark-second-drill/', runs);
const sonar = new URL('sonar-validation/', firstDrill);
const load = (base, name) => readFileSync(new URL(name, base), 'utf8');
const json = (base, name) => JSON.parse(load(base, name));
const events = (base, name) => load(base, name).trim().split(/\r?\n/).map(line => JSON.parse(line));
const compareStrings = (a, b) => a.localeCompare(b);

function verifyShift() {
  const status = json(shift, 'status.json');
  const log = events(shift, 'run.jsonl');
  const start = Date.parse(status.started);
  const end = Date.parse(status.ended);
  assert.equal(status.status, 'completed');
  assert.equal(status.sessions, 1);
  assert.equal(status.scansFailed, 0);
  assert.equal(status.scansCompleted, 25);
  assert.equal(log.length, 52);
  assert.equal(log[0].event, 'session_started');
  assert.equal(log[0].repomedicCommit, status.repomedicCommit);
  assert.equal(log.at(-1).event, 'shift_finished');
  assert.equal(log.at(-1).timestamp, status.ended);
  assert.deepEqual(log.at(-1).triage, { done: 5 });
  assert.equal((end - start) / 1000, status.elapsedSeconds);
  assert.ok(end - Date.parse(log[0].timestamp) >= 21_600_000);
  let lastEnd = start;
  const gates = [];
  for (let i = 0; i < status.scansCompleted; i++) {
    const begin = log[2 * i + 1];
    const finish = log[2 * i + 2];
    assert.equal(begin.event, 'scan_started');
    assert.equal(finish.event, 'scan_ended');
    assert.equal(begin.pass, i + 1);
    assert.equal(finish.pass, begin.pass);
    assert.equal(finish.start, begin.timestamp);
    assert.equal(finish.end, finish.timestamp);
    assert.equal(finish.outcome, 'completed');
    assert.equal(finish.commit, log[2].commit);
    assert.equal(finish.findings, 5);
    assert.equal(finish.new, i === 0 ? 5 : 0);
    assert.equal(finish.unchanged, i === 0 ? 0 : 5);
    const time = Date.parse(begin.timestamp);
    assert.ok(time >= lastEnd && Math.abs(time - start - i * 900_000) < 1000);
    lastEnd = Date.parse(finish.end);
    assert.ok(lastEnd >= time && lastEnd <= end);
    gates.push(finish.qualityGate);
  }
  assert.equal(gates.filter(g => g === 'OK').length, 3);
  assert.equal(gates.filter(g => g === null).length, 22);
  console.log('Shift verified | 25 checks in one six-hour session | 3 gates OK, 22 unavailable');
}

function verifyRecovery(drill) {
  const records = events(drill, 'recovery.jsonl').filter(row => row.event !== 'phase_observed');
  const [base, baseline, original, killed, receipt, restart, done] = records;
  assert.deepEqual(records.map(row => row.event), [
    'baseline_started', 'baseline_passed', 'original_process_started', 'original_process_force_killed',
    'original_test_supervisor_finished', 'resumed_process_started', 'recovery_verified'
  ]);
  assert.equal(original.pid, killed.pid);
  assert.notEqual(original.pid, restart.pid);
  assert.equal(killed.phase, 'tests_started');
  assert.equal(killed.testReceiptPresentBeforeKill, false);
  assert.ok(Date.parse(killed.timestamp) < Date.parse(receipt.finishedAt));
  assert.ok(Date.parse(receipt.finishedAt) <= Date.parse(restart.timestamp));
  assert.equal(killed.testId, receipt.testId);
  assert.equal(receipt.testId, done.testId);
  assert.equal(killed.checkpointIdentity, restart.checkpointIdentity);
  assert.equal(restart.checkpointIdentity, done.checkpointIdentity);
  assert.equal(done.workerDispatches, 1);
  assert.equal(done.testDispatches, 1);
  assert.equal(done.tests, 98);
  assert.equal(done.tests, baseline.tests);
  assert.equal(done.tests, receipt.tests);
  assert.equal(done.targetCommit, base.targetCommit);
  assert.deepEqual(events(drill, 'checkpoint-events.jsonl').map(row => row.phase),
    ['scanned', 'reviewed', 'worker_started', 'worker_done', 'tests_started', 'done']);
  const digest = createHash('sha256').update(load(drill, 'axispark-recovery.patch')).digest('hex');
  assert.equal(digest, killed.patchSha256);
  assert.equal(digest, done.patchSha256);
  if (drill === firstDrill) assert.equal(digest, json(sonar, 'revisions.json').patchSha256);
  console.log('Recovery verified | AxisPark', base.targetCommit.slice(0, 8), '| one worker, one test job | patch SHA-256 matches');
}

function verifyScans() {
  const revisions = json(sonar, 'revisions.json');
  const candidate = json(sonar, 'candidate.json');
  const check = json(sonar, 'standalone-s4144.json');
  const final = json(sonar, 'followup/candidate.json');
  const tracked = json(sonar, 'followup/tracked-findings.json');
  const tests = json(sonar, 'followup/tests.json');
  assert.equal(revisions.base, check.baseline.revision);
  assert.equal(revisions.candidate, candidate.revision);
  assert.equal(check.baseline.findingCount, 1);
  assert.equal(check.candidate.findingCount, 0);
  assert.equal(check.candidate.revision, candidate.revision);
  assert.equal(candidate.revision, tests.parent);
  assert.equal(tracked.previousRevision, tests.parent);
  assert.equal(final.revision, tracked.revision);
  assert.equal(final.revision, tests.revision);
  assert.equal(tests.exitCode, 0);
  assert.match(tests.summary.join(' '), /99 passed, 99 total/);
  for (const scan of [candidate, final]) {
    assert.equal(scan.task.status, 'SUCCESS');
    assert.equal(scan.qualityGate.status, 'OK');
    assert.ok(scan.qualityGate.conditions.length > 0);
    assert.ok(scan.qualityGate.conditions.every(condition => condition.status === 'OK'));
  }
  assert.equal(final.openProjectIssueCount, 0);
  assert.deepEqual(tracked.issues.map(issue => issue.key).sort(compareStrings), [...tracked.originalIssueKeys].sort(compareStrings));
  assert.deepEqual(tracked.issues.map(issue => issue.rule).sort(compareStrings), ['typescript:S3516', 'typescript:S7059']);
  assert.ok(tracked.issues.every(issue => issue.issueStatus === 'FIXED'));
  console.log('Validation verified | two passing gates | S3516 and S7059 fixed | 99 tests passed');
}

verifyShift();
verifyRecovery(firstDrill);
verifyRecovery(secondDrill);
verifyScans();
