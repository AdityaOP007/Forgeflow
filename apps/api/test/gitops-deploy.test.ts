import request from 'supertest';
import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { db } from '../src/db/client.js';
import {
  ciRuns,
  deployments,
  environments,
  services,
  workflowLogs,
  workflowRuns,
} from '../src/db/schema.js';
import { createWorker } from '../src/worker/index.js';
import { reconcileEnvironments } from '../src/k8s/reconciler.js';
import { assertManifestsSafe, RenderValidationError } from '../src/k8s/helm.js';
import { writeGitopsFiles } from '../src/gitops/repo.js';
import { buildSyncPatch, type ArgoAppSummary } from '../src/gitops/argo.js';
import { computeEnvironmentStatus, type EnvironmentStatusInput } from '../src/gitops/status.js';
import { GitHubError } from '../src/github/types.js';
import { FakeGitHubClient } from './fakes/fake-github-client.js';
import { createGitopsHarness, TEST_GHCR_TOKEN } from './fakes/gitops-harness.js';
import { cleanTables, seedUsers, testAuthVerifier, testUsers } from './setup.js';

const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const IMAGE1 = `ghcr.io/forgeflow-test-org/orders-api:${SHA1}`;
const IMAGE2 = `ghcr.io/forgeflow-test-org/orders-api:${SHA2}`;
const DIR = 'services/orders-api/development';
const APP = 'orders-api-development';

function assertNoSecrets(text: string, extra: string[] = []): void {
  expect(text).not.toContain(TEST_GHCR_TOKEN);
  expect(text).not.toMatch(/ghp_[A-Za-z0-9_]{10,}/);
  expect(text).not.toMatch(/ghs_[A-Za-z0-9_]{10,}/);
  expect(text).not.toMatch(/BEGIN.*PRIVATE KEY/);
  expect(text).not.toContain('.dockerconfigjson');
  for (const s of extra) if (s) expect(text).not.toContain(s);
}

function makeGitHub(): FakeGitHubClient {
  const gh = new FakeGitHubClient({ org: 'forgeflow-test-org' });
  void gh.createRepository({ name: 'orders-api' });
  const runs = [SHA1, SHA2].map((sha, i) => ({
    id: 1001 + i,
    runAttempt: 1,
    headSha: sha,
    headBranch: 'main',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    htmlUrl: `https://github.com/forgeflow-test-org/orders-api/actions/runs/${1001 + i}`,
    runStartedAt: '2026-11-27T08:00:00Z',
    updatedAt: '2026-11-27T08:02:00Z',
  }));
  gh.setWorkflowRuns('orders-api', runs);
  for (const r of runs) {
    gh.setWorkflowJobs('orders-api', r.id, [
      {
        id: r.id,
        name: 'Publish Image',
        status: 'completed',
        conclusion: 'success',
        startedAt: null,
        completedAt: null,
        htmlUrl: null,
      },
    ]);
  }
  return gh;
}

async function seedService() {
  const [svc] = await db
    .insert(services)
    .values({
      name: 'orders-api',
      slug: 'orders-api',
      owner_id: testUsers.devOwner.id,
      repository_url: 'https://github.com/forgeflow-test-org/orders-api',
      provisioning_status: 'ready',
      template_version: '1.1.0',
    })
    .returning();
  for (const [i, sha] of [SHA1, SHA2].entries()) {
    await db.insert(ciRuns).values({
      service_id: svc.id,
      github_run_id: 1001 + i,
      run_attempt: 1,
      head_sha: sha,
      head_branch: 'main',
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      jobs: [
        {
          id: 1001 + i,
          name: 'Publish Image',
          status: 'completed',
          conclusion: 'success',
          startedAt: null,
          completedAt: null,
          htmlUrl: null,
        },
      ],
      completed_at: new Date(Date.now() + i * 1000),
    });
  }
  return svc;
}

async function setup(opts: Parameters<typeof createGitopsHarness>[1] = {}) {
  const svc = await seedService();
  const gh = makeGitHub();
  const h = createGitopsHarness(gh, opts);
  const app = createApp({ auth: testAuthVerifier });
  const worker = createWorker({
    workerId: `worker-${Math.random()}`,
    stepResolver: h.stepResolver,
  });
  const deploy = async (commitSha: string) => {
    const res = await request(app)
      .post(`/api/services/${svc.id}/deployments`)
      .set('Authorization', 'Bearer dev-owner-token')
      .send({ environment: 'development', commitSha });
    if (res.status === 202) expect(await worker.pollOnce()).toBe(true);
    return res;
  };
  const getEnv = async () =>
    (await db.select().from(environments).where(eq(environments.service_id, svc.id)))[0];
  const getDep = async (id: string) =>
    (await db.select().from(deployments).where(eq(deployments.id, id)))[0];
  const getRun = async (id: string) =>
    (await db.select().from(workflowRuns).where(eq(workflowRuns.id, id)))[0];
  return { svc, gh, h, app, worker, deploy, getEnv, getDep, getRun };
}

describe('GitOps deploy pipeline — Checkpoint 4C', () => {
  beforeEach(async () => {
    await cleanTables();
    await seedUsers();
  });

  it('happy path: one gitops commit with manifests.yaml + config.json, trailers, Synced/Healthy, image = CI commit', async () => {
    const t = await setup();
    const res = await t.deploy(SHA1);
    expect(res.status).toBe(202);

    const run = await t.getRun(res.body.workflowId);
    expect(run.status).toBe('succeeded');
    const dep = await t.getDep(res.body.deploymentId);
    expect(dep.status).toBe('succeeded');

    const commits = t.gh.branchCommits('forgeflow-gitops');
    const deployCommit = commits.at(-1)!;
    expect(deployCommit.sha).toBe(dep.gitops_commit_sha);
    expect(deployCommit.message).toBe(
      `deploy orders-api/development ${SHA1.slice(0, 7)}\n\nForgeFlow-Workflow: ${run.id}\nForgeFlow-Commit: ${SHA1}\n`
    );
    const files = [...deployCommit.files.keys()].filter((p) => p.startsWith('services/')).sort();
    expect(files).toEqual([`${DIR}/config.json`, `${DIR}/manifests.yaml`]);
    expect(JSON.parse(deployCommit.files.get(`${DIR}/config.json`)!)).toEqual({
      service: 'orders-api',
      environment: 'development',
      namespace: 'forgeflow-dev',
      nodePort: 30080,
    });
    const manifests = deployCommit.files.get(`${DIR}/manifests.yaml`)!;
    expect(manifests).toContain(`image: "${IMAGE1}"`);
    expect(manifests).toContain('forgeflow.io/environment: development');
    expect(manifests).toContain(`forgeflow.io/commit-sha: "${SHA1}"`);
    expect(manifests).not.toMatch(/^kind:\s*Secret/m);

    expect(t.h.cluster.deployment('forgeflow-dev', 'orders-api')?.image).toBe(IMAGE1);
    const env = await t.getEnv();
    expect(env.status).toBe('healthy');
    expect(env.gitops_revision).toBe(dep.gitops_commit_sha);
    expect(env.argocd_sync_status).toBe('Synced');
    expect(env.argocd_health_status).toBe('Healthy');
    expect(env.deployed_image).toBe(IMAGE1);

    const steps = (
      await db.query.workflowSteps.findMany({
        where: (s, { eq: e }) => e(s.workflow_run_id, run.id),
        orderBy: (s, { asc }) => asc(s.position),
      })
    ).map((s) => `${s.key}:${s.status}`);
    expect(steps).toEqual([
      'preflight:succeeded',
      'prepare:succeeded',
      'render:succeeded',
      'commit:succeeded',
      'sync_wait:succeeded',
      'verify:succeeded',
    ]);

    // Secrets were created in the TARGET namespace only, never in Git.
    expect(t.h.cluster.secretNames('forgeflow-dev')).toEqual([
      'orders-api-db-secret',
      'orders-api-ghcr-pull',
    ]);
    const dbPassword = (
      t.h.cluster.secrets.get('forgeflow-dev')!.get('orders-api-db-secret') as {
        stringData: { POSTGRES_PASSWORD: string };
      }
    ).stringData.POSTGRES_PASSWORD;
    for (const c of commits) {
      for (const content of c.files.values()) assertNoSecrets(content, [dbPassword]);
    }
  });

  it('idempotent commit: identical content makes no commit and reuses the last commit for the path, even after unrelated commits', async () => {
    const gh = new FakeGitHubClient({ org: 'forgeflow-test-org' });
    await gh.createRepository({ name: 'forgeflow-gitops' });
    const files = {
      [`${DIR}/manifests.yaml`]: 'kind: Deployment\n',
      [`${DIR}/config.json`]: '{}\n',
    };
    const first = await writeGitopsFiles({
      gh,
      repo: 'forgeflow-gitops',
      branch: 'main',
      dir: DIR,
      files,
      message: 'deploy',
    });
    expect(first.committed).toBe(true);

    // Unrelated commit to another service moves HEAD.
    const head = await gh.getHeadCommit('forgeflow-gitops', 'main');
    await gh.commitChanges({
      repo: 'forgeflow-gitops',
      branch: 'main',
      base: head,
      message: 'other service',
      changes: [{ path: 'services/other/development/config.json', content: '{}\n' }],
    });

    const commitsBefore = gh.branchCommits('forgeflow-gitops').length;
    const second = await writeGitopsFiles({
      gh,
      repo: 'forgeflow-gitops',
      branch: 'main',
      dir: DIR,
      files,
      message: 'deploy',
    });
    expect(second.committed).toBe(false);
    expect(second.sha).toBe(first.sha);
    expect(gh.branchCommits('forgeflow-gitops')).toHaveLength(commitsBefore);

    // A stray extra file in the directory is removed by the next write.
    const h2 = await gh.getHeadCommit('forgeflow-gitops', 'main');
    await gh.commitChanges({
      repo: 'forgeflow-gitops',
      branch: 'main',
      base: h2,
      message: 'stray',
      changes: [{ path: `${DIR}/stray.yaml`, content: 'x\n' }],
    });
    const third = await writeGitopsFiles({
      gh,
      repo: 'forgeflow-gitops',
      branch: 'main',
      dir: DIR,
      files,
      message: 'deploy',
    });
    expect(third.committed).toBe(true);
    expect(
      [...gh.headFiles('forgeflow-gitops').keys()].filter((p) => p.startsWith(DIR)).sort()
    ).toEqual([`${DIR}/config.json`, `${DIR}/manifests.yaml`]);
  });

  it('Git conflict then retry: refetches and succeeds within 3 retries; a 4th conflict fails the deploy', async () => {
    const t = await setup();
    t.gh.setConflictOnNextCommits(2);
    const ok = await t.deploy(SHA1);
    expect((await t.getDep(ok.body.deploymentId)).status).toBe('succeeded');
    expect(t.gh.commitChangesCalls).toHaveLength(3);
    const warnLogs = await db
      .select()
      .from(workflowLogs)
      .where(eq(workflowLogs.workflow_run_id, ok.body.workflowId));
    expect(warnLogs.filter((l) => l.message.includes('GitOps branch moved'))).toHaveLength(2);
    // Our commit is a fast-forward of the unrelated pushes (none were overwritten).
    expect(
      t.gh.branchCommits('forgeflow-gitops').filter((c) => c.message === 'unrelated push')
    ).toHaveLength(2);

    t.gh.setConflictOnNextCommits(4);
    const failed = await t.deploy(SHA2);
    const dep = await t.getDep(failed.body.deploymentId);
    expect(dep.status).toBe('failed');
    expect(dep.error_summary).toContain('not a fast-forward');
  });

  it('Argo CD sync that is being retried (real 3.x behaviour) fails the deploy fast and shows failed with the message', async () => {
    const t = await setup({ timeoutSeconds: 600 });
    t.h.cluster.setBehavior(APP, 'retrying');
    const r = await t.deploy(SHA1);
    const d = await t.getDep(r.body.deploymentId);
    expect(d.status).toBe('failed');
    expect(d.error_summary).toContain('Argo CD sync is failing (retried 2 times)');
    expect(d.error_summary).toContain('Role is not permitted in project forgeflow');

    // A later fixing commit is picked up; meanwhile the reconciler reports failed.
    await db
      .update(environments)
      .set({ deployed_commit_sha: SHA1, deployed_image: IMAGE1 })
      .where(eq(environments.service_id, t.svc.id));
    await reconcileEnvironments(t.h.reconcileDeps);
    const env = await t.getEnv();
    expect(env.status).toBe('failed');
    expect(env.last_observed_error).toMatch(
      /^Sync failing \(retry \d+\): one or more synchronization tasks/
    );
  });

  it('failed sync, then a revert that needs no live change: Synced without a new operation is healthy, and a deploy needing no sync completes', async () => {
    const t = await setup();
    await t.deploy(SHA1);
    const head = await t.gh.getHeadCommit('forgeflow-gitops', 'main');
    t.h.cluster.setBehavior(APP, 'fail');
    const manifests = t.gh.headFiles('forgeflow-gitops').get(`${DIR}/manifests.yaml`)!;
    const bad = await t.gh.commitChanges({
      repo: 'forgeflow-gitops',
      branch: 'main',
      base: head,
      message: 'bad',
      changes: [{ path: `${DIR}/manifests.yaml`, content: manifests + '---\nkind: Role\n' }],
    });
    await reconcileEnvironments(t.h.reconcileDeps);
    let env = await t.getEnv();
    expect(env.status).toBe('failed');
    expect(env.last_observed_error).toContain('Sync Failed');

    t.h.cluster.setBehavior(APP, 'healthy');
    await t.gh.commitChanges({
      repo: 'forgeflow-gitops',
      branch: 'main',
      base: { ...head, sha: bad.sha },
      message: 'revert',
      changes: [{ path: `${DIR}/manifests.yaml`, content: manifests }],
    });
    await reconcileEnvironments(t.h.reconcileDeps);
    env = await t.getEnv();
    expect(t.h.cluster.apps.get(APP)?.opState?.phase).toBe('Failed'); // no new operation ran
    expect(env.status).toBe('healthy');

    // Redeploying identical content (e.g. after the env row was reset) needs no sync and completes.
    await db
      .update(environments)
      .set({ status: 'unknown', deployed_commit_sha: null, deployed_image: null })
      .where(eq(environments.service_id, t.svc.id));
    const again = await t.deploy(SHA1);
    expect(again.status).toBe(202);
    expect((await t.getDep(again.body.deploymentId)).status).toBe('succeeded');
  });

  it('Argo CD failures: degraded health fails, Application never created times out with a summary, preflight checks Argo CD', async () => {
    const t1 = await setup({ timeoutSeconds: 60 });
    t1.h.cluster.setBehavior(APP, 'degraded');
    const r1 = await t1.deploy(SHA1);
    const d1 = await t1.getDep(r1.body.deploymentId);
    expect(d1.status).toBe('failed');
    expect(d1.error_summary).toContain('Argo CD health is Degraded');

    await cleanTables();
    await seedUsers();
    const t2 = await setup({ timeoutSeconds: 60 });
    t2.h.cluster.setBehavior(APP, 'stuck');
    const r2 = await t2.deploy(SHA1);
    const d2 = await t2.getDep(r2.body.deploymentId);
    expect(d2.status).toBe('failed');
    expect(d2.error_summary).toContain('Timed out after 60s waiting for Argo CD to sync');
    expect(d2.error_summary).toContain('Application not found');

    await cleanTables();
    await seedUsers();
    const t3 = await setup();
    t3.h.cluster.argoPodsReady = false;
    const r3 = await t3.deploy(SHA1);
    const d3 = await t3.getDep(r3.body.deploymentId);
    expect(d3.status).toBe('failed');
    expect(d3.error_summary).toContain(
      'Argo CD is not ready: argocd-application-controller: not ready'
    );
    expect(t3.gh.commitChangesCalls).toHaveLength(0);

    await cleanTables();
    await seedUsers();
    const t4 = await setup();
    t4.h.cluster.applicationSetPresent = false;
    const r4 = await t4.deploy(SHA1);
    expect((await t4.getDep(r4.body.deploymentId)).error_summary).toContain(
      "ApplicationSet 'forgeflow-services' not found"
    );

    await cleanTables();
    await seedUsers();
    const t5 = await setup({ noGitHub: true });
    const r5 = await t5.deploy(SHA1);
    expect((await t5.getDep(r5.body.deploymentId)).error_summary).toContain(
      'GitOps repository is unreachable'
    );
  });

  it('a committed configuration change (replicas 2) reaches the cluster and is reported by the reconciler', async () => {
    const t = await setup();
    await t.deploy(SHA1);
    const head = await t.gh.getHeadCommit('forgeflow-gitops', 'main');
    const manifests = t.gh.headFiles('forgeflow-gitops').get(`${DIR}/manifests.yaml`)!;
    const edited = await t.gh.commitChanges({
      repo: 'forgeflow-gitops',
      branch: 'main',
      base: head,
      message: 'scale orders-api to 2',
      changes: [
        { path: `${DIR}/manifests.yaml`, content: manifests.replace('replicas: 1', 'replicas: 2') },
      ],
    });

    await reconcileEnvironments(t.h.reconcileDeps);
    const env = await t.getEnv();
    expect(t.h.cluster.deployment('forgeflow-dev', 'orders-api')?.replicas).toBe(2);
    expect(env.observed_replicas).toBe(2);
    expect(env.observed_ready_replicas).toBe(2);
    expect(env.argocd_sync_status).toBe('Synced');
    // Not ForgeFlow's own commit, so the environment is "healthy but not at our revision".
    expect(env.status).toBe('healthy');
    expect(edited.sha).not.toBe(env.gitops_revision);
  });

  it('drift: live edits show drifted (or failed at 0 replicas), stay unreverted, and the sync action restores Git state', async () => {
    const t = await setup();
    await t.deploy(SHA1);

    // An unrelated commit for another service moves HEAD; drift detection must still work.
    const head = await t.gh.getHeadCommit('forgeflow-gitops', 'main');
    await t.gh.commitChanges({
      repo: 'forgeflow-gitops',
      branch: 'main',
      base: head,
      message: 'unrelated',
      changes: [{ path: 'README.md', content: 'gitops\n' }],
    });

    t.h.cluster.scaleLive('forgeflow-dev', 'orders-api', 3);
    await reconcileEnvironments(t.h.reconcileDeps);
    let env = await t.getEnv();
    expect(env.status).toBe('drifted');
    expect(env.argocd_sync_status).toBe('OutOfSync');
    expect(env.argocd_message).toContain('sync=OutOfSync');

    t.h.cluster.scaleLive('forgeflow-dev', 'orders-api', 0);
    await reconcileEnvironments(t.h.reconcileDeps);
    env = await t.getEnv();
    expect(env.status).toBe('failed');
    expect(env.last_observed_error).toBe('Deployment scaled to 0 replicas');
    // selfHeal is off: nothing reverted it.
    expect(t.h.cluster.deployment('forgeflow-dev', 'orders-api')?.replicas).toBe(0);

    const syncRes = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/development/sync`)
      .set('Authorization', 'Bearer dev-owner-token');
    expect(syncRes.status).toBe(202);
    expect(Object.keys(syncRes.body).sort()).toEqual(['status', 'workflowId']);
    expect(await t.worker.pollOnce()).toBe(true);

    const run = await t.getRun(syncRes.body.workflowId);
    expect(run.type).toBe('sync');
    expect(run.status).toBe('succeeded');
    const patchCalls = t.h.runner.calls.filter(
      (c) => c.args[0] === 'patch' && c.args[6].includes('operation')
    );
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].namespace).toBe('argocd');
    expect(patchCalls[0].args[6]).toBe(buildSyncPatch());

    env = await t.getEnv();
    expect(env.status).toBe('healthy');
    expect(env.observed_replicas).toBe(1);
    expect(t.h.cluster.deployment('forgeflow-dev', 'orders-api')?.replicas).toBe(1);
  });

  it('drift after a configuration commit made outside ForgeFlow is still drifted (compares with the current path head)', async () => {
    const t = await setup();
    await t.deploy(SHA1);
    const head = await t.gh.getHeadCommit('forgeflow-gitops', 'main');
    const manifests = t.gh.headFiles('forgeflow-gitops').get(`${DIR}/manifests.yaml`)!;
    await t.gh.commitChanges({
      repo: 'forgeflow-gitops',
      branch: 'main',
      base: head,
      message: 'scale to 2',
      changes: [
        { path: `${DIR}/manifests.yaml`, content: manifests.replace('replicas: 1', 'replicas: 2') },
      ],
    });
    await reconcileEnvironments(t.h.reconcileDeps);
    expect((await t.getEnv()).status).toBe('healthy');

    t.h.cluster.scaleLive('forgeflow-dev', 'orders-api', 3);
    await reconcileEnvironments(t.h.reconcileDeps);
    expect((await t.getEnv()).status).toBe('drifted');

    // A newer Git change that Argo has not applied yet is NOT drift.
    const h2 = await t.gh.getHeadCommit('forgeflow-gitops', 'main');
    t.h.cluster.setBehavior(APP, 'stuck');
    await t.gh.commitChanges({
      repo: 'forgeflow-gitops',
      branch: 'main',
      base: h2,
      message: 'scale to 4',
      changes: [
        { path: `${DIR}/manifests.yaml`, content: manifests.replace('replicas: 1', 'replicas: 4') },
      ],
    });
    await reconcileEnvironments(t.h.reconcileDeps);
    expect((await t.getEnv()).status).toBe('degraded');
  });

  it('sync endpoint: 409 when nothing deployed, 400 for an invalid environment, permission matrix', async () => {
    const t = await setup();
    const notDeployed = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/development/sync`)
      .set('Authorization', 'Bearer dev-owner-token');
    expect(notDeployed.status).toBe(409);
    expect(notDeployed.body.error.code).toBe('NOT_DEPLOYED');

    const invalid = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/qa/sync`)
      .set('Authorization', 'Bearer dev-owner-token');
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');

    await t.deploy(SHA1);
    for (const token of ['viewer-token', 'other-dev-token']) {
      const res = await request(t.app)
        .post(`/api/services/${t.svc.id}/environments/development/sync`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(403);
    }
    const admin = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/development/sync`)
      .set('Authorization', 'Bearer admin-token');
    expect(admin.status).toBe(202);
  });

  it('a crash-looping release fails fast in sync_wait instead of waiting for the timeout', async () => {
    const t = await setup({ timeoutSeconds: 600 });
    expect((await t.deploy(SHA1)).status).toBe(202);
    t.h.cluster.setBehavior(APP, 'crashLoop');

    const res = await t.deploy(SHA2);
    expect(res.status).toBe(202);
    const run = await t.getRun(res.body.workflowId);
    expect(run.status).toBe('failed');
    expect(run.error_summary).toMatch(/New pods running bbbbbbb are failing \(CrashLoopBackOff/);
    expect(run.error_summary).not.toMatch(/Timed out/);
    const dep = await t.getDep(res.body.deploymentId);
    expect(dep.status).toBe('failed');

    // The failure is visible on the environment, and the earlier release is still recorded.
    const env = await t.getEnv();
    expect(env.status).toBe('failed');
    expect(env.last_observed_error).toMatch(/CrashLoopBackOff/);
    expect(env.deployed_commit_sha).toBe(SHA1);

    // A fixed release (new manifests, healthy pods) deploys normally again.
    t.h.cluster.setBehavior(APP, 'healthy');
    const fixed = await t.deploy(SHA1);
    expect((await t.getRun(fixed.body.workflowId)).status).toBe('succeeded');
    const after = await t.getEnv();
    expect(after.status).toBe('healthy');
    expect(after.deployed_commit_sha).toBe(SHA1);
  });

  it('rollback through Git: a new commit restores the earlier image; only the previous current becomes rolled_back', async () => {
    const t = await setup();
    const d1 = await t.deploy(SHA1);
    const d2 = await t.deploy(SHA2);
    expect(t.h.cluster.deployment('forgeflow-dev', 'orders-api')?.image).toBe(IMAGE2);

    const rb = await request(t.app)
      .post(`/api/deployments/${d1.body.deploymentId}/rollback`)
      .set('Authorization', 'Bearer dev-owner-token')
      .send({ environment: 'development' });
    expect(rb.status).toBe(202);
    expect(await t.worker.pollOnce()).toBe(true);

    const commits = t.gh
      .branchCommits('forgeflow-gitops')
      .filter((c) => c.message.startsWith('deploy '));
    expect(commits.map((c) => c.message.split('\n')[0])).toEqual([
      `deploy orders-api/development ${SHA1.slice(0, 7)}`,
      `deploy orders-api/development ${SHA2.slice(0, 7)}`,
      `deploy orders-api/development ${SHA1.slice(0, 7)}`,
    ]);
    expect(commits[2].files.get(`${DIR}/manifests.yaml`)).toContain(`image: "${IMAGE1}"`);
    expect(t.h.cluster.deployment('forgeflow-dev', 'orders-api')?.image).toBe(IMAGE1);

    expect((await t.getDep(d1.body.deploymentId)).status).toBe('succeeded');
    expect((await t.getDep(d2.body.deploymentId)).status).toBe('rolled_back');
    const rbRow = await t.getDep(rb.body.deploymentId);
    expect(rbRow.status).toBe('succeeded');
    expect(rbRow.rollback_of).toBe(d1.body.deploymentId);
    expect(rbRow.gitops_commit_sha).toBe(commits[2].sha);

    const again = await request(t.app)
      .post(`/api/deployments/${d1.body.deploymentId}/rollback`)
      .set('Authorization', 'Bearer dev-owner-token')
      .send({ environment: 'development' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ROLLBACK_TARGET_ALREADY_RUNNING');
  });

  it('undeploy: commits removal, waits for the Application to disappear, deletes PVC and secrets, clears state', async () => {
    const t = await setup();
    await t.deploy(SHA1);
    expect(t.h.cluster.apps.has(APP)).toBe(true);
    expect(t.h.cluster.pvcs.get('forgeflow-dev')?.size).toBe(1);

    const res = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/development/undeploy`)
      .set('Authorization', 'Bearer dev-owner-token');
    expect(res.status).toBe(202);
    expect(await t.worker.pollOnce()).toBe(true);
    const run = await t.getRun(res.body.workflowId);
    expect(run.status).toBe('succeeded');

    const last = t.gh.branchCommits('forgeflow-gitops').at(-1)!;
    expect(last.message).toBe(`undeploy orders-api/development\n\nForgeFlow-Workflow: ${run.id}\n`);
    expect([...last.files.keys()].some((p) => p.startsWith(DIR))).toBe(false);
    expect(t.h.cluster.apps.has(APP)).toBe(false);
    expect(t.h.cluster.deployment('forgeflow-dev', 'orders-api')).toBeUndefined();
    expect(t.h.cluster.secretNames('forgeflow-dev')).toEqual([]);
    expect(t.h.cluster.pvcs.get('forgeflow-dev')?.size).toBe(0);

    const pvcDelete = t.h.runner.calls.find((c) => c.args[0] === 'delete' && c.args[1] === 'pvc');
    expect(pvcDelete?.args).toEqual([
      'delete',
      'pvc',
      '-l',
      'app.kubernetes.io/instance=orders-api',
      '--ignore-not-found=true',
    ]);
    expect(pvcDelete?.namespace).toBe('forgeflow-dev');

    const env = await t.getEnv();
    expect(env.deployed_commit_sha).toBeNull();
    expect(env.gitops_revision).toBeNull();
    expect(env.node_port).toBeNull();
    expect(env.status).toBe('unknown');

    // Undeploying again is a no-op commit-wise and still succeeds.
    const before = t.gh.branchCommits('forgeflow-gitops').length;
    const again = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/development/undeploy`)
      .set('Authorization', 'Bearer dev-owner-token');
    expect(await t.worker.pollOnce()).toBe(true);
    expect((await t.getRun(again.body.workflowId)).status).toBe('succeeded');
    expect(t.gh.branchCommits('forgeflow-gitops')).toHaveLength(before);
  });

  it('manifests never contain a Secret or a secret value; responses, logs and Git contain no secrets', async () => {
    expect(() => assertManifestsSafe('kind: Deployment\n---\nkind: Secret\n')).toThrow(
      RenderValidationError
    );
    expect(() => assertManifestsSafe('kind: Deployment\nkind: "Secret"\n')).toThrow(
      /Secret objects/
    );
    expect(() =>
      assertManifestsSafe(`kind: Deployment\nvalue: ${TEST_GHCR_TOKEN}\n`, [TEST_GHCR_TOKEN])
    ).toThrow(/secret value/);
    expect(() => assertManifestsSafe('kind: Deployment\n')).not.toThrow();

    const t = await setup();
    const res = await t.deploy(SHA1);
    const detail = await request(t.app)
      .get(`/api/deployments/${res.body.deploymentId}`)
      .set('Authorization', 'Bearer viewer-token');
    const svcDetail = await request(t.app)
      .get(`/api/services/${t.svc.id}`)
      .set('Authorization', 'Bearer viewer-token');
    const logs = await db.select().from(workflowLogs);
    const run = await t.getRun(res.body.workflowId);
    const dbPassword = (
      t.h.cluster.secrets.get('forgeflow-dev')!.get('orders-api-db-secret') as {
        stringData: { POSTGRES_PASSWORD: string };
      }
    ).stringData.POSTGRES_PASSWORD;
    const gitContent = t.gh
      .branchCommits('forgeflow-gitops')
      .flatMap((c) => [...c.files.values(), c.message])
      .join('\n');
    assertNoSecrets(
      JSON.stringify({ res: res.body, detail: detail.body, svc: svcDetail.body, logs, run }) +
        gitContent,
      [dbPassword]
    );
  });

  it('camelCase: environment items include the GitOps fields', async () => {
    const t = await setup();
    await t.deploy(SHA1);
    const svcDetail = await request(t.app)
      .get(`/api/services/${t.svc.id}`)
      .set('Authorization', 'Bearer viewer-token');
    expect(Object.keys(svcDetail.body.environments[0]).sort()).toEqual([
      'argocdHealthStatus',
      'argocdMessage',
      'argocdSyncStatus',
      'cluster',
      'deployedCommitSha',
      'deployedImage',
      'deployedVersion',
      'gitopsRevision',
      'id',
      'lastObservedAt',
      'lastObservedError',
      'name',
      'namespace',
      'nodePort',
      'observedImage',
      'observedReadyReplicas',
      'observedReplicas',
      'observedRestarts',
      'serviceId',
      'status',
      'url',
    ]);
    for (const k of Object.keys(svcDetail.body.environments[0])) {
      expect(k).not.toContain('_');
    }
  });

  it('reconciler writes argocd_* columns and restarts; ImagePullBackOff is failed; unreachable cluster keeps a good status', async () => {
    const t = await setup();
    await t.deploy(SHA1);
    t.h.cluster.deployment('forgeflow-dev', 'orders-api')!.restarts = 4;
    await reconcileEnvironments(t.h.reconcileDeps);
    let env = await t.getEnv();
    expect(env.status).toBe('healthy');
    expect(env.observed_restarts).toBe(4);
    expect(env.argocd_message).toBeNull();

    t.h.cluster.clusterReachable = false;
    await reconcileEnvironments(t.h.reconcileDeps);
    env = await t.getEnv();
    expect(env.status).toBe('healthy');
    expect(env.last_observed_error).toContain('Cluster unreachable');

    t.h.cluster.clusterReachable = true;
    const d = t.h.cluster.deployment('forgeflow-dev', 'orders-api')!;
    d.podFailure = 'ImagePullBackOff';
    d.ready = 0;
    await reconcileEnvironments(t.h.reconcileDeps);
    env = await t.getEnv();
    expect(env.status).toBe('failed');
  });

  it('commitChanges surfaces CONFLICT as a GitHubError', async () => {
    const gh = new FakeGitHubClient();
    await gh.createRepository({ name: 'r' });
    const head = await gh.getHeadCommit('r', 'main');
    await gh.commitChanges({
      repo: 'r',
      branch: 'main',
      base: head,
      message: 'one',
      changes: [{ path: 'a', content: '1' }],
    });
    await expect(
      gh.commitChanges({
        repo: 'r',
        branch: 'main',
        base: head,
        message: 'two',
        changes: [{ path: 'b', content: '2' }],
      })
    ).rejects.toSatisfy((e: unknown) => e instanceof GitHubError && e.code === 'CONFLICT');
  });
});

describe('computeEnvironmentStatus — table-driven', () => {
  const IMG = IMAGE1;
  const okApp: ArgoAppSummary = {
    name: APP,
    syncStatus: 'Synced',
    healthStatus: 'Healthy',
    revision: 'r1',
    operationPhase: 'Succeeded',
    operationRevision: 'r1',
    operationMessage: null,
    operationStartedAt: null,
    operationInitiator: null,
    operationRunning: false,
    operationRetryCount: 0,
    conditions: [],
  };
  const okWorkload = {
    exists: true,
    desiredReplicas: 1,
    readyReplicas: 1,
    runningImage: IMG,
    podFailure: null,
  };
  const base: EnvironmentStatusInput = {
    clusterReachable: true,
    previousStatus: 'healthy',
    deployedImage: IMG,
    app: okApp,
    revisionIsCurrent: true,
    workload: okWorkload,
  };
  const cases: Array<{
    name: string;
    input: Partial<EnvironmentStatusInput>;
    app?: Partial<ArgoAppSummary>;
    workload?: Partial<typeof okWorkload>;
    expected: string;
  }> = [
    { name: 'healthy: Synced + Healthy + workload ok', input: {}, expected: 'healthy' },
    {
      name: 'unknown keeps previous healthy',
      input: { clusterReachable: false },
      expected: 'healthy',
    },
    {
      name: 'unknown keeps previous drifted',
      input: { clusterReachable: false, previousStatus: 'drifted' },
      expected: 'drifted',
    },
    {
      name: 'unknown when previous failed',
      input: { clusterReachable: false, previousStatus: 'failed' },
      expected: 'unknown',
    },
    { name: 'failed: Application missing', input: { app: null }, expected: 'failed' },
    {
      name: 'failed: health Degraded',
      input: {},
      app: { healthStatus: 'Degraded' },
      expected: 'failed',
    },
    {
      name: 'failed: health Missing',
      input: {},
      app: { healthStatus: 'Missing' },
      expected: 'failed',
    },
    {
      name: 'failed: sync Failed',
      input: {},
      app: { operationPhase: 'Failed' },
      expected: 'failed',
    },
    { name: 'failed: sync Error', input: {}, app: { operationPhase: 'Error' }, expected: 'failed' },
    {
      name: 'healthy: stale Failed op for an older revision while Synced at a newer one',
      input: {},
      app: { operationPhase: 'Failed', operationRevision: 'r0', revision: 'r1' },
      expected: 'healthy',
    },
    {
      name: 'failed: Failed op for the current revision even if Synced',
      input: {},
      app: { operationPhase: 'Failed', operationRevision: 'r1', revision: 'r1' },
      expected: 'failed',
    },
    {
      name: 'failed: sync Running but being retried',
      input: {},
      app: {
        operationPhase: 'Running',
        operationRunning: true,
        operationRetryCount: 3,
        syncStatus: 'OutOfSync',
      },
      expected: 'failed',
    },
    {
      name: 'failed: workload missing',
      input: {},
      workload: { exists: false },
      expected: 'failed',
    },
    {
      name: 'failed: ImagePullBackOff',
      input: {},
      workload: { podFailure: 'ImagePullBackOff' },
      expected: 'failed',
    },
    {
      name: 'failed: CrashLoopBackOff',
      input: {},
      workload: { podFailure: 'CrashLoopBackOff: x' },
      expected: 'failed',
    },
    {
      name: 'failed: desired 0',
      input: {},
      workload: { desiredReplicas: 0, readyReplicas: 0 },
      expected: 'failed',
    },
    {
      name: 'failed: no ready replicas',
      input: {},
      workload: { readyReplicas: 0 },
      expected: 'failed',
    },
    {
      name: 'drifted: OutOfSync at current revision, no sync running',
      input: {},
      app: { syncStatus: 'OutOfSync' },
      expected: 'drifted',
    },
    {
      name: 'degraded (not drifted): OutOfSync while a sync runs',
      input: {},
      app: { syncStatus: 'OutOfSync', operationRunning: true },
      expected: 'degraded',
    },
    {
      name: 'degraded (not drifted): OutOfSync for a newer revision',
      input: { revisionIsCurrent: false },
      app: { syncStatus: 'OutOfSync' },
      expected: 'degraded',
    },
    {
      name: 'degraded: Progressing',
      input: {},
      app: { healthStatus: 'Progressing' },
      expected: 'degraded',
    },
    {
      name: 'degraded: sync Unknown',
      input: {},
      app: { syncStatus: 'Unknown' },
      expected: 'degraded',
    },
    {
      name: 'degraded: some replicas not ready',
      input: {},
      workload: { desiredReplicas: 2, readyReplicas: 1 },
      expected: 'degraded',
    },
    {
      name: 'degraded: running image differs',
      input: {},
      workload: { runningImage: IMAGE2 },
      expected: 'degraded',
    },
    {
      name: 'degraded: health Suspended',
      input: {},
      app: { healthStatus: 'Suspended' },
      expected: 'degraded',
    },
  ];
  it.each(cases)('$name', (tc) => {
    const input: EnvironmentStatusInput = {
      ...base,
      ...tc.input,
      app: tc.input.app === null ? null : { ...okApp, ...(tc.app ?? {}) },
      workload: { ...okWorkload, ...(tc.workload ?? {}) },
    };
    expect(computeEnvironmentStatus(input).status).toBe(tc.expected);
  });
});
