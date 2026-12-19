# RepoMedic

A narrow human-in-the-loop maintainability experiment for an **authorized**, local JavaScript/TypeScript Git worktree. A one-run command selects at most one unresolved SonarQube code smell, runs a two-agent Omega triage/review workflow, and optionally asks Tirion to make a candidate edit. A separate advisory shift periodically queries SonarQube and produces a morning handover. Neither commits, merges, or pushes. No six-hour run or live integration is claimed. This work was done mainly via Tirion, with supplementary Codex assistance.

## Requirements and setup

- Node.js 22.18+, npm, Git; a clean committed target repository; an existing SonarQube analysis matching that checkout; and network access to SonarQube and the model provider.
- For `--apply`, an installed and configured `tirion` CLI supporting `--prompt`, `--prompt-permission-mode fail-on-ask`, and `--timeout`. Its own provider/authentication and permissions must be configured separately.
- Install dependencies with `npm install`, then `npm run build`. Run `npm test` for the offline suite.
- Export the variables described in `.env.example` in your shell. The file is documentation, **not automatically loaded**. Never commit tokens or keys. `OMEGA_PROVIDER` and `OMEGA_MODEL` are combined as Omega's `provider:model` route; set the provider's own API-key environment variable. Provider routing and credentials are handled by Omega.
- The state directory must be outside and not contain the target repository. Use a new, private state directory per run. It can hold source-derived findings, model output, test output, metadata, and Omega key material; protect and delete it accordingly. In particular, the Omega memory event log, report and application checkpoint are not encrypted by RepoMedic. Do not scan secrets or repositories you are not authorized to send to the configured provider. Only the finding metadata is deliberately sent to Omega; Tirion may read additional repository content and transmit it through its configured provider.

Example (PowerShell; set actual values and credentials separately):

```powershell
$env:REPOMEDIC_ROOT = 'C:\work\authorized-repo'
$env:REPOMEDIC_STATE_DIR = 'C:\work\repomedic-runs\run-001'
$env:SONAR_URL = 'https://sonarqube.example.com'
$env:SONAR_PROJECT = 'my-project'
$env:SONAR_TOKEN = '<set privately>'
$env:OMEGA_PROVIDER = 'openai'
$env:OMEGA_MODEL = '<model>'
# Also set the provider credential in the environment, not in a committed file.
npm start
# Optional, explicit mutation mode; test executable and arguments, not a shell command:
$env:REPOMEDIC_TEST_ARGV = '["node","--test"]'
npm start -- --apply
```

The example's second invocation requires a **different state directory**, because changing `--apply` changes the run identity. Advisory mode is the default and does not run the worker or tests. Apply mode requires a nonempty JSON argv; use an executable appropriate for your OS. Commands and tests execute with your user's permissions and may run arbitrary repository code. Review the project and command before enabling them. SonarQube URLs must use HTTPS except HTTP on localhost; redirects are refused. The client uses `/api/issues/search`, unresolved `CODE_SMELL` issues, and up to 10,000 results. Only existing non-symlink `.js`, `.jsx`, `.ts`, `.tsx` paths beneath the target qualify. It selects the first eligible path/key sorted deterministically. SonarQube edition/version differences may affect API compatibility.

## Advisory shift

Use a **fresh private state directory** and run `npm start -- shift` after configuration. Do not combine `shift` with `--apply`: a shift never runs a worker or tests. It queries the existing Sonar analysis immediately and then on a 15-minute wall-clock schedule through a six-hour deadline. It does not launch a Sonar scanner or create a new analysis; configure Sonar analysis separately. Each actual pass records its start and end, clean checkout commit, optional Sonar quality gate, eligible finding counts and issue-key new/resolved/unchanged sets. Only eligible unresolved JavaScript/TypeScript code smells are counted, not all project issues. A failed scan leaves the prior baseline intact. Slow passes can miss scheduled slots; missed slots are not fabricated or replayed.

The atomically replaced `shift-checkpoint.json` is the single authoritative shift checkpoint, separate from the one-run `checkpoint.json`. Restart with the same configuration and state directory to resume the original deadline. It records sessions and incomplete passes; downtime and restarts are **not** an uninterrupted run. Restarting after the deadline finishes the existing shift without inventing missed scans. A finished checkpoint is not reset; choose a new directory for another shift. The same SQLite single-writer lock and filesystem caveats below apply. One-run behavior and recovery remain separate.

New issue keys are queued for the Omega triage/review crew, at most 20 per pass; unchanged issues are not re-reviewed. A resolved issue that later returns is new again. Pending items may remain at the deadline. Each model call has a two-minute wait limit; timeout or a restart during a call blocks further automatic triage for that shift because the old call may still be running. The timeout does not cancel the provider call. Failures are recorded without publishing raw error text. Model output, finding details, and credentials must be treated as sensitive: the private checkpoint and Omega stores contain unredacted data. `handover.md` intentionally omits messages, paths, model output, and raw errors, includes project/issue links where available, and lists triage status; links and issue identifiers can themselves reveal project information, so review the report before sharing. The report escapes displayed untrusted text and withholds links containing the configured token, but is not a general secret scanner. Restrict access to the entire state directory.

## Recovery and review

`checkpoint.json` is an atomically replaced, file-synced application phase record; `events.jsonl` records timestamped transitions. Omega's actual `FileWorkflowRunStore` and synchronous `createWorkflowCheckpointer` persist the agent graph separately in `omega-runs.json`; the Omega memory event log stores the advisory result, not execution authority. Resume with the same environment, target, state directory and flags. A completed run returns its stored result without dispatching again. A scan or model call interrupted before its checkpoint can be retried and incur provider costs.

For worker and test tasks, RepoMedic first persists a unique task ID and intent, then starts a detached Node supervisor. It writes a start marker and, only after the command returns, an atomic, synced completion receipt under `tasks/`. On restart a matching valid receipt is consumed without repeating the task: a completed worker proceeds to scope verification and, if appropriate, testing; completed tests proceed to scope verification and reporting. If no valid receipt exists, RepoMedic does not relaunch the task or start later side effects. Instead it writes a **deferred**, non-success report and exits nonzero in apply mode. This covers even the ambiguous window before the supervisor actually starts. The supervisor PID in the report is diagnostic only: a live PID may have been reused, so it is not proof that the task is alive or complete. The deferred report remains final even if a late receipt arrives; it never silently changes to success. An already-running supervisor or descendant can still be changing the worktree after the deferred report; isolate the target and inspect it before any future run or human decision.

A persistent SQLite lock database (`run-lock.sqlite`) serializes users of the same run directory; its OS lock is released on process exit or termination, so the next run does not delete or trust a stale PID file. Node's built-in `node:sqlite` is experimental in the supported Node versions and may emit a warning. Use a local filesystem and one host/process-ID namespace; do not remove or replace the database while a run is active. A legacy `run.lock` with a live or ambiguous PID is refused; a dead-PID legacy sentinel is left in place (to block older versions) and ignored by the new lock. An empty or malformed legacy sentinel fails closed. Do not run old and new versions simultaneously, or run different state directories against the same target. No cross-host or network-filesystem locking guarantee is made.

Omega encrypts its workflow run store with `OMEGA_STORE_KEY`, or creates a key under `OMEGA_HOME` (by default this app places it under the run directory). Keep the key safe and available on restart. On filesystems/platforms that prohibit Omega's key-file hard-link creation, set a securely generated 32-byte base64 `OMEGA_STORE_KEY` externally. Loss of the key prevents reading the encrypted checkpoints. RepoMedic does not generate or ship a credential.

`report.json` includes the finding, advisory, test result, scope result, and outcome. Inspect the actual diff and rerun appropriate checks yourself before deciding what to do. Scope verification checks unchanged HEAD, no staged changes, and exactly one changed tracked/untracked path matching the finding, with symlinks rejected; it runs before and after tests. It does **not** monitor ignored files, external paths, network, subprocess descendants, or changes reverted before inspection. It is not a sandbox. The worker is instructed not to run commands or alter other files, but instructions and `fail-on-ask` are not a security boundary: pre-authorized operations may still be available. Use an isolated disposable environment with restrictive Tirion permissions and no unnecessary secrets. Timeout termination is best-effort and descendants may survive. Failures leave changes in place for human inspection, never reset them automatically.

## Evidence and limitations

The test suite uses mocked Sonar responses, temporary Git repositories, injected worker/test functions, and a scripted model with the real Omega workflow/checkpointer/memory APIs. Integration tests terminate and restart real workflow processes during injected worker/test calls and during an actual detached test subprocess; they cover both receipt recovery and a deferred report when the subprocess is still running. They do not exercise a real Tirion process, hard power loss, PID reuse, network filesystems, or every crash window. File sync and rename are not a guarantee against hardware or OS power failure. It is not evidence of a live SonarQube, provider, or Tirion repair run. The shift supports multi-finding advisory triage, but there is no multi-finding repair, baseline-test comparison, patch isolation, automatic merge, or guarantee that a passing test proves a fix. Sonar findings, model output, and worker output are untrusted; review them accordingly. Test and report data can contain sensitive information, and no redaction guarantee is made.

MIT licensed; see `LICENSE`.

For a one-off repair of a known open issue, set `SONAR_ISSUE_KEY` before running `npm start -- --apply`. RepoMedic checks that the selected issue is present in the live SonarQube response. For a separately analyzed monorepo package, set `SONAR_SOURCE_PREFIX` to its repository-relative directory. Public SonarQube projects can be read without a token when their API permits anonymous access.
