import { createDeploySteps, type DeployStepsDeps } from '../../src/workflows/steps/deploy.js';
import { createUndeploySteps } from '../../src/workflows/steps/undeploy.js';
import { createSyncSteps } from '../../src/workflows/steps/sync.js';
import type { ReconcileDeps } from '../../src/k8s/reconciler.js';
import { FakeArgoCluster } from './fake-argo-cluster.js';
import type { FakeGitHubClient } from './fake-github-client.js';
import { FakeK8sRunner } from './fake-k8s-runner.js';

export const TEST_GHCR_TOKEN = 'ghp_TestSecretToken1234567890abcdefghijklmnop';

export interface GitopsHarnessOptions {
  healthOk?: boolean;
  ghcrMissing?: boolean;
  noGitHub?: boolean;
  timeoutSeconds?: number;
  runner?: FakeK8sRunner;
  /** Secret store for forgeflow-dev (lets tests read what the worker applied). */
  storedSecrets?: Map<string, Record<string, unknown>>;
}

/**
 * Wires the real deploy/undeploy/sync steps to a FakeK8sRunner backed by a FakeArgoCluster
 * and a FakeGitHubClient. Time is simulated: each poll sleep advances the clock by 5s.
 */
export function createGitopsHarness(gh: FakeGitHubClient, opts: GitopsHarnessOptions = {}) {
  let clock = Date.parse('2026-11-29T12:00:00Z');
  const now = () => clock;
  const runner = opts.runner ?? new FakeK8sRunner();
  const cluster = new FakeArgoCluster({ gh, now }).attach(runner);
  if (opts.storedSecrets) cluster.secrets.set('forgeflow-dev', opts.storedSecrets);

  const gitopsDeps = {
    getK8sRunner: (namespace: string) => runner.forNamespace(namespace),
    getGitHubClient: () => (opts.noGitHub ? null : gh),
    getGitopsRepo: () => 'forgeflow-gitops',
    getArgoNamespace: () => 'argocd',
    getDeployTimeoutSeconds: () => opts.timeoutSeconds ?? 120,
    getPollIntervalMs: () => 5000,
    sleep: async (ms: number) => {
      clock += ms;
    },
    now,
  };

  const deployDeps: DeployStepsDeps = {
    ...gitopsDeps,
    getGhcrCredentials: () =>
      opts.ghcrMissing ? null : { username: 'test-user', token: TEST_GHCR_TOKEN },
    getExpectedOrg: () => 'forgeflow-test-org',
    checkHttp: async () =>
      opts.healthOk === false ? { ok: false, error: '/health/ready returned 503' } : { ok: true },
  };

  const map = new Map([
    ['deploy', createDeploySteps(deployDeps)],
    ['undeploy', createUndeploySteps(gitopsDeps)],
    ['sync', createSyncSteps(gitopsDeps)],
  ]);

  const reconcileDeps: ReconcileDeps = {
    getK8sRunner: gitopsDeps.getK8sRunner,
    getGitHubClient: gitopsDeps.getGitHubClient,
    getGitopsRepo: gitopsDeps.getGitopsRepo,
    getArgoNamespace: gitopsDeps.getArgoNamespace,
  };

  return {
    runner,
    cluster,
    gh,
    stepResolver: (type: string) => map.get(type) ?? [],
    reconcileDeps,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}
