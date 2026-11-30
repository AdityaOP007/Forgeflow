import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { db } from '../src/db/client.js';
import { approvals, deployments, environments, services, systemChecks } from '../src/db/schema.js';
import {
  resetGitHubIntegrationCache,
  WORKER_CHECK_STALE_MS,
} from '../src/modules/integrations/routes.js';
import { checkArgoCd, checkGhcr, recordSystemCheck } from '../src/worker/integration-checks.js';
import type { IntegrationCheck } from '@forgeflow/shared-types';
import { FakeGitHubClient } from './fakes/fake-github-client.js';
import { FakeK8sRunner } from './fakes/fake-k8s-runner.js';
import { FakeArgoCluster } from './fakes/fake-argo-cluster.js';
import { TEST_GHCR_TOKEN } from './fakes/gitops-harness.js';
import { cleanTables, seedUsers, testAuthVerifier, testUsers } from './setup.js';

const VIEWER = 'Bearer viewer-token';
const fakePrometheus = async (): Promise<IntegrationCheck> => ({
  name: 'prometheus',
  label: 'Prometheus',
  state: 'ok',
  message: 'Prometheus 3.16.0 ready; 1 of 1 scrape target(s) up',
  checkedAt: new Date().toISOString(),
  source: 'api',
  details: { version: '3.16.0', targets: 1, up: 1 },
});

function makeApp() {
  resetGitHubIntegrationCache();
  return createApp({
    auth: testAuthVerifier,
    integrations: { checkPrometheus: fakePrometheus },
  });
}

async function seedDeployedService(
  slug: string,
  envName: 'development' | 'staging' | 'production',
  port: number,
  status: 'healthy' | 'failed' = 'healthy'
) {
  const [svc] = await db
    .insert(services)
    .values({
      name: slug,
      slug,
      owner_id: testUsers.devOwner.id,
      provisioning_status: 'ready',
      template_version: '1.2.0',
    })
    .returning();
  const [env] = await db
    .insert(environments)
    .values({
      service_id: svc.id,
      name: envName,
      namespace: `forgeflow-${envName === 'development' ? 'dev' : envName}`,
      status,
      node_port: port,
      deployed_commit_sha: 'a'.repeat(40),
      deployed_image: `ghcr.io/forgeflow-test-org/${slug}:${'a'.repeat(40)}`,
      last_observed_at: new Date(),
    })
    .returning();
  return { svc, env };
}

describe('Integrations status & dashboard overview — Checkpoint 4F', () => {
  beforeEach(async () => {
    await cleanTables();
    await db.delete(systemChecks);
    await seedUsers();
  });

  it('reports worker checks as unknown until the worker has run them', async () => {
    const res = await request(makeApp())
      .get('/api/integrations/status')
      .set('Authorization', VIEWER);
    expect(res.status).toBe(200);
    expect(res.body.checks.map((c: IntegrationCheck) => c.name)).toEqual([
      'github',
      'ghcr',
      'argocd',
      'prometheus',
    ]);
    const byName = Object.fromEntries(res.body.checks.map((c: IntegrationCheck) => [c.name, c]));
    expect(byName.argocd).toMatchObject({ state: 'unknown', source: 'worker', checkedAt: null });
    expect(byName.ghcr).toMatchObject({ state: 'unknown', source: 'worker' });
    expect(byName.prometheus).toMatchObject({ state: 'ok', source: 'api' });
    expect(['ok', 'error', 'not_configured']).toContain(byName.github.state);
    expect(Object.keys(byName.argocd).sort()).toEqual([
      'checkedAt',
      'details',
      'label',
      'message',
      'name',
      'source',
      'state',
    ]);
  });

  it('shows fresh worker results, and marks stale ones unknown', async () => {
    await recordSystemCheck('argocd', {
      ok: true,
      message: 'Argo CD ready; 3 Application(s): 3 Synced, 3 Healthy',
      details: { applications: 3, synced: 3, healthy: 3, nested: { ignored: true } },
    });
    await recordSystemCheck('ghcr', {
      ok: false,
      message: `GHCR rejected the pull credentials (token ${TEST_GHCR_TOKEN})`,
    });
    const res = await request(makeApp())
      .get('/api/integrations/status')
      .set('Authorization', VIEWER);
    const byName = Object.fromEntries(res.body.checks.map((c: IntegrationCheck) => [c.name, c]));
    expect(byName.argocd).toMatchObject({
      state: 'ok',
      details: { applications: 3, synced: 3, healthy: 3 },
    });
    expect(byName.argocd.details).not.toHaveProperty('nested');
    expect(byName.ghcr.state).toBe('error');
    // Secret values never reach the database or the response.
    expect(JSON.stringify(res.body)).not.toContain(TEST_GHCR_TOKEN);
    expect(JSON.stringify(await db.select().from(systemChecks))).not.toContain(TEST_GHCR_TOKEN);

    await db
      .update(systemChecks)
      .set({ checked_at: new Date(Date.now() - WORKER_CHECK_STALE_MS - 1000) });
    const stale = await request(makeApp())
      .get('/api/integrations/status')
      .set('Authorization', VIEWER);
    const staleArgo = stale.body.checks.find((c: IntegrationCheck) => c.name === 'argocd');
    expect(staleArgo.state).toBe('unknown');
    expect(staleArgo.message).toMatch(/is the worker running\?/);
  });

  it('checkArgoCd reports readiness, the ApplicationSet and Application counts', async () => {
    const gh = new FakeGitHubClient({ org: 'forgeflow-test-org' });
    const runner = new FakeK8sRunner();
    new FakeArgoCluster({ gh, now: () => Date.now() }).attach(runner);
    const ok = await checkArgoCd((ns) => runner.forNamespace(ns));
    expect(ok.ok).toBe(true);
    expect(ok.message).toMatch(/^Argo CD ready; 0 Application\(s\)/);
    expect(ok.details).toMatchObject({ applications: 0, applicationSet: 'forgeflow-services' });

    const missing = await checkArgoCd(() => null);
    expect(missing).toEqual({ ok: false, message: 'Worker kubeconfig is not configured' });
  });

  it('checkGhcr verifies credentials against GHCR for a deployed image, never sending them elsewhere', async () => {
    expect((await checkGhcr(null)).ok).toBe(false);
    expect((await checkGhcr(null)).message).toMatch(/GHCR_PULL_USERNAME and GHCR_PULL_TOKEN/);

    const calls: { url: string; auth: string | null }[] = [];
    const fakeFetch = (status: number) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          auth: new Headers(init?.headers).get('Authorization'),
        });
        return new Response('{}', { status });
      }) as typeof fetch;
    const creds = { username: 'puller', token: TEST_GHCR_TOKEN };

    const notYet = await checkGhcr(creds, fakeFetch(200));
    expect(notYet).toMatchObject({ ok: true, details: { verified: false } });
    expect(calls).toHaveLength(0);

    await seedDeployedService('orders-api', 'development', 30080);
    const good = await checkGhcr(creds, fakeFetch(200));
    expect(good).toMatchObject({
      ok: true,
      message: 'Pull credentials accepted by GHCR for forgeflow-test-org/orders-api',
    });
    expect(calls[0].url).toBe(
      'https://ghcr.io/token?service=ghcr.io&scope=repository:forgeflow-test-org/orders-api:pull'
    );
    expect(calls[0].auth).toBe(
      `Basic ${Buffer.from(`puller:${TEST_GHCR_TOKEN}`).toString('base64')}`
    );

    const rejected = await checkGhcr(creds, fakeFetch(403));
    expect(rejected.ok).toBe(false);
    expect(rejected.message).toMatch(/rejected the pull credentials .* \(HTTP 403\)/);
    expect(rejected.message).not.toContain(TEST_GHCR_TOKEN);

    const down = await checkGhcr(creds, (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch);
    expect(down).toEqual({ ok: false, message: 'GHCR is unreachable' });
  });

  it('dashboard summary counts pending approvals and deployed environments by status', async () => {
    const { svc, env } = await seedDeployedService('orders-api', 'staging', 30081);
    await seedDeployedService('billing-api', 'staging', 30082, 'failed');
    await seedDeployedService('ledger-api', 'production', 30083);
    const [dep] = await db
      .insert(deployments)
      .values({
        service_id: svc.id,
        environment_id: env.id,
        commit_sha: 'b'.repeat(40),
        image: `ghcr.io/forgeflow-test-org/orders-api:${'b'.repeat(40)}`,
        status: 'pending_approval',
        triggered_by: testUsers.devOwner.id,
      })
      .returning();
    await db
      .insert(approvals)
      .values({ deployment_id: dep.id, requested_by: testUsers.devOwner.id });

    const res = await request(makeApp()).get('/api/dashboard/summary').set('Authorization', VIEWER);
    expect(res.status).toBe(200);
    expect(res.body.pendingApprovals).toBe(1);
    const staging = res.body.environments.find((e: { name: string }) => e.name === 'staging');
    expect(staging).toEqual({
      name: 'staging',
      namespace: 'forgeflow-staging',
      deployedServices: 2,
      statusCounts: { healthy: 1, degraded: 0, drifted: 0, failed: 1, unknown: 0 },
      nodePorts: [30081, 30082],
    });
    const prod = res.body.environments.find((e: { name: string }) => e.name === 'production');
    expect(prod.deployedServices).toBe(1);
    expect(prod.nodePorts).toEqual([30083]);
  });
});
