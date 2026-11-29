import { and, eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { environments } from '../../db/schema.js';
import {
  describeApplication,
  getApplication,
  requestSync,
  TERMINAL_FAILURE_PHASES,
  type ArgoAppSummary,
} from '../../gitops/argo.js';
import { applicationName, ARGOCD_INITIATOR, namespaceForEnvironment } from '../../gitops/paths.js';
import { observeServiceWorkload } from '../../k8s/reconciler.js';
import { computeEnvironmentStatus } from '../../gitops/status.js';
import type { Step } from '../executor.js';
import {
  gitopsPreflight,
  parseEnvironmentName,
  requireRunner,
  resolveGitopsSettings,
  type GitopsDeps,
} from './deploy.js';

export const SYNC_STEP_DEFINITIONS: ReadonlyArray<{ key: string; name: string }> = [
  { key: 'preflight', name: 'Preflight checks' },
  { key: 'sync', name: 'Request Argo CD sync' },
  { key: 'sync_wait', name: 'Wait for sync & health' },
];

export type SyncStepsDeps = GitopsDeps;

/** Our operation: started by the worker, at or after the request time (second precision). */
export function isOurOperation(app: ArgoAppSummary, requestedAtMs: number): boolean {
  if (app.operationInitiator !== ARGOCD_INITIATOR || !app.operationStartedAt) return false;
  const started = Date.parse(app.operationStartedAt);
  return !Number.isNaN(started) && started >= Math.floor(requestedAtMs / 1000) * 1000 - 1000;
}

export function createSyncSteps(deps: SyncStepsDeps): Step[] {
  return [
    {
      key: 'preflight',
      name: SYNC_STEP_DEFINITIONS[0].name,
      run: async (ctx) => {
        if (!ctx.service) throw new Error(`Service '${ctx.run.service_id}' not found`);
        const environmentName = parseEnvironmentName(ctx.input.environment);
        const [env] = await db
          .select()
          .from(environments)
          .where(
            and(eq(environments.service_id, ctx.service.id), eq(environments.name, environmentName))
          )
          .limit(1);
        if (!env || !env.deployed_commit_sha) {
          throw new Error(`Environment '${environmentName}' has nothing deployed to sync`);
        }
        const namespace = env.namespace ?? namespaceForEnvironment(environmentName);
        await gitopsPreflight(deps, namespace, ctx);

        const settings = resolveGitopsSettings(deps);
        const appName = applicationName(ctx.service.slug, environmentName);
        const app = await getApplication(requireRunner(deps, settings.argoNamespace), appName);
        if (!app) throw new Error(`Argo CD Application '${appName}' not found`);
        if (app.operationRunning) {
          throw new Error(`A sync is already running for ${appName}; try again when it finishes`);
        }
        await ctx.saveResource('environmentId', env.id);
        await ctx.saveResource('namespace', namespace);
        await ctx.saveResource('applicationName', appName);
        await ctx.log('info', `Before sync: ${describeApplication(app)}`);
      },
    },
    {
      key: 'sync',
      name: SYNC_STEP_DEFINITIONS[1].name,
      run: async (ctx) => {
        const settings = resolveGitopsSettings(deps);
        const appName = String(ctx.resources.applicationName);
        const requestedAt = settings.now();
        await requestSync(requireRunner(deps, settings.argoNamespace), appName);
        await ctx.saveResource('syncRequestedAt', requestedAt);
        await ctx.log('info', `Requested sync of ${appName}`);
      },
    },
    {
      key: 'sync_wait',
      name: SYNC_STEP_DEFINITIONS[2].name,
      run: async (ctx) => {
        const settings = resolveGitopsSettings(deps);
        const argoRunner = requireRunner(deps, settings.argoNamespace);
        const appName = String(ctx.resources.applicationName);
        const requestedAt = Number(ctx.resources.syncRequestedAt);
        const deadline = settings.now() + settings.timeoutMs;
        let app: ArgoAppSummary | null = null;
        let lastLogged = '';
        for (;;) {
          app = await getApplication(argoRunner, appName);
          if (!app) throw new Error(`Argo CD Application '${appName}' disappeared during sync`);
          if (isOurOperation(app, requestedAt) && app.operationRetryCount >= 2) {
            throw new Error(`Argo CD sync is failing: ${describeApplication(app)}`);
          }
          if (isOurOperation(app, requestedAt) && !app.operationRunning) {
            if (app.operationPhase && TERMINAL_FAILURE_PHASES.has(app.operationPhase)) {
              throw new Error(`Argo CD sync ${app.operationPhase}: ${describeApplication(app)}`);
            }
            if (app.operationPhase === 'Succeeded') {
              if (app.healthStatus === 'Degraded') {
                throw new Error(`Argo CD health is Degraded: ${describeApplication(app)}`);
              }
              if (app.syncStatus === 'Synced' && app.healthStatus === 'Healthy') break;
            }
          }
          const state = describeApplication(app);
          if (state !== lastLogged) {
            await ctx.log('info', `Waiting for ${appName}: ${state}`);
            lastLogged = state;
          }
          if (settings.now() >= deadline) {
            throw new Error(
              `Timed out after ${Math.round(settings.timeoutMs / 1000)}s waiting for sync of ${appName} (${state})`
            );
          }
          await settings.sleep(settings.pollMs);
        }

        const environmentId = String(ctx.resources.environmentId);
        const [env] = await db
          .select()
          .from(environments)
          .where(eq(environments.id, environmentId))
          .limit(1);
        const workload = await observeServiceWorkload(
          requireRunner(deps, String(ctx.resources.namespace)),
          ctx.service!.slug
        );
        const result = computeEnvironmentStatus({
          clusterReachable: true,
          previousStatus: env.status,
          deployedImage: env.deployed_image,
          app,
          revisionIsCurrent: true,
          workload,
        });
        await db
          .update(environments)
          .set({
            status: result.status,
            argocd_sync_status: app.syncStatus,
            argocd_health_status: app.healthStatus,
            argocd_message: result.status === 'healthy' ? null : describeApplication(app),
            observed_image: workload.runningImage,
            observed_replicas: workload.desiredReplicas,
            observed_ready_replicas: workload.readyReplicas,
            observed_restarts: workload.restarts,
            last_observed_at: new Date(),
            last_observed_error: result.reason,
          })
          .where(eq(environments.id, environmentId));
        await ctx.log(
          'info',
          `${appName} synced: ${describeApplication(app)}; environment ${result.status}`
        );
      },
    },
  ];
}
