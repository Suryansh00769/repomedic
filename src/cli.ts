import { runWorkflow, resolveStateDir } from './workflow.js';
import { runShift } from './shift.js';
import { checkCandidateGate } from './sonar.js';

function required(name: string): string { const value = process.env[name]; if (!value) throw new Error(`Missing ${name}`); return value; }
async function main() {
  if (process.argv.includes('--help')) {
    console.log('Usage: npm start -- [--apply | shift | gate <commit>]\nConfigure with environment variables; see README.md. Without --apply, no worker or tests run.');
    return;
  }
  const args = process.argv.slice(2);
  const url = new URL(required('SONAR_URL'));
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) throw new Error('SONAR_URL must be HTTPS (HTTP allowed only on localhost), without credentials, query, or fragment');
  if (args[0] === 'gate') {
    if (args.length !== 2) throw new Error('Usage: npm start -- gate <full-commit-sha>');
    const result = await checkCandidateGate({ url: url.toString(), project: required('SONAR_PROJECT'), token: process.env.SONAR_TOKEN ?? '' }, args[1]);
    console.log(JSON.stringify(result, null, 2));
    if (result.decision !== 'passed') process.exitCode = 1;
    return;
  }
  const shift = args.length === 1 && args[0] === 'shift';
  if (!shift && (args.some(arg => arg !== '--apply') || args.filter(arg => arg === '--apply').length > 1)) throw new Error('Use shift or --apply, not both');
  const apply = args.includes('--apply');
  let testArgv: unknown = [];
  if (apply) {
    try { testArgv = JSON.parse(required('REPOMEDIC_TEST_ARGV')); } catch { throw new Error('REPOMEDIC_TEST_ARGV must be a JSON array of command and arguments'); }
    if (!Array.isArray(testArgv) || !testArgv.length || testArgv.some(x => typeof x !== 'string' || !x)) throw new Error('REPOMEDIC_TEST_ARGV must be a nonempty JSON string array');
  }
  const config = { root: required('REPOMEDIC_ROOT'), stateDir: resolveStateDir(required('REPOMEDIC_STATE_DIR')), sonarUrl: url.toString(), sonarProject: required('SONAR_PROJECT'), sonarToken: process.env.SONAR_TOKEN ?? '', sourcePrefix: process.env.SONAR_SOURCE_PREFIX || undefined, findingKey: process.env.SONAR_ISSUE_KEY || undefined, provider: required('OMEGA_PROVIDER'), model: required('OMEGA_MODEL'), apply, testArgv: testArgv as string[] };
  if (shift) { await runShift(config); console.log(`RepoMedic shift finished. Private handover: ${config.stateDir}`); return; }
  const result = await runWorkflow(config);
  console.log(`RepoMedic: ${result.outcome}. Report: ${resolveStateDir(required('REPOMEDIC_STATE_DIR'))}`);
  if (apply && result.outcome !== 'Candidate passed tests and scope checks; human review required' && result.outcome !== 'No eligible maintainability findings') process.exitCode = 1;
}
main().catch(error => { console.error(`RepoMedic stopped: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
