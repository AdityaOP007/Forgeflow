# Runbook: Resetting the Local `kind-forgeflow` Cluster

Use this runbook when the local Kubernetes cluster is corrupted, unreachable, or needs a clean slate.
Resetting deletes every workload, PVC (application databases), Secret, Argo CD and Prometheus.
The gitops repository and ForgeFlow's PostgreSQL are not touched.

## 1. Tear down

```bash
pnpm k8s:down
```

If `kind` leaves stale containers behind:

```bash
kind delete cluster --name forgeflow
rm -f secrets/worker-kubeconfig.yaml
```

## 2. Recreate the cluster and the worker's access

```bash
pnpm k8s:doctor
pnpm k8s:up            # cluster, namespaces, worker RBAC, worker kubeconfig, CoreDNS cache
pnpm k8s:verify-rbac   # must print "RBAC verification PASSED"
```

## 3. Reinstall GitOps and monitoring

```bash
pnpm gitops:install    # Argo CD core (pinned)
pnpm gitops:connect    # repository Secret for forgeflow-gitops (GitHub App 2)
pnpm gitops:apply      # AppProject + ApplicationSet
pnpm k8s:monitoring    # Prometheus on 127.0.0.1:30120
```

## 4. Let Argo CD and ForgeFlow catch up

- Argo CD recreates an Application for every directory still in `forgeflow-gitops` and syncs it.
  The pods will wait for their Secrets, which no longer exist.
- Redeploy each environment from ForgeFlow (**Deploy** on its card): this recreates the database and
  pull Secrets and verifies the workload. Production redeploys need approval again.
- Application data stored in PVCs is gone; Prometheus history is gone (by design, emptyDir).
- Settings → Integrations should show all four integrations connected within five minutes.

To start completely clean instead, undeploy each environment first (before the reset), or remove the
directories from `forgeflow-gitops` (see `gitops-repo-recovery.md`).
