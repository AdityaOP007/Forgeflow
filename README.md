

https://github.com/user-attachments/assets/35916034-283c-4555-a340-b4c61e192bdd

# ForgeFlow

ForgeFlow is an Internal Developer Platform (IDP) web portal that empowers engineering teams to scaffold, manage, and monitor microservices from standardized templates. It automates repository provisioning, CI/CD pipeline generation, deployment, and service monitoring through a single unified interface.

## Current Status

> **Wrap-up**: a recorded end-to-end demo ([`docs/demo-recording.md`](docs/demo-recording.md), with an 85 s captioned video), measured results from ForgeFlow's own database ([`docs/results.md`](docs/results.md), regenerate with `pnpm --filter @forgeflow/api report:results`), and a resume description using only those numbers ([`docs/resume.md`](docs/resume.md)).
>
> **Phase 4F (Web, docs & demo)**: service pages show development, staging and production cards (Argo CD sync and health, drift, version, replicas, restarts, application link, Deploy/Sync/Undeploy); an **Approvals** page (approve with a comment, reject with a required reason, withdraw); **Observability** charts; **Settings** with live integration checks (GitHub, GHCR, Argo CD, Prometheus) and an environments overview; the dashboard shows pending approvals and environments by status. See [`docs/demo.md`](docs/demo.md).
>
> **Phase 4E (Observability)**: template `python-fastapi@1.2.0` serves Prometheus `/metrics` (`http_requests_total{method,route,status}`, `http_request_duration_seconds{method,route}`; route = matched route template, `/metrics` and `/health*` excluded). `pnpm k8s:monitoring` installs one Prometheus v3.16.0 (24h retention, emptyDir) in `forgeflow-monitoring` on `http://127.0.0.1:30120`, scraping annotated pods in the three environment namespaces. The API reads it over HTTP with fixed query templates only: `GET /api/services/:id/environments/:env/metrics?range=1h|6h|24h` and `GET /api/observability/summary` (unreachable or empty Prometheus returns `available: false` with a reason, never a 500). `pnpm obs:traffic http://127.0.0.1:<port> [count]` sends sample traffic.
>
> **Phase 4D (Environments & Approvals)**: development, staging and production environments (namespaces `forgeflow-dev`, `forgeflow-staging`, `forgeflow-production`, each on its own NodePort from 30080-30119). Every production change (deploy, rollback, undeploy) becomes a `pending_approval` request that an admin approves (`POST /api/deployments/:id/approve`) or rejects with a reason (`POST /api/deployments/:id/reject`); the requester can withdraw it (`POST /api/deployments/:id/cancel`); `GET /api/approvals?status=` lists requests. Promotion gate: a production deploy needs the same commit to have succeeded in staging (`409 NOT_PROMOTED`). `APPROVAL_DISTINCT_APPROVER=true` forbids self-approval (`403 SELF_APPROVAL_NOT_ALLOWED`); it defaults to `false` in local single-user mode.
>
> **Phase 3 (CI/CD Integration, GHCR Publishing & Local Kubernetes Deployments)**: GitHub Actions CI & `Publish Image` sync, hardened GitHub webhook receiver (`POST /api/webhooks/github`), kind Kubernetes cluster management (`forgeflow-dev`), Helm v4 chart deployments, zero-downtime-style rollbacks, undeploy cleanup, and background cluster/CI reconcilers.
>
> **Phase 2 (Service Scaffolding, Workflow Engine & GitHub App Integration)**: Asynchronous workflow queue and worker, template rendering engine (`python-fastapi`), GitHub App integration (`createRepository` + Git Data API commit), 5-step service scaffolding wizard, real-time workflow progress and log streaming, and retry/cancellation controls.
>
> **Phase 1 (Foundation and Service Catalog)**: PostgreSQL persistence with Drizzle ORM, local admin mode with server-side RBAC (`admin`, `developer`, `viewer`), service catalog CRUD, architecture templates, dashboard overview, and comprehensive API testing.
>
> **Note on Authentication**: ForgeFlow has no sign-in, by design. The platform runs in **local single-user mode** as a single built-in local admin user (`admin@forgeflow.local`, role: `admin`), meaning anyone who can reach `127.0.0.1:4000` is an admin. The `phase-4a-clerk` and `phase-1-clerk` git tags hold an earlier Clerk experiment; it is not part of the project.

---

## Prerequisites

- **Node.js**: v20+ (`node -v`)
- **pnpm**: v9+ (`pnpm -v`)
- **Docker**: For local PostgreSQL database and kind nodes (`docker -v` and `docker compose version`)
- **Git**: Version control (`git --version`)
- **kind** (Kubernetes in Docker, Phase 3): `brew install kind` or `go install sigs.k8s.io/kind@latest`
- **kubectl** (Phase 3): `brew install kubectl` or `curl -LO "https://dl.k8s.io/release/$(curl -L -s https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl" && sudo install kubectl /usr/local/bin/kubectl`
- **helm** v3/v4 (Phase 3): `brew install helm` or `curl https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash`

---

## Quick Start & Running Locally

Get the complete ForgeFlow platform running with a single command:

### 1. Clone the Repository

```bash
git clone <repository-url>
cd Forgeflow
```

### 2. Copy Environment Files

```bash
# Root monorepo environment
cp .env.example .env

# API service environment
cp apps/api/.env.example apps/api/.env

# Web client environment
cp apps/web/.env.example apps/web/.env
```

> **Environment Precedence**: Process environment variables take precedence over `apps/api/.env` in both the API (`apps/api/src/index.ts`) and the worker (`apps/api/src/worker/index.ts`), because `dotenv.config` is called without `override: true`. This allows operators, CI pipelines, and test runs to override settings (such as `DEPLOY_TIMEOUT_SECONDS`, `RECONCILE_INTERVAL_MS`, `GITHUB_WEBHOOK_SECRET`, or credentials) per process without modifying `apps/api/.env`.

### 3. Install Dependencies

```bash
pnpm install
```

### 4. Start Development (`pnpm dev`)

```bash
pnpm dev
```

`pnpm dev` automatically performs all required setup steps in order:

1. **Predev Step**: Verifies Docker is running and starts PostgreSQL (`docker compose up -d --wait postgres`).
2. **Migrations & Seed**: Runs schema migrations (`pnpm db:migrate`) and seeds reference service templates (`pnpm db:seed`).
3. **Application Servers**: Starts the backend API (`http://127.0.0.1:4000`), the background workflow worker (`dev:worker`), and the Vite web portal (`http://localhost:5173`) in parallel.
4. **Browser Launch**: Automatically opens your browser directly to `/dashboard`.

> **Note on Individual Scripts**:
> You can still run individual lifecycle commands as needed:
>
> - `pnpm db:migrate` — Run pending database migrations
> - `pnpm db:seed` — Idempotently seed reference templates
> - `pnpm --filter @forgeflow/api dev` — Run API server only
> - `pnpm --filter @forgeflow/api dev:worker` — Run background workflow worker only
> - `pnpm --filter @forgeflow/web dev` — Run Web portal only
> - `pnpm --filter @forgeflow/api github:check` — Verify GitHub App configuration and installation permissions
> - `pnpm --filter @forgeflow/api github:smoke` — Run end-to-end GitHub App repository create/commit/delete smoke test
> - `pnpm --filter @forgeflow/api verify:template` — Render and test `templates/fastapi-service` inside `python:3.12-slim` and Docker Compose

### 5. Phase 2 GitHub App Setup & Environment Variables

To enable real GitHub repository scaffolding (`POST /api/services/scaffold` and the 5-step Create Service wizard):

1. Follow [`docs/github-app-setup.md`](docs/github-app-setup.md) to create a GitHub App, install it on your organization, and save the `.pem` private key under `./secrets/` (gitignored).
2. Configure the Phase 2 variables in `apps/api/.env`:

```bash
GITHUB_APP_ID=<your-app-id>
GITHUB_APP_INSTALLATION_ID=<your-installation-id>
GITHUB_APP_PRIVATE_KEY_PATH=./secrets/github-app.pem
GITHUB_ORG=<your-github-org-login>
WORKER_POLL_MS=1000
```

3. Verify connectivity with `pnpm --filter @forgeflow/api github:check`.

### 6. Phase 3 Local Kubernetes, GHCR & Optional Webhooks

1. **Bootstrap the local `kind-forgeflow` cluster & restricted worker kubeconfig**:

```bash
pnpm k8s:doctor        # Verify docker, kind, kubectl, helm, and port availability
pnpm k8s:up            # Create kind-forgeflow cluster, the three environment namespaces, worker RBAC, and secrets/worker-kubeconfig.yaml
pnpm k8s:verify-rbac   # Confirm the worker's permissions per namespace and denial everywhere else
pnpm k8s:down          # Tear down kind-forgeflow when finished
```

2. **Configure GHCR Pull Token & Kubernetes Env in `apps/api/.env`** (see [`docs/ghcr-setup.md`](docs/ghcr-setup.md)):

```bash
GHCR_PULL_USERNAME=<github-username>
GHCR_PULL_TOKEN=<classic-pat-with-read-packages>
KUBECONFIG_WORKER_PATH=./secrets/worker-kubeconfig.yaml
DEPLOY_TIMEOUT_SECONDS=600       # Phase 4: max wait for Argo CD to sync (and to delete on undeploy)
RECONCILE_INTERVAL_MS=15000
GITOPS_REPO_NAME=forgeflow-gitops  # Phase 4 (default shown)
ARGOCD_NAMESPACE=argocd            # Phase 4 (default shown)
SYNC_POLL_INTERVAL_MS=5000         # Phase 4: Application poll interval (default shown)
APPROVAL_DISTINCT_APPROVER=false   # Phase 4D: true forbids approving your own production request
PROMETHEUS_URL=http://127.0.0.1:30120  # Phase 4E: Prometheus installed by pnpm k8s:monitoring (default shown)
```

> **Phase 4 (GitOps):** a deploy renders manifests with `helm template` and commits them to
> `forgeflow-gitops` at `services/<slug>/<env>/`; Argo CD applies them. The worker picks the
> namespace from the environment (`forgeflow-dev`, `forgeflow-staging`, `forgeflow-production`),
> so `K8S_NAMESPACE` is no longer used. On a slow network the first deploy of a fresh cluster can
> exceed 600s (Argo CD retry back-off plus image pulls): raise `DEPLOY_TIMEOUT_SECONDS`, or retry
> the failed workflow, which resumes at the wait step without a second commit.

3. **Optional GitHub Webhooks** (see [`docs/webhooks-local.md`](docs/webhooks-local.md)):
   Set `GITHUB_WEBHOOK_SECRET` in `apps/api/.env` to receive `workflow_run` / `workflow_job` events at `POST /api/webhooks/github` (or rely on the background CI sync reconciler and manual **Sync CI** button).

4. **Full Local Dev Flow**:
   - Run `pnpm dev` to start Postgres, run migrations/seeds, and launch API (`127.0.0.1:4000`), worker, and Web UI (`localhost:5173`).
   - Scaffold a service with template `python-fastapi` (`1.2.0` exposes `/metrics`), wait for GitHub Actions `CI` and `Publish Image` to succeed, then deploy from the service's **Deployments** tab (applications are exposed on `http://127.0.0.1:30080`–`30119`).

### 7. Phase 4 Setup: GitOps, Environments, Approvals & Observability

**Machine:** Docker with about **2 GB of RAM free for the kind node** (measured about 1.7 GB with
Argo CD, Prometheus and three environments of two services running), plus the API, worker, web dev
server and a browser. Ports used on `127.0.0.1` only: `4000` (API), `5173` (web), `5432`
(Postgres), `30080`–`30119` (applications, unique across environments), `30120` (Prometheus).

1. **GitOps repository and the second GitHub App** (details in [`docs/gitops-setup.md`](docs/gitops-setup.md)):

```bash
pnpm gitops:bootstrap   # private forgeflow-aditya/forgeflow-gitops
# Create the read-only GitHub App "forgeflow-argocd" (Contents: read-only), install it ONLY on
# forgeflow-gitops, save its key in ./secrets/argocd-app.pem and set in apps/api/.env:
#   ARGOCD_GITHUB_APP_ID, ARGOCD_GITHUB_APP_INSTALLATION_ID, ARGOCD_GITHUB_APP_PRIVATE_KEY_PATH
```

2. **Argo CD (core mode, pinned) and monitoring:**

```bash
pnpm gitops:install     # Argo CD core into the argocd namespace
pnpm gitops:connect     # repository Secret for forgeflow-gitops (GitHub App 2, read-only)
pnpm gitops:apply       # AppProject "forgeflow" + ApplicationSet "forgeflow-services"
pnpm k8s:monitoring     # Prometheus v3.16.0 in forgeflow-monitoring on 127.0.0.1:30120
```

3. **Start ForgeFlow** with `pnpm dev`, open **Settings** and check that GitHub App, GHCR image
   pulls, Argo CD and Prometheus are **Connected**.

4. **The complete local flow** (step by step in [`docs/demo.md`](docs/demo.md)): create a service →
   CI publishes an image → deploy to development → deploy to staging → request production (needs an
   approval on the **Approvals** page; only commits that succeeded in staging are accepted) →
   send traffic with `pnpm obs:traffic http://127.0.0.1:<port>` → watch the **Observability** page →
   break it (scale to 0, or a forbidden manifest) and recover with **Sync** or a revert.

Operations: [`docs/runbooks/argocd-stuck.md`](docs/runbooks/argocd-stuck.md),
[`docs/runbooks/gitops-repo-recovery.md`](docs/runbooks/gitops-repo-recovery.md),
[`docs/runbooks/rotate-credentials.md`](docs/runbooks/rotate-credentials.md),
[`docs/runbooks/cluster-reset.md`](docs/runbooks/cluster-reset.md),
[`docs/runbooks/deploy-stuck.md`](docs/runbooks/deploy-stuck.md). Design:
[`docs/architecture.md`](docs/architecture.md), [`docs/threat-model.md`](docs/threat-model.md).

---

## Monorepo Architecture

```text
forgeflow/
|-- apps/
|   |-- web/                 # React 18 + Vite + Tailwind CSS + TanStack Query
|   `-- api/                 # Express + TypeScript + Drizzle ORM + Local Auth
|-- packages/
|   |-- shared-types/        # Shared Zod validation schemas & TypeScript contracts
|   `-- ui/                  # Reusable UI component library (Phase 1+)
|-- templates/
|   |-- node-service/        # Node.js Express service template
|   `-- fastapi-service/     # Python FastAPI service template
|-- infrastructure/
|   |-- docker/              # Docker assets
|   |-- kubernetes/          # Kubernetes manifests (Phase 2+)
|   |-- helm/                # Helm charts (Phase 2+)
|   `-- terraform/           # Terraform modules (Phase 2+)
|-- .github/workflows/
|   `-- ci.yml               # GitHub Actions CI workflow (lint, prettier, typecheck, test, build)
|-- docs/
|   |-- architecture.md      # Detailed system architecture & schema documentation
|   |-- threat-model.md      # Security threat model & mitigation strategies
|   `-- runbooks/            # Operational runbooks
|-- docker-compose.yml       # Local PostgreSQL database services
|-- package.json             # Root monorepo workspace configuration
|-- pnpm-workspace.yaml      # pnpm workspace definition
`-- README.md                # Project documentation
```

---

## Local Development Mode & Role Testing

In local development mode:

- The application runs as a single built-in local admin user (`name: "Local Admin"`, `email: "admin@forgeflow.local"`, `role: "admin"`).
- Incoming `Authorization` headers are ignored.
- The API explicitly binds to `127.0.0.1` and fails immediately if `NODE_ENV === 'production'`.
- The database schema retains the `clerk_id` column (`users.clerk_id = 'local-admin'`) as the identifier of the built-in local user (`local-admin`); the column name is historical.
- There is **no client-side role switcher** in the UI. If a developer wants to test `viewer` or `developer` permissions, they can change the role in the database directly:

```sql
-- Switch local user to viewer
UPDATE users SET role = 'viewer' WHERE clerk_id = 'local-admin';

-- Restore local user to admin
UPDATE users SET role = 'admin' WHERE clerk_id = 'local-admin';
```

---

## Verification & Testing

Run the full verification suite across all workspaces:

```bash
# Code quality and formatting checks
pnpm lint

# Strict TypeScript type-checking across all workspaces
pnpm typecheck

# Automated test suite (Vitest + Supertest against forgeflow_test)
pnpm test

# Production build across packages and applications
pnpm build
```
