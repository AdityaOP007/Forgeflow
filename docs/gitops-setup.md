# GitOps Setup (Argo CD + `forgeflow-gitops`)

ForgeFlow uses **Argo CD Core** (headless mode, no API server/UI/dex) inside `kind-forgeflow` (`argocd` namespace) synced from a private GitOps repository (`forgeflow-aditya/forgeflow-gitops`).

## 1. Install Argo CD Core (Pinned `v3.6.3`)

```bash
pnpm gitops:install
```

- Uses Kubernetes Server-Side Apply (`--server-side --force-conflicts`) for Argo CD's large CRDs.
- Sets `timeout.reconciliation: "30s"` in `argocd-cm` (default is `180s`) so local GitOps updates and drift are observed quickly without webhooks.
- ApplicationSet uses `requeueAfterSeconds: 30` in its `git.files` generator for the same reason.

## 2. Bootstrap the Private GitOps Repository

```bash
pnpm gitops:bootstrap
```

Creates `forgeflow-aditya/forgeflow-gitops` (private, `[forgeflow:gitops]` ownership marker) with `README.md` and `services/.gitkeep`.

## 3. Create the Read-Only `forgeflow-argocd` GitHub App

Create a **second** GitHub App dedicated solely to Argo CD reading the GitOps repository:

1. **Name**: `forgeflow-argocd` (or similar unique name).
2. **Homepage URL**: `http://localhost:5173`.
3. **Webhook**: Uncheck **Active** (not needed for polling).
4. **Repository permissions**:
   - **Contents**: `Read-only`
   - **Metadata**: `Read-only` (selected automatically)
5. **Where can this GitHub App be installed?**: `Only on this account`.
6. Generate a private key and save it to `./secrets/argocd-app.pem` (gitignored, `chmod 600`).
7. Install the app **only** on `forgeflow-aditya/forgeflow-gitops`.
8. Set the following in `apps/api/.env`:

```bash
ARGOCD_GITHUB_APP_ID=<app-id>
ARGOCD_GITHUB_APP_INSTALLATION_ID=<installation-id>
ARGOCD_GITHUB_APP_PRIVATE_KEY_PATH=./secrets/argocd-app.pem
```

## 4. Connect Argo CD to `forgeflow-gitops` & Apply Project/ApplicationSet

```bash
pnpm gitops:connect
pnpm gitops:apply
```
