# ForgeFlow end-to-end demo

A 20–30 minute walk-through of everything ForgeFlow does locally: create a service, watch its
repository and CI, promote it from development to staging to production with an approval, break it
and recover, and read its metrics.

## Before you start

- Setup from the README is done: GitHub App 1, the gitops repository with GitHub App 2 connected,
  GHCR pull token, kind cluster, Argo CD and Prometheus:
  ```bash
  pnpm k8s:up && pnpm k8s:verify-rbac
  pnpm gitops:install && pnpm gitops:connect && pnpm gitops:apply
  pnpm k8s:monitoring
  pnpm dev
  ```
- Open http://localhost:5173. **Settings** should show GitHub App, GHCR image pulls, Argo CD and
  Prometheus as **Connected** (GHCR shows "not verified yet" until something is deployed).

A recorded run of this flow, with screenshots, a video and measured timings, is in
[`demo-recording.md`](demo-recording.md).

## 1. Create a service (2–5 min)

An existing service on an older template can be brought to the current one with
`pnpm --filter @forgeflow/api template:upgrade <slug>` instead (one commit to its repository).

1. **Create Service** → name it, for example `demo-orders`, template **Python + FastAPI**
   (template `1.2.0` exposes `/metrics`) → submit.
2. The workflow page shows the scaffold steps: validate, generate (23 files), create repository,
   push files.
3. Open the service: the **Repository** link goes to `forgeflow-aditya/demo-orders` on GitHub.

## 2. See CI publish an image (3–6 min)

1. On the service page, **Pipelines** shows the GitHub Actions run (Test, Lint and Format, Docker
   Build, Publish Image). Use **Sync CI** if webhooks are not forwarded.
2. When **Publish Image** succeeds, the commit becomes deployable:
   `ghcr.io/forgeflow-aditya/demo-orders:<full commit sha>`.

## 3. Deploy to development (1–2 min)

1. **Deployments** tab → **Deploy** on the Development card → pick the commit → **Start Deploy**.
2. The workflow runs preflight, prepare, render, commit, sync_wait, verify. The commit step creates
   `services/demo-orders/development/` in `forgeflow-gitops` (open the repository to show the commit
   message and its `ForgeFlow-Workflow` trailer).
3. The Development card turns **Healthy**, Argo CD **Synced / Healthy**; **Open :300xx** opens the
   running application.

## 4. Promote to staging, then production with approval (3–4 min)

1. **Deploy** on the Staging card with the same commit. No approval is needed.
2. Try production with a commit that has **not** been to staging (if there is one): the API answers
   `NOT_PROMOTED` and the dialog shows why.
3. **Request deploy** on the Production card. The dialog says **Requires approval** and explains the
   promotion gate. In local single-user mode a banner says you can approve your own request.
4. The Production card shows "waiting for approval"; the sidebar shows a badge on **Approvals**.
5. **Approvals** → **Approve** → add a comment ("staging verified") → **Approve and start**. The
   production deploy runs and the card turns **Healthy**.
6. Request a second production change (for example **Undeploy** on Production) and **Reject** it:
   the Reject button stays disabled until you type a reason. The deployment history now shows who
   requested, who approved or rejected, and the comment.

**Settings → Environments** now lists three environments on three different NodePorts.

## 5. Observe metrics (2 min)

1. Wait about 15 seconds after the deploy (Prometheus must scrape the new pod once before traffic
   counts as a rate), then send traffic:
   ```bash
   pnpm obs:traffic http://127.0.0.1:<development port> 300
   ```
2. **Observability** → select `demo-orders` / development / 1h. Within a minute the charts show
   request rate by status class (2xx and 4xx from validation errors), p95 latency and the 5xx ratio,
   with status, replicas and restarts from the cluster.
3. Select a service on an older template, or an environment with no traffic: the page says
   **No metrics yet** and why. Nothing is invented.

## 6. Break it and recover (3–5 min)

**Drift:**

```bash
kubectl --context kind-forgeflow -n forgeflow-dev scale deployment demo-orders --replicas=0
```

Within a reconcile interval the Development card turns **Failed** ("Deployment scaled to 0
replicas") with Argo CD **OutOfSync**: Argo CD does not self-heal, so the change stays visible. Press
**Sync**: the workflow asks Argo CD to apply the committed state and the card returns to **Healthy**.

**Failed sync:** commit something the AppProject forbids to the gitops repository (for example a
`ClusterRole` appended to `services/demo-orders/development/manifests.yaml`). The card turns
**Failed** with "resource rbac.authorization.k8s.io:ClusterRole is not permitted in project
forgeflow". Revert the commit (`git revert`) and the environment recovers. Nothing forbidden is ever
created in the cluster.

**Rollback:** deploy a newer commit to development, then use **Rollback** on the earlier deployment
in the history. Rollback is a new Git commit restoring the earlier image.

## 7. Clean up

**Undeploy** each environment (production needs approval). The directory is removed from the
gitops repository, Argo CD deletes the workload, and ForgeFlow deletes the PVC and Secrets.

## What to point out

- Every deploy is a Git commit; the cluster is changed only by Argo CD.
- Production changes need an approval; only commits proven in staging reach production.
- The API never holds cluster credentials and never runs PromQL it did not write.
- No secrets in Git, API responses or logs.
