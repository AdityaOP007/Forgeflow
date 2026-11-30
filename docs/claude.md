ForgeFlow: working notes for Claude Code

ForgeFlow is an Internal Developer Platform: a web portal where a developer creates a service from a template, and ForgeFlow generates the GitHub repo, runs CI, publishes an image, deploys it to Kubernetes and shows its health. Stack: pnpm monorepo (apps/web React + Vite, apps/api Express + Drizzle + PostgreSQL, a separate worker process, packages/shared-types), GitHub Apps, GHCR, kind, Helm (render only), Argo CD.

Where things stand (2026-11-30)
Phases 0 to 3 are finished and tagged: phase-1, phase-2, phase-3.
Phase 4 (plan: docs/Phase 4.md) is implemented: 4B GitOps setup, 4C GitOps deploy pipeline, 4D staging/production with approvals and the promotion gate, 4E Prometheus observability (template 1.2.0), 4F web pages (environment cards, Approvals, Observability, Settings), docs, runbooks and docs/demo.md.
4A (Clerk auth) was built, then deliberately reverted: tag phase-4a-clerk keeps it.
Next (final step): bring back real authentication from tag phase-4a-clerk, then turn APPROVAL_DISTINCT_APPROVER on.
Check git status and git log --oneline -10 first. Several Phase 4 commits may not be pushed yet. The remote may be HTTPS; the owner pushes (SSH: git@github.com:AdityaOP007/Forgeflow.git).
Decisions that must hold
NO authentication until the whole project is finished. Local single-user mode: every request is the built-in admin (clerk_id 'local-admin'); the API refuses NODE_ENV=production and listens on 127.0.0.1 only. Real auth comes back at the very end from tag phase-4a-clerk.
GitHub organization: forgeflow-aditya. App 1 (scaffolding: repos, commits, Actions status). App 2 (read-only Contents, installed only on forgeflow-gitops) is used only by Argo CD.
Images: ghcr.io/forgeflow-aditya/<service>:<full commit sha>, published by the generated repo's CI. The cluster pulls with a classic token (read:packages only): GHCR_PULL_USERNAME / GHCR_PULL_TOKEN in apps/api/.env (about 90 day expiry).
Cluster: kind cluster "forgeflow". Only the WORKER holds a restricted kubeconfig (secrets/worker-kubeconfig.yaml). The API process never runs kubectl or helm. All kubectl/helm calls go through the allowlist wrapper (apps/api/src/k8s/exec.ts), with no shell.
GitOps: Argo CD in core mode. Rendered manifests live in the gitops repo at services/<slug>/<environment>/. The AppProject forbids Secret kinds and cluster-scoped resources. Secrets are created by the worker, never in Git. selfHeal MUST stay false so drift is visible.
Baseline tests to keep green: 218 API tests, 15 shared-types tests. Node 22.
Rules for every task
One checkpoint at a time. Stop after it and show raw command output as evidence. Never claim something passed unless you ran it.
Never print or open: any .pem file, .env contents, tokens, kubeconfigs, Kubernetes Secret values, the Argo CD repository secret, database passwords.
Pin exact versions of dependencies, images and release manifests, from official documentation.
Real data only. Fakes (FakeGitHubClient, FakeK8sRunner) live in test utilities only. Do not hand-edit database rows to fake state.
Strict TypeScript; Zod schemas in packages/shared-types; camelCase responses; error shape { error: { code, message, details? } }.
Before finishing a checkpoint run: pnpm lint, pnpm typecheck, pnpm test, pnpm build, git status --short, and git ls-files | grep -iE ".env$|\.pem$|secrets/|kubeconfig" (must print nothing). Commit locally; the owner pushes.
Useful commands

pnpm dev (Postgres, migrate, seed, API, worker, web) | pnpm k8s:doctor / k8s:up / k8s:verify-rbac / k8s:down / k8s:monitoring | pnpm obs:traffic <url> | pnpm gitops:install / bootstrap / connect / apply | pnpm --filter @forgeflow/api verify:template / github:check / github:smoke

Docs

README.md, docs/architecture.md, docs/threat-model.md, docs/runbooks/, docs/ghcr-setup.md, docs/github-app-setup.md, docs/gitops-setup.md, docs/webhooks-local.md
