# ForgeFlow Architecture

## System Overview

ForgeFlow is an Internal Developer Platform (IDP) designed to streamline microservice scaffolding, repository provisioning, CI/CD automation, and deployment observability.

```text
+-------------------------------------------------------------+
|                      React Web Portal                       |
|          (Vite + Tailwind CSS + TanStack Query)             |
+------------------------------+------------------------------+
                               | HTTP / JSON (camelCase)
                               v
+-------------------------------------------------------------+
|                    Express API Gateway                      |
|  - Local Admin Auth Verifier (Development Mode)             |
|  - Server-Side Role-Based Access Control (RBAC)             |
|  - Zod Request Validation (@forgeflow/shared-types)         |
|  - Structured Audit Logging                                 |
+------------------------------+------------------------------+
                               | SQL / Drizzle ORM
                               v
+-------------------------------------------------------------+
|                    PostgreSQL Database                      |
|  (users, templates, services, environments, runs, audits)   |
+-------------------------------------------------------------+
```

---

## Authentication Architecture

ForgeFlow has **no authentication, by design**. It operates in **local single-user mode**:

- Single built-in local administrator user (`Local Admin`, `admin@forgeflow.local`, role: `admin`), meaning anyone who can reach `127.0.0.1:4000` is an admin.
- Express server binds to `127.0.0.1` and fails startup if `NODE_ENV === 'production'`.
- `users.clerk_id` identifies the built-in local user (`local-admin`); the column name is historical.
- An earlier Clerk experiment exists only in the git tags `phase-4a-clerk` and `phase-1-clerk`; it is not part of the project and will not be restored.

---

## Database Architecture (Phase 1)

ForgeFlow utilizes PostgreSQL managed via **Drizzle ORM**. The platform schema consists of six core relational tables:

```mermaid
erDiagram
    users ||--o{ services : "owns"
    users ||--o{ audit_logs : "triggers"
    templates ||--o{ services : "scaffolds"
    services ||--o{ environments : "deploys to"
    services ||--o{ workflow_runs : "executes"

    users {
        uuid id PK "gen_random_uuid()"
        varchar clerk_id UK "External auth ID placeholder"
        varchar email UK "Unique email address"
        varchar name "Full display name"
        user_role role "'admin' | 'developer' | 'viewer'"
        timestamp created_at "now()"
        timestamp updated_at "now()"
    }

    templates {
        uuid id PK "gen_random_uuid()"
        varchar name "Template display name"
        varchar slug UK "Unique URL-friendly slug"
        varchar language "Primary runtime language"
        varchar framework "Web / microservice framework"
        text description "Template architectural summary"
        varchar version "Semantic version"
        varchar source_location "Git repository / directory"
        timestamp created_at "now()"
        timestamp updated_at "now()"
    }

    services {
        uuid id PK "gen_random_uuid()"
        varchar name "Service name (kebab-case)"
        varchar slug UK "Generated URL-friendly slug"
        text description "Service overview"
        varchar repository_url "Valid http/https Git repository URL"
        uuid template_id FK "References templates.id"
        uuid owner_id FK "References users.id"
        timestamp created_at "now()"
        timestamp updated_at "now()"
    }

    environments {
        uuid id PK "gen_random_uuid()"
        uuid service_id FK "References services.id (CASCADE)"
        varchar name "'production' | 'staging' | 'preview'"
        environment_status status "'healthy' | 'degraded' | 'failed' | 'unknown'"
        varchar url "Public service ingress URL"
        timestamp last_deployed_at "Timestamp of last deploy"
        timestamp created_at "now()"
        timestamp updated_at "now()"
    }

    workflow_runs {
        uuid id PK "gen_random_uuid()"
        uuid service_id FK "References services.id (CASCADE)"
        varchar workflow_type "'ci' | 'deploy' | 'scan'"
        workflow_status status "'queued' | 'in_progress' | 'success' | 'failure' | 'cancelled'"
        varchar commit_sha "Git commit hash"
        varchar commit_message "Commit summary"
        varchar branch "Target Git branch"
        integer duration_ms "Execution time in milliseconds"
        text logs "Console stdout/stderr output"
        timestamp created_at "now()"
        timestamp updated_at "now()"
    }

    audit_logs {
        uuid id PK "gen_random_uuid()"
        uuid user_id FK "References users.id (SET NULL)"
        varchar action "'service.created' | 'service.updated' | 'service.deleted'"
        varchar resource_type "Resource type (e.g. 'service')"
        uuid resource_id "ID of affected resource"
        jsonb details "Contextual audit payload"
        varchar ip_address "Client IP address"
        varchar user_agent "Client user agent"
        timestamp created_at "now()"
    }
```

---

## Phase 2 Workflow Engine & GitHub Integration

### Workflow State Machine

```mermaid
stateDiagram-v2
    [*] --> queued: POST /api/services/scaffold
    queued --> running: Worker claims via FOR UPDATE SKIP LOCKED
    running --> succeeded: All 4 steps succeed
    running --> failed: Step throws / retries exhausted
    queued --> cancelled: POST /api/workflows/:id/cancel
    running --> cancelled: cancel_requested checked before next step
    failed --> queued: POST /api/workflows/:id/retry (resets failed/skipped steps)
```

### Queue & Worker Execution

- **Queue Claiming**: `claimNext(workerId)` selects the oldest `queued` run using PostgreSQL `FOR UPDATE SKIP LOCKED`, transitions it to `running`, increments `attempts`, and sets `locked_at` / `locked_by`.
- **Heartbeat & Stale-Lock Recovery**: While executing steps, the worker refreshes `locked_at` every 15s (`LOCK_HEARTBEAT_MS`). On startup and every 30s, `requeueStale()` recovers any `running` run whose `locked_at` is older than 60s (`STALE_LOCK_MS`), returning it to `queued` (or `failed` if `attempts >= maxAttempts`).
- **Cancellation**: `POST /api/workflows/:id/cancel` cancels `queued` runs immediately or sets `cancel_requested = true` on `running` runs so the executor stops cleanly before starting the next step.

### GitHub Integration Sequence

```mermaid
sequenceDiagram
    participant UI as Web Wizard
    participant API as Express API
    participant DB as PostgreSQL
    participant Worker as Workflow Worker
    participant GH as GitHub API (v2026-03-10)

    UI->>API: POST /api/services/scaffold
    API->>DB: Insert service (provisioning), workflow_run (queued), 4 workflow_steps, audit_log
    API-->>UI: 202 { serviceId, workflowId, status: "queued" }
    Worker->>DB: claimNext() via FOR UPDATE SKIP LOCKED
    Worker->>GH: validate: getInstallationInfo() + getRepository(slug)
    Note over Worker,GH: Fails if foreign repo exists without [forgeflow:<12-hex>] marker
    Worker->>Worker: generate: renderTemplate(python-fastapi)
    Worker->>GH: create_repository: POST /orgs/{org}/repos (description + ownership marker)
    Worker->>GH: push_files: Git Data API (blobs -> tree -> commit -> patch ref) + verify SHA
    Worker->>DB: Mark steps/run succeeded, service provisioning_status='ready'
    UI->>API: Poll GET /api/workflows/:id & /logs until terminal
```

---

## Phase 4: GitOps Deployments, Environments, Approvals & Observability

Since Phase 4 a deploy is a Git commit that Argo CD applies. ForgeFlow renders manifests, commits
them to `forgeflow-gitops`, waits for Argo CD, then verifies the workload itself. Helm is used only
to render (`helm template`); nothing is installed with Helm any more.

### GitOps deploy sequence

```mermaid
sequenceDiagram
    participant UI as Web Portal
    participant API as Express API
    participant DB as PostgreSQL
    participant W as Worker
    participant GH as GitHub (forgeflow-gitops)
    participant Argo as Argo CD (core)
    participant K8s as Environment namespace

    UI->>API: POST /api/services/:id/deployments { environment, commitSha? }
    API->>DB: deployment (queued) + workflow run, in one transaction
    Note over API,DB: production: deployment (pending_approval) + approval row, no workflow
    W->>DB: claimNext() (FOR UPDATE SKIP LOCKED)
    W->>GH: preflight: cluster, chart, GHCR vars (names only), CI re-check, image ref, repo, Argo pods, ApplicationSet
    W->>K8s: prepare: NodePort 30080-30119, db + pull Secrets via kubectl apply -f - (stdin)
    W->>W: render: helm template (no Secret objects, no secret values)
    W->>GH: commit services/<slug>/<env>/{manifests.yaml,config.json} (one non-force commit, trailers)
    Argo->>GH: poll (30 s) - ApplicationSet creates/updates <slug>-<env>
    Argo->>K8s: automated sync (prune, no selfHeal)
    W->>Argo: sync_wait: synced revision = our commit, Synced + Healthy, operation Succeeded
    Note over W,K8s: fails early if pods of the NEW image crash-loop or cannot pull for 60 s
    W->>K8s: verify: image tag = CI commit, ready replicas, HTTP /health/ready
    W->>DB: environment healthy, deployment succeeded
```

- **Rollback** is a new commit restoring the earlier image (only the previously current deployment
  becomes `rolled_back`). **Undeploy** commits the removal of the directory, waits for the
  Application to disappear, then deletes the PVC and Secrets by label.
- **Failing releases**: Argo CD reports a Deployment whose new pods crash-loop as Progressing until
  its 10-minute progress deadline, so `sync_wait` also watches the pods of the new image and fails
  the deploy once they have been in CrashLoopBackOff/ImagePullBackOff/ErrImagePull for 60 s. Pods of
  the previous image (still serving during a rolling update) do not count.
- **Template upgrades**: `pnpm --filter @forgeflow/api template:upgrade <slug>` re-renders the
  current template into an existing repository as one commit and records the new version afterwards;
  it refuses repositories with commits not made by ForgeFlow unless `--force`.
- **Sync** (`POST /api/services/:id/environments/:env/sync`) patches the Application with a sync
  operation built by code, then waits like a deploy.
- **Environment status** (pure function, `apps/api/src/gitops/status.ts`): `healthy`, `degraded`,
  `drifted` (OutOfSync at the current gitops head with no sync running), `failed` (Degraded/Missing,
  failed sync, no ready replicas, image pull or crash loops, desired 0) or `unknown` (cluster
  unreachable; a good status is never overwritten). The worker's reconciler writes it every
  `RECONCILE_INTERVAL_MS`.

### Environments

| Environment | Namespace              | Changes                                                  |
| :---------- | :--------------------- | :------------------------------------------------------- |
| development | `forgeflow-dev`        | direct                                                   |
| staging     | `forgeflow-staging`    | direct                                                   |
| production  | `forgeflow-production` | approval required; commit must have succeeded in staging |

Environment rows are created on first use. NodePorts come from one pool (30080–30119) shared by all
environments and are released on undeploy.

### Approval state machine

```mermaid
stateDiagram-v2
    [*] --> pending_approval: production change requested
    [*] --> queued: development / staging change
    pending_approval --> queued: admin approves (workflow enqueued in the same transaction)
    pending_approval --> rejected: admin rejects (reason required)
    pending_approval --> cancelled: requester withdraws
    queued --> in_progress
    queued --> cancelled
    in_progress --> succeeded
    in_progress --> failed
    in_progress --> cancelled
    succeeded --> rolled_back
    rejected --> [*]
```

- `deployments.action` is `deploy`, `rollback` or `undeploy`; all three go through this machine.
- A partial unique index allows one `pending_approval`/`queued`/`in_progress` change per
  environment, so an open request blocks other changes (including Sync) for that environment only.
- The `approvals` row records requester, decider, decision and reason; decisions use
  compare-and-set on `decision = 'pending'`, so a second approval gets 409 and never a second
  workflow. `APPROVAL_DISTINCT_APPROVER=true` forbids self-approval.

### Observability data path

```mermaid
flowchart LR
    svc["Service pod (template 1.2.0)\n/metrics"] -->|scrape every 15 s| prom["Prometheus v3.16.0\nforgeflow-monitoring\n127.0.0.1:30120"]
    prom -->|fixed PromQL over HTTP| api["API\n/api/services/:id/environments/:env/metrics\n/api/observability/summary"]
    rec["Worker reconciler\n(restarts, replicas)"] --> db[(PostgreSQL)]
    db --> api
    api --> ui["Observability page"]
```

- Pods opt in with `prometheus.io/scrape|port|path` annotations (chart 0.3.0, enabled for template
  1.2.0+). Prometheus discovers pods only in the three environment namespaces.
- The API never accepts PromQL; label values are validated. Unreachable or empty Prometheus gives
  `available: false` and a reason. Restarts and replicas come from the worker's Kubernetes
  observations, not from Prometheus.

### Integration checks

`GET /api/integrations/status` (Settings page): GitHub and Prometheus are checked by the API. Argo
CD (pods, ApplicationSet, Applications) and GHCR (pull credentials accepted for a deployed image)
need credentials only the worker has, so the worker checks them every minute (GHCR every five
minutes) and writes `system_checks`; the API reports results older than five minutes as unknown.

### Trust boundaries

```mermaid
flowchart TB
    subgraph host["Developer machine (127.0.0.1 only)"]
      web[Web UI :5173] --> api[API :4000\nno cluster credentials]
      api --> db[(PostgreSQL)]
      worker[Worker\nrestricted kubeconfig\nGitHub App 1 key\nGHCR pull token] --> db
      api -->|HTTP, fixed queries| prom[Prometheus :30120]
    end
    worker -->|commits| gitops[(forgeflow-gitops)]
    worker -->|namespaced Roles| k8s[kind cluster]
    argo[Argo CD core\nGitHub App 2: read-only] -->|reads| gitops
    argo -->|AppProject: 3 namespaces,\nno cluster-scoped, no Secrets| k8s
```

- **API**: HTTP, RBAC, validation, webhooks, database. No `kubectl`/`helm`, no cluster credentials.
- **Worker**: the only process with the restricted kubeconfig (Roles in the three environment
  namespaces and `argocd`), the scaffolding GitHub App key and the GHCR pull token. All
  `kubectl`/`helm` calls go through the allowlist in `apps/api/src/k8s/exec.ts` without a shell.
- **Argo CD**: applies only what is in Git, within the AppProject. Its own GitHub App can only read
  the gitops repository.
- Secrets never go in Git; the worker creates them in the target namespace via stdin.

### CI & cluster reconcilers

- **CI sync**: polls GitHub Actions runs and jobs so `ci_runs` stays current without webhooks.
- **Cluster reconciler** (`RECONCILE_INTERVAL_MS`): reads Applications in `argocd` and workloads per
  namespace, and writes `environments.status`, the `argocd_*` columns, `observed_*`,
  `observed_restarts` and `last_observed_*`.
