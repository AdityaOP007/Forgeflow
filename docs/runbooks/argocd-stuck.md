# Runbook: Argo CD Stuck, Not Syncing, or Sync Failing

## Symptoms

- A deploy, rollback or sync workflow fails in `sync_wait` (timeout after `DEPLOY_TIMEOUT_SECONDS`,
  "Argo CD sync Failed", or "Argo CD sync is failing (retried N times)").
- An environment card shows **Failed** or **Drifted**, Argo CD `OutOfSync`, or a message such as
  `... is not permitted in project forgeflow`.
- Settings shows **Argo CD: Problem** or **Unknown**.

## 1. Is Argo CD running?

```bash
kubectl --context kind-forgeflow -n argocd get pods
kubectl --context kind-forgeflow -n argocd get applicationset forgeflow-services
kubectl --context kind-forgeflow -n argocd get applications.argoproj.io
```

All of `argocd-application-controller`, `argocd-applicationset-controller`, `argocd-repo-server`
and `argocd-redis` must be Running and Ready. If the ApplicationSet is missing, run
`pnpm gitops:apply`. If pods crash-loop after a reboot, give them a minute; if they stay broken,
reinstall with `pnpm gitops:install` (pinned version) and then `pnpm gitops:connect` and
`pnpm gitops:apply`.

**Unknown** in Settings means the worker has not reported for five minutes: start it (`pnpm dev`).

## 2. Read the Application's state

```bash
APP=<slug>-<environment>          # for example metrics-service-development
kubectl --context kind-forgeflow -n argocd get application $APP -o jsonpath='{.status.sync.status} {.status.health.status} {.status.sync.revision}{"\n"}'
kubectl --context kind-forgeflow -n argocd get application $APP -o jsonpath='{.status.operationState.phase}: {.status.operationState.message}{"\n"}'
kubectl --context kind-forgeflow -n argocd get application $APP -o jsonpath='{range .status.conditions[*]}{.type}: {.message}{"\n"}{end}'
```

| What you see                                  | Meaning                                                                                             | Fix                                                                                                                           |
| :-------------------------------------------- | :-------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------- |
| `... is not permitted in project forgeflow`   | A manifest in Git is outside the AppProject (a cluster-scoped kind, a `Secret`, another namespace). | Revert the offending commit in `forgeflow-gitops` (see `gitops-repo-recovery.md`).                                            |
| `ComparisonError`, repository not accessible  | Argo CD cannot read the gitops repo (App 2 key or installation).                                    | Check the `forgeflow-argocd` GitHub App installation, then `pnpm gitops:connect`.                                             |
| Revision older than the latest commit         | Argo CD has not polled yet (30 s) or the repo-server is slow.                                       | Refresh: `kubectl --context kind-forgeflow -n argocd annotate application $APP argocd.argoproj.io/refresh=normal --overwrite` |
| `OutOfSync` + `Healthy`, no operation running | Drift: the live state was changed outside Git.                                                      | Press **Sync** on the environment card.                                                                                       |
| `Progressing` for a long time                 | Pods are not becoming ready (image pull, crash loop, readiness probe).                              | Follow `deploy-stuck.md` for pod events and logs.                                                                             |

## 3. Drift behaves differently from what you expect

`selfHeal` is off, so ForgeFlow shows drift instead of hiding it. Automated sync still runs
whenever the repository revision changes: **any** new commit to `forgeflow-gitops` (for any service
or environment) re-syncs an Application that is OutOfSync at that moment. Resolve drift promptly with
**Sync** rather than leaving it.

## 4. After fixing

- Re-run the failed workflow from its page (**Retry**), or start a new deploy or a **Sync**.
- ForgeFlow never cleans up automatically after a failure; nothing needs undoing on its side.
