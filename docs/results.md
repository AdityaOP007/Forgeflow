# ForgeFlow measured results

Generated 2026-11-30T13:01:04.914Z by `pnpm --filter @forgeflow/api report:results` from the local ForgeFlow database.
Data covers workflow runs from 2026-11-25 to 2026-11-30: everything run on this machine while building and demonstrating ForgeFlow, including development mistakes. Durations are wall-clock times between recorded timestamps.

Percentiles use the nearest-rank method. "p90" with fewer than ten samples is close to the maximum.

## 1. Service creation time

| Measure                                                                 |   n | median |     p90 |    min |     max |
| :---------------------------------------------------------------------- | --: | -----: | ------: | -----: | ------: |
| Scaffold workflow (validate, render, create repo, push files)           |   6 | 14.3 s | 2.6 min | 13.9 s | 2.6 min |
| Scaffold finished → first published image (green CI with Publish Image) |   3 | 68.6 s |  68.6 s | 63.7 s |  68.6 s |

Scaffold runs by outcome: succeeded 6, failed 2, cancelled 1. The second row only counts services scaffolded on a template whose CI publishes images (1.1.0+); it is GitHub Actions time including GitHub's queueing.

## 2. CI pipeline success rate (generated repositories, GitHub Actions)

Completed CI runs recorded by ForgeFlow: **14**; succeeded **14** → success rate **100.0%** (100.0% excluding 0 cancelled).

| Conclusion | Runs |
| :--------- | ---: |
| success    |   14 |

| Measure                                        |   n | median |    p90 |    min |    max |
| :--------------------------------------------- | --: | -----: | -----: | -----: | -----: |
| Successful CI run duration (start → completed) |  14 | 60.0 s | 65.0 s | 21.0 s | 70.0 s |

## 3. Deployment duration

Duration of the deploy workflow, from the worker claiming it to the end of verification (image, readiness, HTTP health). For GitOps deploys this includes rendering, the Git commit and waiting for Argo CD. Retried runs are excluded so every sample is one uninterrupted attempt.

| Measure                                                                    |   n |  median |     p90 |     min |     max |
| :------------------------------------------------------------------------- | --: | ------: | ------: | ------: | ------: |
| Successful GitOps deploy or rollback (Phase 4)                             |  10 |  56.6 s | 116.3 s |  19.4 s | 2.9 min |
| Successful Helm deploy or rollback (Phase 3, superseded by GitOps)         |  19 |  11.0 s |  38.3 s |   2.0 s | 2.1 min |
| Failed GitOps deploy (time until ForgeFlow reported the failure)           |   1 | 3.2 min | 3.2 min | 3.2 min | 3.2 min |
| Production approval wait (request → approval; includes scripted approvals) |   2 |   0.1 s |  14.0 s |   0.1 s |  14.0 s |

GitOps deploys that reached a final state: 12; succeeded 11 (91.7%). By era and status: gitops succeeded 10, gitops failed 1, gitops rolled_back 1, pre-gitops succeeded 10, pre-gitops failed 5, pre-gitops rolled_back 9.

## 4. ForgeFlow workflow outcomes

| Workflow | total | succeeded | failed | cancelled | success rate |
| :------- | ----: | --------: | -----: | --------: | -----------: |
| deploy   |    36 |        30 |      6 |         0 |        83.3% |
| scaffold |     9 |         6 |      2 |         1 |        66.7% |
| sync     |     4 |         4 |      0 |         0 |       100.0% |
| undeploy |     4 |         4 |      0 |         0 |       100.0% |
