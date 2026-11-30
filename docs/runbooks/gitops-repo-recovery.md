# Runbook: Recovering the `forgeflow-gitops` Repository

`forgeflow-gitops` is the source of truth Argo CD applies. Layout:

```text
services/<slug>/<environment>/manifests.yaml   # rendered by ForgeFlow (helm template), no Secrets
services/<slug>/<environment>/config.json      # { service, environment, namespace, nodePort }
```

Every ForgeFlow commit is a normal (non-force) commit with trailers:

```text
deploy <slug>/<env> <short sha>

ForgeFlow-Workflow: <workflow run id>
ForgeFlow-Commit: <application commit sha>
```

## A bad commit reached the repository

Someone (or a proof) committed a manifest that breaks a sync, or edited files by hand.

1. Find it on GitHub (repository history) or locally:
   ```bash
   git clone git@github.com:forgeflow-aditya/forgeflow-gitops.git && cd forgeflow-gitops
   git log --oneline -- services/<slug>/<env>/
   ```
2. Revert it with a new commit (never force-push; Argo CD and ForgeFlow compare revisions):
   ```bash
   git revert <bad-sha> && git push
   ```
3. Argo CD picks it up within 30 s (or refresh the Application, see `argocd-stuck.md`). The
   environment card returns to healthy on the next reconcile.

Alternatively, redeploy the last good commit from ForgeFlow (**Deploy** or **Rollback**): ForgeFlow
writes the full desired content, which replaces whatever is there.

## The repository and ForgeFlow disagree

- ForgeFlow's deploy commit is idempotent: if the files already match, no commit is made and the
  current head is reused. A deploy is therefore a safe way to rewrite one environment's directory.
- A directory without a ForgeFlow environment (for example after the database was reset) leaves an
  Application running. Remove it with a commit that deletes `services/<slug>/<env>/`; Argo CD prunes
  the resources, then delete the PVC and Secrets:
  ```bash
  kubectl --context kind-forgeflow -n <namespace> delete pvc,secret -l app.kubernetes.io/instance=<slug>
  ```

## The repository is lost or deleted

1. Recreate it: `pnpm gitops:bootstrap` (private, with the ownership marker).
2. Reinstall the `forgeflow-argocd` GitHub App on the new repository (Contents read-only), then
   `pnpm gitops:connect` and `pnpm gitops:apply`.
3. Redeploy each environment from ForgeFlow (production needs approval again). The rendered
   manifests are regenerated from the chart; nothing in the repository is unique except history.

## Never

- Commit a `Secret` or any credential. The AppProject refuses `Secret` kinds and ForgeFlow refuses
  to commit manifests containing them, but history is permanent.
- Force-push `main`.
