# ForgeFlow: resume description

Every number below is measured, comes from [`results.md`](results.md) (generated from
ForgeFlow's own database by `pnpm --filter @forgeflow/api report:results`) or the
[recorded demo](demo-recording.md), and is quoted with its sample size where it is small. Before
reusing a number, re-run the report: it changes as more runs are recorded.

## One line

ForgeFlow: a self-built Internal Developer Platform that turns a form into a GitHub repository with
CI, a published container image and a GitOps deployment to Kubernetes, with approvals for
production and Prometheus observability.

## Resume bullets

- Built ForgeFlow, an Internal Developer Platform (TypeScript, React, Express, PostgreSQL) that
  scaffolds a microservice from a template into a new GitHub repository with GitHub Actions CI
  that publishes its image to GHCR; the scaffold step takes a median of 14.3 s (6 services).
- Designed GitOps deployments: each deploy renders Helm manifests, commits them to a GitOps
  repository and waits for Argo CD to sync, then verifies the image, readiness and HTTP health;
  median 57 s and p90 116 s per successful deploy (10 deploys).
- Added development, staging and production environments with a promotion gate (production only
  accepts commits that succeeded in staging) and an approval workflow for every production change,
  enforced with compare-and-set transitions so one request can never start two deployments.
- Made failures visible: drift and failed Argo CD syncs surface with their cause, and a
  crash-looping release fails the deploy within about a minute of its pods failing (3 min 6 s
  end-to-end in the recorded demo) instead of after a 10-minute timeout, while the previous version
  keeps serving.
- Added Prometheus observability: generated services expose request and latency metrics labelled
  by route template; the platform queries Prometheus only with fixed, validated query templates
  and shows only data that was actually collected.
- Kept credentials least-privilege: only the background worker holds a namespaced Kubernetes
  identity and registry token, Argo CD reads Git through a separate read-only GitHub App, and no
  secret is ever written to Git; covered by 223 API tests, a Kubernetes RBAC verification script
  and an end-to-end browser check with zero console errors.

## Facts to keep straight in interviews

- It is a single-developer, local project: one kind cluster on a laptop, single-user mode with no
  sign-in (by design), no production traffic. Don't present it as a hosted product or as used by
  a team.
- Sample sizes are small (6 scaffolds, 10 successful GitOps deploys, 14 CI runs). The 14 recorded
  CI runs all succeeded; that says the generated template's pipeline is stable on these runs, not
  that it catches every bug. The demo shows a start-command typo passing CI, which is exactly why
  ForgeFlow verifies health after deploying.
- Over all recorded workflows, 30 of 36 deploys succeeded; the failures include development
  mistakes while building the platform and one intentional broken release in the demo.
- There is no "before ForgeFlow" baseline, so don't claim percentage improvements.
