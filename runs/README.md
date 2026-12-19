# Morning report · AxisPark Fastify

**One decision for the maintainer**  
Review the [response cleanup patch](axispark-live-recovery/axispark-recovery.patch) before proposing it upstream. File and stream replies now share one completion handler. Check that either event, `finish` or `close`, removes both listeners and resolves the response once.

| December 19, 2026 · UTC | Result | Evidence |
| --- | --- | --- |
| 09:44–15:44 · Advisory shift | 6h 00m 02s in one session. All 25 scheduled reads completed. | [Raw log](axispark-20261219T094429Z/run.jsonl) · [Generated report](axispark-20261219T094429Z/morning-report.md) |
| 15:57–15:58 · Separate repair drill | The main process died during testing. A new process recovered the receipt. 98 tests passed, with one worker and one test dispatch. | [Crash timeline](axispark-live-recovery/README.md) |
| 16:13–16:17 · Candidate verification | Gate passed. The standalone S4144 check went from one finding to zero. | [Before and after](axispark-live-recovery/sonar-validation/README.md) |
| 16:26 · Maintainer follow-up | Two more findings marked fixed. 99 tests passed. New-code coverage was 100% in the validation project. | [Gate and issue records](axispark-live-recovery/sonar-validation/followup/README.md) |
| 16:33–16:35 · Second independent drill | Tirion simplified the header lookup on the newer upstream commit. Same job and patch after the crash, with 98 tests passing. | [Recorded process events](axispark-second-drill/recovery.jsonl) · [Patch](axispark-second-drill/axispark-recovery.patch) |

## What changed during the shift

Omega triaged five findings on the first read. The next 24 reads returned the same five keys. Reusing those reviews avoided **120 repeat reviews**. The advisory shift left the checkout untouched.

Three reads had a gate of `OK` for the pinned commit. The other 22 had no matching gate result recorded. Treat those checks as issue monitoring only. Refresh the analysis against the intended commit before approving a repair.

## What still needs attention

| Public finding | Recommended action |
| --- | --- |
| [S4144 · duplicated handlers](https://sonarcloud.io/project/issues?id=axisparkjs-http-fastify&open=AaHRmeX0Y0HJNebGtjUD) | Inspect the recovered patch. The validation profile did not reproduce the original issue, so the before-and-after result comes from the standalone rule. |
| [S7059 · constructor](https://sonarcloud.io/project/issues?id=axisparkjs-http-fastify&open=AaGwFQh9Bukm6pxdQC_c) and [S3516 · header lookup](https://sonarcloud.io/project/issues?id=axisparkjs-http-fastify&open=AaAF2TmXL5ldg3JYCrsl) | Review the [follow-up patch](axispark-live-recovery/sonar-validation/followup/axispark-followup.patch). Both closures belong to the separate validation project. |
| [S7787 · import](https://sonarcloud.io/project/issues?id=axisparkjs-http-fastify&open=AaFoY7ecDzH0MnfORpU8) | Check whether removing the import affects multipart type declarations. |
| [S6551 · multipart conversion](https://sonarcloud.io/project/issues?id=axisparkjs-http-fastify&open=AaFoY7ecDzH0MnfORpU9) | Confirm expected behavior for non-string values before changing request parsing. |

This digest combines the original shift with later verification. The linked raw log and original handover preserve the historical run. The patches are local changes to [AxisPark](https://github.com/axisparkjs-org/axispark) under its [Apache 2.0 license](AXISPARK-LICENSE). No upstream changes were published.
