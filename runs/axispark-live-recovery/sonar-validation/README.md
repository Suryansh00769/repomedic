# SonarQube Cloud verification of the AxisPark repair

[Follow-up verification](followup/README.md) records the later scan that confirmed both remaining issues fixed and zero open issues on the Fastify validation project.

**The repaired AxisPark commit passed the SonarQube Cloud quality gate for the Fastify adapter.** SonarSource’s standalone S4144 rule reproduced the original finding on the baseline and reported zero findings on the repaired file.

| Check | Baseline | Repaired candidate |
| --- | --- | --- |
| Git revision | `1f3b4d6df8f40552cf15851a44ffc8d508ca138d` | `9b021e6700a5f82440d91e695820eb1475a2a800` |
| SonarQube Cloud analysis ID | `67c81092-05a1-4132-aaa7-b54b259a1259` | `1fd30f07-22be-41b7-898d-fcae070d64fc` |
| SonarQube Cloud processing | Success | Success |
| SonarQube Cloud quality gate | Pending evaluation on first analysis | **Passed (`OK`)** |
| Open S4144 findings under the validation project’s Sonar way core profile | 0 | 0 |
| Standalone SonarSource S4144 check on the repaired file | **1, line 61** | **0** |
| Fastify Jest tests | 98 passed across 6 suites | 98 passed across 6 suites |

The two Cloud scans used the same TypeScript source and test scope, `packages/http-fastify/src`, in a separate validation project. The candidate gate evaluated new-code reliability, security, maintainability, and security hotspot review, and all returned `OK`. The scanner did not resolve the Windows coverage report paths, so the gate is evidence for those evaluated conditions. The test counts come directly from Jest.

The Overall Code dashboard shows two maintainability impacts and one reliability impact across two open findings. The asynchronous operation in the constructor of `src/adapter/fastify-http-adapter.ts:36` counts in both categories. The function that always returns the same value in `src/types/fastify-http-request.ts:90` counts under maintainability. The candidate changed only `src/types/fastify-http-response.ts`.

The [upstream S4144 issue](https://sonarcloud.io/project/issues?id=axisparkjs-http-fastify&open=AaHRmeX0Y0HJNebGtjUD) remains open in AxisPark’s own project. The standalone `sonarjs/no-identical-functions` check reproduced that exact message and location on the upstream baseline, then found no matches on the candidate. Since the validation project’s Cloud profile did not reproduce the finding on the baseline, its results cannot establish a Cloud issue-status transition. The repaired commit was retained locally and scanned without pushing it upstream.

The [SonarQube Cloud dashboard](https://sonarcloud.io/summary/overall?id=suryansh00769_repomedic-axispark-repair-validation&branch=master) is private and requires project access. The evidence files below can be included in the submission.

- [Exact candidate analysis and gate conditions](candidate.json)
- [Cloud baseline analysis](baseline.json)
- [Standalone S4144 results](standalone-s4144.json)
- [Original upstream finding snapshot](upstream-finding.json)
- [Commit and patch identity](revisions.json)
- [Repair patch](../axispark-recovery.patch)
- [Crash and recovery evidence](../README.md)
