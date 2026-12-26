# #1282: how GitHub Actions ends a job or a step past its time limit

Run on 26 December 2026, on a throwaway branch: https://github.com/RickSuDev/software-factory/actions/runs/51843710130

The workflow had two jobs that each ran `sleep 300` with `timeout-minutes: 1`. One set the limit on the job, the other on the step. A third and a fourth job ran after them and printed `needs.<job>.result`.

| Where `timeout-minutes` was | The step's conclusion | The job's conclusion | `needs.<job>.result` |
|---|---|---|---|
| On the job | cancelled | cancelled | cancelled |
| On the step | failure | failure | failure |

The factory reads a cancelled check as neither failed nor passed, so a limit on the job would still end in a question to the owner. That is why `ci.yml` sets its limits on the steps.

Not tested: whether a step after the one that timed out sees `cancelled()` as true. `ci.yml` gives the right result either way. If the machine's report is uploaded, the `ci` job leaves out a report with no end of run, and if it isn't, the run has too few reports to join.
