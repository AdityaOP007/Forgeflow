import request from 'supertest';
import { describe, it, expect, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { db } from '../src/db/client.js';
import { resetEnv } from '../src/config/env.js';
import {
  approvals,
  auditLogs,
  ciRuns,
  deployments,
  environments,
  services,
  workflowRuns,
} from '../src/db/schema.js';
import {
  DEPLOYMENT_TRANSITIONS,
  isLegalDeploymentTransition,
} from '../src/deployments/state-machine.js';
import { createWorker } from '../src/worker/index.js';
import type { DeploymentStatus, EnvironmentName } from '@forgeflow/shared-types';
import { FakeGitHubClient } from './fakes/fake-github-client.js';
import { createGitopsHarness } from './fakes/gitops-harness.js';
import { cleanTables, seedUsers, testAuthVerifier, testUsers } from './setup.js';

const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const SHA3 = 'c'.repeat(40);
const OWNER = 'Bearer dev-owner-token';
const ADMIN = 'Bearer admin-token';

function makeGitHub(): FakeGitHubClient {
  const gh = new FakeGitHubClient({ org: 'forgeflow-test-org' });
  void gh.createRepository({ name: 'orders-api' });
  const runs = [SHA1, SHA2, SHA3].map((sha, i) => ({
    id: 2001 + i,
    runAttempt: 1,
    headSha: sha,
    headBranch: 'main',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    htmlUrl: `https://github.com/forgeflow-test-org/orders-api/actions/runs/${2001 + i}`,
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
  for (const [i, sha] of [SHA1, SHA2, SHA3].entries()) {
    await db.insert(ciRuns).values({
      service_id: svc.id,
      github_run_id: 2001 + i,
      run_attempt: 1,
      head_sha: sha,
      head_branch: 'main',
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      jobs: [
        {
          id: 2001 + i,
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

async function setup() {
  const svc = await seedService();
  const gh = makeGitHub();
  const h = createGitopsHarness(gh);
  const app = createApp({ auth: testAuthVerifier });
  const worker = createWorker({
    workerId: `worker-${Math.random()}`,
    stepResolver: h.stepResolver,
  });

  const requestDeploy = (environment: EnvironmentName, commitSha: string, auth = OWNER) =>
    request(app)
      .post(`/api/services/${svc.id}/deployments`)
      .set('Authorization', auth)
      .send({ environment, commitSha });

  /** Deploys to a non-approval environment and runs the workflow to completion. */
  const deployNow = async (environment: EnvironmentName, commitSha: string) => {
    const res = await requestDeploy(environment, commitSha);
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('queued');
    expect(await worker.pollOnce()).toBe(true);
    expect((await getDep(res.body.deploymentId)).status).toBe('succeeded');
    return res.body.deploymentId as string;
  };

  const approve = (deploymentId: string, auth = ADMIN, comment?: string) =>
    request(app)
      .post(`/api/deployments/${deploymentId}/approve`)
      .set('Authorization', auth)
      .send(comment ? { comment } : {});

  const getEnvRow = async (name: EnvironmentName) =>
    (
      await db
        .select()
        .from(environments)
        .where(and(eq(environments.service_id, svc.id), eq(environments.name, name)))
    )[0];
  const getDep = async (id: string) =>
    (await db.select().from(deployments).where(eq(deployments.id, id)))[0];
  const getApproval = async (deploymentId: string) =>
    (await db.select().from(approvals).where(eq(approvals.deployment_id, deploymentId)))[0];
  const runCount = async () =>
    (await db.select().from(workflowRuns).where(eq(workflowRuns.service_id, svc.id))).length;
  const auditActions = async () =>
    (await db.select().from(auditLogs).orderBy(auditLogs.timestamp)).map((a) => ({
      action: a.action,
      actor: a.actor_id,
      resource: a.resource_id,
    }));

  return {
    svc,
    gh,
    h,
    app,
    worker,
    requestDeploy,
    deployNow,
    approve,
    getEnvRow,
    getDep,
    getApproval,
    runCount,
    auditActions,
  };
}

async function withDistinctApprover<T>(value: 'true' | 'false', fn: () => Promise<T>): Promise<T> {
  const previous = process.env.APPROVAL_DISTINCT_APPROVER;
  process.env.APPROVAL_DISTINCT_APPROVER = value;
  resetEnv();
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.APPROVAL_DISTINCT_APPROVER;
    else process.env.APPROVAL_DISTINCT_APPROVER = previous;
    resetEnv();
  }
}

describe('Environments & approvals — Checkpoint 4D', () => {
  beforeEach(async () => {
    await cleanTables();
    await seedUsers();
  });

  it('state machine: pending_approval -> queued | rejected | cancelled only; rejected is terminal', () => {
    const all = Object.keys(DEPLOYMENT_TRANSITIONS) as DeploymentStatus[];
    const legal: Record<string, DeploymentStatus[]> = {
      pending_approval: ['queued', 'rejected', 'cancelled'],
      rejected: [],
      queued: ['in_progress', 'cancelled'],
      in_progress: ['succeeded', 'failed', 'cancelled'],
      succeeded: ['rolled_back'],
      failed: [],
      cancelled: [],
      rolled_back: [],
    };
    expect(all.sort()).toEqual(Object.keys(legal).sort());
    for (const from of all) {
      for (const to of all) {
        expect(isLegalDeploymentTransition(from, to), `${from} -> ${to}`).toBe(
          legal[from].includes(to)
        );
      }
    }
  });

  it('staging is created on first use in forgeflow-staging and deploys without approval on its own NodePort', async () => {
    const t = await setup();
    await t.deployNow('development', SHA1);
    await t.deployNow('staging', SHA1);

    const dev = await t.getEnvRow('development');
    const staging = await t.getEnvRow('staging');
    expect(staging.namespace).toBe('forgeflow-staging');
    expect(staging.status).toBe('healthy');
    expect(staging.node_port).not.toBe(dev.node_port);
    expect(staging.node_port).toBeGreaterThanOrEqual(30080);
    expect(staging.node_port).toBeLessThanOrEqual(30119);

    const last = t.gh.branchCommits('forgeflow-gitops').at(-1)!;
    expect(last.message.split('\n')[0]).toBe(`deploy orders-api/staging ${SHA1.slice(0, 7)}`);
    expect(JSON.parse(last.files.get('services/orders-api/staging/config.json')!)).toMatchObject({
      environment: 'staging',
      namespace: 'forgeflow-staging',
      nodePort: staging.node_port,
    });
    expect(t.h.cluster.deployment('forgeflow-staging', 'orders-api')).toBeDefined();
    expect(await db.select().from(approvals)).toHaveLength(0);
  });

  it('promotion gate: production needs a succeeded staging deployment of the same commit (409 NOT_PROMOTED)', async () => {
    const t = await setup();
    await t.deployNow('development', SHA1);

    const blocked = await t.requestDeploy('production', SHA1);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('NOT_PROMOTED');

    await t.deployNow('staging', SHA1);
    const otherCommit = await t.requestDeploy('production', SHA2);
    expect(otherCommit.status).toBe(409);
    expect(otherCommit.body.error.code).toBe('NOT_PROMOTED');

    const ok = await t.requestDeploy('production', SHA1);
    expect(ok.status).toBe(202);
    expect(ok.body.status).toBe('pending_approval');

    // A staging deployment that later became rolled_back still counts as promoted.
    await t.deployNow('staging', SHA2);
    const rb = await request(t.app)
      .post(`/api/deployments/${(await getStagingDeployment(t.svc.id, SHA1)).id}/rollback`)
      .set('Authorization', OWNER)
      .send({ environment: 'staging' });
    expect(rb.status).toBe(202);
    expect(await t.worker.pollOnce()).toBe(true);
    expect((await getStagingDeployment(t.svc.id, SHA2)).status).toBe('rolled_back');
  });

  it('a production deploy creates pending_approval + approval row and NO workflow; approval queues and completes it', async () => {
    const t = await setup();
    await t.deployNow('staging', SHA1);
    const runsBefore = await t.runCount();

    const res = await t.requestDeploy('production', SHA1);
    expect(res.status).toBe(202);
    expect(Object.keys(res.body).sort()).toEqual([
      'approvalId',
      'deploymentId',
      'status',
      'workflowId',
    ]);
    expect(res.body).toMatchObject({ status: 'pending_approval', workflowId: null });
    expect(await t.runCount()).toBe(runsBefore);
    expect(await t.worker.pollOnce()).toBe(false);

    const dep = await t.getDep(res.body.deploymentId);
    expect(dep.status).toBe('pending_approval');
    expect(dep.workflow_run_id).toBeNull();
    const approval = await t.getApproval(dep.id);
    expect(approval).toMatchObject({
      id: res.body.approvalId,
      decision: 'pending',
      requested_by: testUsers.devOwner.id,
      decided_by: null,
    });
    const prod = await t.getEnvRow('production');
    expect(prod.namespace).toBe('forgeflow-production');
    expect(prod.node_port).toBeNull();

    const approved = await t.approve(dep.id, ADMIN, 'Looks good');
    expect(approved.status).toBe(200);
    expect(Object.keys(approved.body).sort()).toEqual([
      'approvalId',
      'decision',
      'deploymentId',
      'status',
      'workflowId',
    ]);
    expect(approved.body).toMatchObject({ decision: 'approved', status: 'queued' });
    expect(approved.body.workflowId).toEqual(expect.any(String));

    expect(await t.worker.pollOnce()).toBe(true);
    expect((await t.getDep(dep.id)).status).toBe('succeeded');
    const prodAfter = await t.getEnvRow('production');
    expect(prodAfter.status).toBe('healthy');
    expect(prodAfter.deployed_commit_sha).toBe(SHA1);
    expect(t.h.cluster.deployment('forgeflow-production', 'orders-api')).toBeDefined();

    const settled = await t.getApproval(dep.id);
    expect(settled).toMatchObject({
      decision: 'approved',
      decided_by: testUsers.admin.id,
      reason: 'Looks good',
    });
    expect(settled.decided_at).toBeInstanceOf(Date);

    // Audit: request by the requester, decision by the approver.
    const audit = (await t.auditActions()).filter((a) => a.resource === dep.id);
    expect(audit).toEqual([
      { action: 'deployment.approval_requested', actor: testUsers.devOwner.id, resource: dep.id },
      { action: 'deployment.approved', actor: testUsers.admin.id, resource: dep.id },
    ]);

    // History carries requested by / approved by / comment.
    const hist = await request(t.app)
      .get(`/api/services/${t.svc.id}/deployments`)
      .set('Authorization', 'Bearer viewer-token');
    const item = hist.body.data.find((d: { id: string }) => d.id === dep.id);
    expect(item).toMatchObject({ environment: 'production', action: 'deploy' });
    expect(item.approval).toMatchObject({
      decision: 'approved',
      requestedBy: testUsers.devOwner.id,
      requestedByName: 'Dev Owner User',
      decidedBy: testUsers.admin.id,
      decidedByName: 'Admin User',
      reason: 'Looks good',
    });
  });

  it('three environments run side by side on different NodePorts', async () => {
    const t = await setup();
    await t.deployNow('development', SHA1);
    await t.deployNow('staging', SHA1);
    const res = await t.requestDeploy('production', SHA1);
    await t.approve(res.body.deploymentId);
    expect(await t.worker.pollOnce()).toBe(true);

    const envs = await db.select().from(environments).where(eq(environments.service_id, t.svc.id));
    expect(envs.map((e) => [e.name, e.namespace, e.status]).sort()).toEqual([
      ['development', 'forgeflow-dev', 'healthy'],
      ['production', 'forgeflow-production', 'healthy'],
      ['staging', 'forgeflow-staging', 'healthy'],
    ]);
    expect(new Set(envs.map((e) => e.node_port)).size).toBe(3);
  });

  it('double approve returns 409 and starts no second workflow, also when the approvals race', async () => {
    const t = await setup();
    await t.deployNow('staging', SHA1);

    const first = await t.requestDeploy('production', SHA1);
    const ok = await t.approve(first.body.deploymentId);
    expect(ok.status).toBe(200);
    const runs = await t.runCount();
    const again = await t.approve(first.body.deploymentId);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('APPROVAL_ALREADY_DECIDED');
    expect(await t.runCount()).toBe(runs);
    expect(await t.worker.pollOnce()).toBe(true);

    // Concurrent approvals of a fresh request: exactly one wins.
    await t.deployNow('staging', SHA2);
    const second = await t.requestDeploy('production', SHA2);
    const before = await t.runCount();
    const results = await Promise.all([
      t.approve(second.body.deploymentId),
      t.approve(second.body.deploymentId),
      t.approve(second.body.deploymentId),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await t.runCount()).toBe(before + 1);
  });

  it('reject needs a reason, records it, starts nothing, and frees the environment for a new request', async () => {
    const t = await setup();
    await t.deployNow('staging', SHA1);
    const res = await t.requestDeploy('production', SHA1);
    const id = res.body.deploymentId;
    const runs = await t.runCount();

    const noReason = await request(t.app)
      .post(`/api/deployments/${id}/reject`)
      .set('Authorization', ADMIN)
      .send({});
    expect(noReason.status).toBe(400);
    const blank = await request(t.app)
      .post(`/api/deployments/${id}/reject`)
      .set('Authorization', ADMIN)
      .send({ reason: '   ' });
    expect(blank.status).toBe(400);

    const rejected = await request(t.app)
      .post(`/api/deployments/${id}/reject`)
      .set('Authorization', ADMIN)
      .send({ reason: 'Change freeze until Monday' });
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({
      decision: 'rejected',
      status: 'rejected',
      workflowId: null,
    });
    expect(await t.runCount()).toBe(runs);
    expect((await t.getDep(id)).status).toBe('rejected');
    expect((await t.getDep(id)).completed_at).toBeInstanceOf(Date);
    expect(await t.getApproval(id)).toMatchObject({
      decision: 'rejected',
      decided_by: testUsers.admin.id,
      reason: 'Change freeze until Monday',
    });

    const approveAfter = await t.approve(id);
    expect(approveAfter.status).toBe(409);

    const audit = (await t.auditActions()).filter((a) => a.resource === id);
    expect(audit.map((a) => a.action)).toEqual([
      'deployment.approval_requested',
      'deployment.rejected',
    ]);

    const fresh = await t.requestDeploy('production', SHA1);
    expect(fresh.status).toBe(202);
    expect(fresh.body.status).toBe('pending_approval');
  });

  it('a pending request blocks other changes (deploy, rollback, undeploy, sync) for that environment only', async () => {
    const t = await setup();
    for (const sha of [SHA1, SHA2, SHA3]) await t.deployNow('staging', sha);
    const p1 = await t.requestDeploy('production', SHA1);
    await t.approve(p1.body.deploymentId);
    expect(await t.worker.pollOnce()).toBe(true);
    const p2 = await t.requestDeploy('production', SHA2);
    await t.approve(p2.body.deploymentId);
    expect(await t.worker.pollOnce()).toBe(true);

    const pending = await t.requestDeploy('production', SHA3);
    expect(pending.body.status).toBe('pending_approval');

    const deployAgain = await t.requestDeploy('production', SHA1);
    expect(deployAgain.status).toBe(409);
    expect(deployAgain.body.error.code).toBe('DEPLOYMENT_IN_PROGRESS');

    // SHA1 is not running (SHA2 is), so only the pending request blocks this rollback.
    const rollback = await request(t.app)
      .post(`/api/deployments/${p1.body.deploymentId}/rollback`)
      .set('Authorization', OWNER)
      .send({ environment: 'production' });
    expect(rollback.status).toBe(409);
    expect(rollback.body.error.code).toBe('DEPLOYMENT_IN_PROGRESS');

    const undeploy = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/production/undeploy`)
      .set('Authorization', OWNER);
    expect(undeploy.status).toBe(409);
    expect(undeploy.body.error.code).toBe('DEPLOYMENT_IN_PROGRESS');

    const sync = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/production/sync`)
      .set('Authorization', OWNER);
    expect(sync.status).toBe(409);
    expect(sync.body.error.code).toBe('DEPLOYMENT_IN_PROGRESS');

    const open = await db
      .select()
      .from(deployments)
      .where(eq(deployments.status, 'pending_approval'));
    expect(open.map((d) => d.id)).toEqual([pending.body.deploymentId]);

    // Other environments are unaffected.
    await t.deployNow('development', SHA2);
  });

  it('cancel: only the requester can withdraw; a cancelled request cannot be approved', async () => {
    const t = await setup();
    await t.deployNow('staging', SHA1);
    const res = await t.requestDeploy('production', SHA1);
    const id = res.body.deploymentId;

    const byAdmin = await request(t.app)
      .post(`/api/deployments/${id}/cancel`)
      .set('Authorization', ADMIN);
    expect(byAdmin.status).toBe(403);

    const byOwner = await request(t.app)
      .post(`/api/deployments/${id}/cancel`)
      .set('Authorization', OWNER);
    expect(byOwner.status).toBe(200);
    expect(byOwner.body).toMatchObject({ decision: 'cancelled', status: 'cancelled' });
    expect((await t.getDep(id)).status).toBe('cancelled');

    const approveAfter = await t.approve(id);
    expect(approveAfter.status).toBe(409);
    expect(approveAfter.body.error.code).toBe('APPROVAL_ALREADY_DECIDED');

    // A deployment without an approval request cannot be "approved".
    const devId = await t.deployNow('development', SHA1);
    const noApproval = await t.approve(devId);
    expect(noApproval.status).toBe(409);
    expect(noApproval.body.error.code).toBe('NO_APPROVAL_REQUIRED');
  });

  it('production rollback and undeploy also need approval and run only once approved', async () => {
    const t = await setup();
    await t.deployNow('staging', SHA1);
    await t.deployNow('staging', SHA2);
    const p1 = await t.requestDeploy('production', SHA1);
    await t.approve(p1.body.deploymentId);
    expect(await t.worker.pollOnce()).toBe(true);
    const p2 = await t.requestDeploy('production', SHA2);
    await t.approve(p2.body.deploymentId);
    expect(await t.worker.pollOnce()).toBe(true);
    expect((await t.getEnvRow('production')).deployed_commit_sha).toBe(SHA2);

    // Rollback to SHA1
    const rb = await request(t.app)
      .post(`/api/deployments/${p1.body.deploymentId}/rollback`)
      .set('Authorization', OWNER)
      .send({ environment: 'production' });
    expect(rb.status).toBe(202);
    expect(rb.body).toMatchObject({ status: 'pending_approval', workflowId: null });
    expect(await t.worker.pollOnce()).toBe(false);
    expect((await t.getDep(rb.body.deploymentId)).action).toBe('rollback');
    const rbOk = await t.approve(rb.body.deploymentId);
    expect(rbOk.status).toBe(200);
    expect(await t.worker.pollOnce()).toBe(true);
    expect((await t.getDep(rb.body.deploymentId)).status).toBe('succeeded');
    expect((await t.getDep(p2.body.deploymentId)).status).toBe('rolled_back');
    expect((await t.getEnvRow('production')).deployed_commit_sha).toBe(SHA1);

    // Undeploy
    const un = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/production/undeploy`)
      .set('Authorization', OWNER);
    expect(un.status).toBe(202);
    expect(Object.keys(un.body).sort()).toEqual([
      'approvalId',
      'deploymentId',
      'status',
      'workflowId',
    ]);
    expect(un.body).toMatchObject({ status: 'pending_approval', workflowId: null });
    expect(await t.worker.pollOnce()).toBe(false);
    expect(t.h.cluster.deployment('forgeflow-production', 'orders-api')).toBeDefined();

    const unOk = await t.approve(un.body.deploymentId);
    expect(unOk.status).toBe(200);
    expect(await t.worker.pollOnce()).toBe(true);
    const unDep = await t.getDep(un.body.deploymentId);
    expect(unDep).toMatchObject({ action: 'undeploy', status: 'succeeded', commit_sha: SHA1 });
    const prod = await t.getEnvRow('production');
    expect(prod.deployed_commit_sha).toBeNull();
    expect(prod.node_port).toBeNull();
    expect(t.h.cluster.deployment('forgeflow-production', 'orders-api')).toBeUndefined();
    expect(t.h.cluster.secretNames('forgeflow-production')).toEqual([]);
    const last = t.gh.branchCommits('forgeflow-gitops').at(-1)!;
    expect(last.message.split('\n')[0]).toBe('undeploy orders-api/production');

    // Staging and development are untouched.
    expect((await t.getEnvRow('staging')).status).toBe('healthy');

    // An undeploy can never be a rollback target.
    const rbUndeploy = await request(t.app)
      .post(`/api/deployments/${un.body.deploymentId}/rollback`)
      .set('Authorization', OWNER)
      .send({ environment: 'production' });
    expect(rbUndeploy.status).toBe(409);
    expect(rbUndeploy.body.error.code).toBe('INVALID_ROLLBACK_TARGET');
  });

  it('role matrix: only admins approve or reject; developers and viewers get 403', async () => {
    const t = await setup();
    await t.deployNow('staging', SHA1);
    const res = await t.requestDeploy('production', SHA1);
    const id = res.body.deploymentId;

    for (const auth of ['Bearer viewer-token', OWNER, 'Bearer other-dev-token']) {
      expect((await t.approve(id, auth)).status).toBe(403);
      const rej = await request(t.app)
        .post(`/api/deployments/${id}/reject`)
        .set('Authorization', auth)
        .send({ reason: 'no' });
      expect(rej.status).toBe(403);
    }
    expect(
      (
        await request(t.app)
          .post(`/api/deployments/${id}/cancel`)
          .set('Authorization', 'Bearer viewer-token')
      ).status
    ).toBe(403);
    // A developer who does not own the service cannot request production changes.
    const otherDev = await t.requestDeploy('production', SHA1, 'Bearer other-dev-token');
    expect(otherDev.status).toBe(403);

    expect((await t.getApproval(id)).decision).toBe('pending');
  });

  it('four-eyes OFF (default, single-user mode): the requester may approve their own request', async () => {
    const t = await setup();
    await t.deployNow('staging', SHA1);
    await withDistinctApprover('false', async () => {
      const res = await t.requestDeploy('production', SHA1, ADMIN);
      expect(res.status).toBe(202);
      const ok = await t.approve(res.body.deploymentId, ADMIN);
      expect(ok.status).toBe(200);
      const approval = await t.getApproval(res.body.deploymentId);
      expect(approval.requested_by).toBe(testUsers.admin.id);
      expect(approval.decided_by).toBe(testUsers.admin.id);

      const settings = await request(t.app)
        .get('/api/approvals/settings')
        .set('Authorization', 'Bearer viewer-token');
      expect(settings.body).toEqual({
        singleUserMode: false,
        distinctApproverRequired: false,
        approvalRequiredEnvironments: ['production'],
      });
    });
  });

  it('four-eyes ON (APPROVAL_DISTINCT_APPROVER=true): self-approval is 403, a distinct approver succeeds', async () => {
    const t = await setup();
    await t.deployNow('staging', SHA1);
    await withDistinctApprover('true', async () => {
      const own = await t.requestDeploy('production', SHA1, ADMIN);
      expect(own.status).toBe(202);
      const self = await t.approve(own.body.deploymentId, ADMIN);
      expect(self.status).toBe(403);
      expect(self.body.error.code).toBe('SELF_APPROVAL_NOT_ALLOWED');
      expect((await t.getDep(own.body.deploymentId)).status).toBe('pending_approval');
      expect((await t.getApproval(own.body.deploymentId)).decision).toBe('pending');

      // The requester can still withdraw their own request ...
      const cancel = await request(t.app)
        .post(`/api/deployments/${own.body.deploymentId}/cancel`)
        .set('Authorization', ADMIN);
      expect(cancel.status).toBe(200);

      // ... and a request by someone else is approved by a distinct admin.
      const byOwner = await t.requestDeploy('production', SHA1, OWNER);
      const distinct = await t.approve(byOwner.body.deploymentId, ADMIN);
      expect(distinct.status).toBe(200);
      const approval = await t.getApproval(byOwner.body.deploymentId);
      expect(approval.requested_by).toBe(testUsers.devOwner.id);
      expect(approval.decided_by).toBe(testUsers.admin.id);

      const settings = await request(t.app)
        .get('/api/approvals/settings')
        .set('Authorization', ADMIN);
      expect(settings.body.distinctApproverRequired).toBe(true);
    });
  });

  it('GET /api/approvals filters by status with exact camelCase keys, newest first', async () => {
    const t = await setup();
    await t.deployNow('staging', SHA1);
    const a = await t.requestDeploy('production', SHA1);
    await request(t.app)
      .post(`/api/deployments/${a.body.deploymentId}/reject`)
      .set('Authorization', ADMIN)
      .send({ reason: 'not today' });
    const b = await t.requestDeploy('production', SHA1);

    const all = await request(t.app)
      .get('/api/approvals')
      .set('Authorization', 'Bearer viewer-token');
    expect(all.status).toBe(200);
    expect(Object.keys(all.body).sort()).toEqual([
      'data',
      'page',
      'pageSize',
      'total',
      'totalPages',
    ]);
    expect(all.body.total).toBe(2);
    expect(all.body.data.map((d: { deploymentId: string }) => d.deploymentId)).toEqual([
      b.body.deploymentId,
      a.body.deploymentId,
    ]);
    expect(Object.keys(all.body.data[0]).sort()).toEqual([
      'action',
      'commitSha',
      'createdAt',
      'decidedAt',
      'decidedBy',
      'decidedByEmail',
      'decidedByName',
      'decision',
      'deploymentId',
      'deploymentStatus',
      'environment',
      'id',
      'image',
      'reason',
      'requestedBy',
      'requestedByEmail',
      'requestedByName',
      'serviceId',
      'serviceName',
      'serviceSlug',
      'workflowRunId',
    ]);

    const pending = await request(t.app)
      .get('/api/approvals?status=pending')
      .set('Authorization', OWNER);
    expect(pending.body.data).toHaveLength(1);
    expect(pending.body.data[0]).toMatchObject({
      deploymentId: b.body.deploymentId,
      decision: 'pending',
      deploymentStatus: 'pending_approval',
      environment: 'production',
      serviceSlug: 'orders-api',
      requestedByEmail: 'dev-owner@test.local',
      decidedBy: null,
    });

    const rejected = await request(t.app)
      .get('/api/approvals?status=rejected')
      .set('Authorization', OWNER);
    expect(rejected.body.data).toHaveLength(1);
    expect(rejected.body.data[0]).toMatchObject({
      reason: 'not today',
      decidedByName: 'Admin User',
      deploymentStatus: 'rejected',
    });

    const bad = await request(t.app).get('/api/approvals?status=maybe').set('Authorization', OWNER);
    expect(bad.status).toBe(400);
  });

  it('undeploy of an environment that was never deployed is 409 NOT_DEPLOYED; dev undeploy records a deployment row', async () => {
    const t = await setup();
    const never = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/staging/undeploy`)
      .set('Authorization', OWNER);
    expect(never.status).toBe(409);
    expect(never.body.error.code).toBe('NOT_DEPLOYED');

    const bad = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/qa/undeploy`)
      .set('Authorization', OWNER);
    expect(bad.status).toBe(400);

    await t.deployNow('development', SHA1);
    const un = await request(t.app)
      .post(`/api/services/${t.svc.id}/environments/development/undeploy`)
      .set('Authorization', OWNER);
    expect(un.status).toBe(202);
    expect(un.body.status).toBe('queued');
    expect((await t.getDep(un.body.deploymentId)).status).toBe('queued');
    expect(await t.worker.pollOnce()).toBe(true);
    expect(await t.getDep(un.body.deploymentId)).toMatchObject({
      action: 'undeploy',
      status: 'succeeded',
      workflow_run_id: un.body.workflowId,
    });
  });
});

async function getStagingDeployment(serviceId: string, commitSha: string) {
  const [staging] = await db
    .select()
    .from(environments)
    .where(and(eq(environments.service_id, serviceId), eq(environments.name, 'staging')));
  const rows = await db
    .select()
    .from(deployments)
    .where(
      and(
        eq(deployments.environment_id, staging.id),
        eq(deployments.commit_sha, commitSha),
        eq(deployments.action, 'deploy')
      )
    );
  return rows[0];
}
