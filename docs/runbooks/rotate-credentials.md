# Runbook: Rotating Credentials

ForgeFlow uses three credentials. None of them is ever printed, committed, or returned by the API.

| Credential                                                    | Used by                                                         | Where it lives                                                                  |
| :------------------------------------------------------------ | :-------------------------------------------------------------- | :------------------------------------------------------------------------------ |
| GitHub App 1 (scaffolding) private key                        | Worker and API (repos, commits, Actions status, gitops commits) | `GITHUB_APP_PRIVATE_KEY_PATH` (for example `secrets/github-app.pem`)            |
| GitHub App 2 (`forgeflow-argocd`) private key                 | Argo CD (read-only on `forgeflow-gitops`)                       | `ARGOCD_GITHUB_APP_PRIVATE_KEY_PATH`, copied into the Argo CD repository Secret |
| GHCR pull token (classic PAT, `read:packages`, about 90 days) | Worker → `<slug>-ghcr-pull` Secrets in each namespace           | `GHCR_PULL_USERNAME` / `GHCR_PULL_TOKEN` in `apps/api/.env`                     |

Settings → Integrations shows whether each one currently works.

## GitHub App 1 (scaffolding)

1. GitHub → Organization settings → Developer settings → GitHub Apps → the scaffolding app →
   **Generate a private key**.
2. Save it over the old file (keep the same path), `chmod 600`.
3. Restart ForgeFlow (`pnpm dev`) so both processes load the new key.
4. Check: Settings shows **GitHub App: Connected**, or `pnpm --filter @forgeflow/api github:check`.
5. Delete the old key on GitHub.

## GitHub App 2 (`forgeflow-argocd`)

1. Generate a new private key for the `forgeflow-argocd` app and save it at
   `ARGOCD_GITHUB_APP_PRIVATE_KEY_PATH` (`chmod 600`).
2. Update the Argo CD repository Secret: `pnpm gitops:connect`.
3. Check that Argo CD can still read the repository:
   ```bash
   kubectl --context kind-forgeflow -n argocd annotate application <any-app> argocd.argoproj.io/refresh=normal --overwrite
   kubectl --context kind-forgeflow -n argocd get applications.argoproj.io
   ```
   No `ComparisonError` conditions should appear.
4. Delete the old key on GitHub.

## GHCR pull token

1. GitHub → Settings → Developer settings → Personal access tokens (classic) → new token with
   **only** `read:packages`.
2. Put it in `apps/api/.env` as `GHCR_PULL_TOKEN` (and `GHCR_PULL_USERNAME` if the owner changed).
3. Restart ForgeFlow. Within five minutes Settings shows **GHCR image pulls: Connected** ("Pull
   credentials accepted by GHCR for ...").
4. Existing pull Secrets are refreshed by the next deploy or rollback of each environment. Running
   pods keep working (the image is already pulled); a new pod that must pull the image (for example
   after a node restart) needs the refreshed Secret. Deploying the commit that is already running and
   healthy is a no-op and does not refresh it.
5. Revoke the old token on GitHub.

## If a credential leaked

Revoke it on GitHub **first**, then follow the steps above. Check the gitops repository history and
workflow logs for the value; ForgeFlow redacts known token formats, but a leaked value in Git history
requires rewriting or recreating that repository.
