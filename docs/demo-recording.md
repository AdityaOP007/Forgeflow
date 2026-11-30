# Recorded end-to-end demo: `inventory-service` (2026-11-30)

One complete path through ForgeFlow, recorded on a real run: the service and its repository, CI,
a GitOps deployment, a real health check, a broken release that ForgeFlow catches, the fix, and
the redeploy.

- **Video (85 s, captioned):** [`demo-recording/demo.mp4`](demo-recording/demo.mp4). It is
  assembled from the screenshots below, five seconds each; captions carry the real timestamps.
- **Screenshots:** [`demo-recording/`](demo-recording/) (`01`–`16`).
- Everything was driven through the web UI by a headless Chrome harness (isolated profile)
  that also checked every page for console errors and failed requests, except the three Git
  commits to the service repository, made with the GitHub App as described below.

## Starting point

`inventory-service` already existed: created on 2026-11-25 from template `python-fastapi@1.0.0`
(scaffold workflow `952a2cac`, **14.25 s** from start to repository committed), never deployed,
because template 1.0.0's CI does not publish an image. By the owner's decision the demo uses this
service and its repository instead of creating a new one, so creation is shown from its recorded
workflow rather than live. Its repository `forgeflow-aditya/inventory-service` contained only the
original ForgeFlow scaffold commit.

## Timeline (UTC, from the run's timestamps)

| Time        | Step                                                                                  | Result                                                                                                                            | Screenshot |
| :---------- | :------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------- | :--------- |
| 11:08       | Service before the demo                                                               | template 1.0.0, not deployed                                                                                                      | `01`       |
| –           | Creation record (25 Nov)                                                              | scaffold succeeded in 14.25 s                                                                                                     | `02`       |
| 11:09       | `pnpm --filter @forgeflow/api template:upgrade inventory-service`                     | commit `77a308c` "Upgrade to ForgeFlow template python-fastapi@1.2.0" (8 files: CI with Publish Image, Dockerfile, `/metrics`, …) | –          |
| 11:09–11:11 | GitHub Actions CI on `77a308c`                                                        | Lint, Test, Docker Build, Publish Image: all green, **70 s**                                                                      | `03`       |
| 11:11       | Deploy `77a308c` to development from the UI                                           | only commits with a published image are offered                                                                                   | `04`, `05` |
| 11:11–11:13 | Deploy workflow                                                                       | **succeeded in 76 s**; GitOps commit `1fd6543`, Argo CD Synced/Healthy                                                            | `06`, `07` |
| 11:13       | Health check                                                                          | `GET http://127.0.0.1:30086/health` → 200 `{"status":"ok"}`; `/health/ready` → 200 `{"status":"ready"}`                           | `08`       |
| 12:44       | **Break it:** commit `0c2a335` changes the Dockerfile start command to `app.mian:app` | an intentional, labelled demo bug                                                                                                 | –          |
| 12:44–12:45 | CI on `0c2a335`                                                                       | **green in 65 s**: the generated CI builds the image but never runs it, so it cannot catch this                                   | `09`       |
| 12:46       | Deploy `0c2a335` from the UI                                                          |                                                                                                                                   | `10`       |
| 12:46–12:49 | Deploy workflow                                                                       | **failed after 3 min 6 s**: "New pods running 0c2a335 are failing (CrashLoopBackOff …) for 63s" (GitOps commit `8b1c922`)         | `11`       |
| 12:49       | Development card                                                                      | **Failed**, reason shown; the previous good pod (`77a308c`) kept serving: `/health/ready` still 200                               | `12`       |
| 12:50       | **Fix:** commit `2ef84d5` restores `app.main:app`                                     |                                                                                                                                   | –          |
| 12:50–12:51 | CI on `2ef84d5`                                                                       | green in 62 s                                                                                                                     | –          |
| 12:52       | Redeploy `2ef84d5` from the UI                                                        | **succeeded in 28 s**; GitOps commit `7fc7f51`; crash-looping pod replaced                                                        | `13`, `14` |
| 12:52       | Health check                                                                          | `/health` 200, `/health/ready` 200; card Healthy on `2ef84d5`, failed deploy kept in history                                      | `15`       |
| 12:54       | Observability                                                                         | request rate, p95 latency and 5xx ratio from real traffic                                                                         | `16`       |

The gap between 11:13 and 12:44 is a pause between the two halves of the recording, not ForgeFlow
time.

**Detection and recovery, as measured:**

- Broken release detected: 3 min 6 s from deploy start to the failed deploy with the cause. This
  includes Argo CD applying the commit, the image pull, Kubernetes back-off restarts and
  ForgeFlow's 60 s confirmation window.
- Recovery: 2 min 13 s from the fix commit (12:50:16) to verified healthy (12:52:29), of which 62 s
  was CI.
- Users were not affected by the broken release in this case: the rolling update never replaced
  the healthy pod.

## What this run changed in ForgeFlow first

Two small additions were needed to run this path on the existing service:

1. `pnpm --filter @forgeflow/api template:upgrade <slug>` upgrades a generated repository to the
   current template in one commit and records the new version only after the commit exists. It
   refuses repositories with commits not made by ForgeFlow unless `--force`.
2. A deploy now fails as soon as pods running the **new** image have been crash-looping (or unable
   to pull) for 60 s. Before, Argo CD reports such a Deployment as "Progressing" until its
   10-minute progress deadline, so the same broken release would have failed only at the timeout.

Both are covered by tests (`template-upgrade.test.ts`, `gitops-deploy.test.ts`).

## Notes, honestly

- The screenshots show the UI as it was at recording time. Afterwards, three placeholder tabs
  (Logs, Configuration, Documentation, which promised features that do not exist), a stale footer
  line and the always-empty "Helm Revision" field on GitOps workflow pages were removed or
  replaced. Nothing else changed.
- The failed-deploy summary also lists Kubernetes warning events "… Unauthorized". The kind
  control plane's controller-manager used an expired service-account token for about a second
  (12:46:37–38, four log lines, then recovered by itself); this is the local cluster after the
  machine slept, not ForgeFlow.
- Screenshot `08` loads the service directly in the browser; the browser's automatic
  `/favicon.ico` request gets a 404 from the generated FastAPI app (it serves no favicon). All
  ForgeFlow pages in the run had zero console errors and zero failed requests.
- Timings are wall-clock and include GitHub Actions queueing and image pulls on a laptop.

## Reproduce

Follow [`demo.md`](demo.md) (any service), or exactly this run: upgrade or scaffold a service,
wait for CI, deploy to development, introduce a start-command typo in the Dockerfile, deploy it,
watch the deploy fail with the cause, revert, redeploy. Measured results across all runs:
[`results.md`](results.md).
