import { and, eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { deployments, environments } from '../../db/schema.js';
import { transitionDeployment } from '../../deployments/state-machine.js';
import { secretLabelSelector } from '../../k8s/helm.js';
import { describeApplication, getApplication } from '../../gitops/argo.js';
import {
  applicationName,
  buildCommitMessage,
  gitopsDir,
  namespaceForEnvironment,
} from '../../gitops/paths.js';
import { removeGitopsDir } from '../../gitops/repo.js';
import type { Step } from '../executor.js';
import {
  gitopsPreflight,
  parseEnvironmentName,
  requireGitHub,
  requireRunner,
  resolveGitopsSettings,
  type GitopsDeps,
} from './deploy.js';

export const UNDEPLOY_STEP_DEFINITIONS: ReadonlyArray<{ key: string; name: string }> = [
  { key: 'validate', name: 'Validate undeploy target & preflight' },
  { key: 'remove_manifests', name: 'Commit removal of manifests from the GitOps repository' },
  { key: 'wait_removed', name: 'Wait for Argo CD to delete the Application' },
  { key: 'cleanup_resources', name: 'Delete PVC and secrets by label' },
  { key: 'cleanup_state', name: 'Clear environment deployment state' },
];

export type UndeployStepsDeps = GitopsDeps;

export function createUndeploySteps(deps: UndeployStepsDeps): Step[] {
  return [
    {
      key: 'validate',
      name: UNDEPLOY_STEP_DEFINITIONS[0].name,
      run: async (ctx) => {
        if (!ctx.service) {
          throw new Error(`Service '${ctx.run.service_id}' not found`);
        }
        const environmentName = parseEnvironmentName(
          ctx.input.environmentName ?? ctx.input.environment
        );
        const [env] = await db
          .select()
          .from(environments)
          .where(
            and(eq(environments.service_id, ctx.service.id), eq(environments.name, environmentName))
          )
          .limit(1);
        if (!env) {
          throw new Error(`Environment '${environmentName}' not found for service`);
        }
        const namespace = env.namespace ?? namespaceForEnvironment(environmentName);
        const { repoBranch } = await gitopsPreflight(deps, namespace, ctx);

        // Undeploy runs since 4D carry the deployment row that records the request.
        const deploymentId =
          typeof ctx.input.deploymentId === 'string' ? ctx.input.deploymentId : null;
        if (deploymentId) {
          const [dep] = await db
            .select()
            .from(deployments)
            .where(eq(deployments.id, deploymentId))
            .limit(1);
          if (!dep || dep.action !== 'undeploy' || dep.environment_id !== env.id) {
            throw new Error(`Undeploy request '${deploymentId}' not found for this environment`);
          }
          if (dep.status === 'queued') {
            await transitionDeployment(db, dep.id, 'queued', 'in_progress', {
              started_at: new Date(),
            });
          }
        }
        await ctx.saveResource('deploymentId', deploymentId);

        await ctx.saveResource('environmentId', env.id);
        await ctx.saveResource('environmentName', environmentName);
        await ctx.saveResource('namespace', namespace);
        await ctx.saveResource(
          'applicationName',
          applicationName(ctx.service.slug, environmentName)
        );
        await ctx.saveResource('gitopsBranch', repoBranch);
      },
    },
    {
      key: 'remove_manifests',
      name: UNDEPLOY_STEP_DEFINITIONS[1].name,
      run: async (ctx) => {
        const settings = resolveGitopsSettings(deps);
        const gh = requireGitHub(deps);
        const environmentName = parseEnvironmentName(ctx.resources.environmentName);
        const dir = gitopsDir(ctx.service!.slug, environmentName);
        const res = await removeGitopsDir({
          gh,
          repo: settings.repo,
          branch: String(ctx.resources.gitopsBranch),
          dir,
          message: buildCommitMessage('undeploy', ctx.service!.slug, environmentName, ctx.run.id),
          log: (m) => ctx.log('warn', m),
        });
        await ctx.saveResource('gitopsRemovalSha', res.sha);
        await ctx.log(
          'info',
          res.committed
            ? `Removed ${res.removedFiles.join(', ')} in ${settings.repo} commit ${res.sha!.slice(0, 7)}`
            : `${dir} is already absent from ${settings.repo}; no commit needed`
        );
      },
    },
    {
      key: 'wait_removed',
      name: UNDEPLOY_STEP_DEFINITIONS[2].name,
      run: async (ctx) => {
        const settings = resolveGitopsSettings(deps);
        const argoRunner = requireRunner(deps, settings.argoNamespace);
        const appName = String(ctx.resources.applicationName);
        const deadline = settings.now() + settings.timeoutMs;
        let lastLogged = '';
        for (;;) {
          const app = await getApplication(argoRunner, appName);
          if (!app) break;
          const state = describeApplication(app);
          if (state !== lastLogged) {
            await ctx.log('info', `Waiting for Argo CD to delete ${appName}: ${state}`);
            lastLogged = state;
          }
          if (settings.now() >= deadline) {
            throw new Error(
              `Timed out after ${Math.round(settings.timeoutMs / 1000)}s waiting for Application ${appName} to be deleted (${state})`
            );
          }
          await settings.sleep(settings.pollMs);
        }
        await ctx.log('info', `Application ${appName} is gone (its resources were pruned)`);
      },
    },
    {
      key: 'cleanup_resources',
      name: UNDEPLOY_STEP_DEFINITIONS[3].name,
      run: async (ctx) => {
        const runner = requireRunner(deps, String(ctx.resources.namespace));
        const slug = ctx.service!.slug;
        await runner.kubectl([
          'delete',
          'pvc',
          '-l',
          `app.kubernetes.io/instance=${slug}`,
          '--ignore-not-found=true',
        ]);
        await runner.kubectl([
          'delete',
          'secret',
          '-l',
          secretLabelSelector(slug),
          '--ignore-not-found=true',
        ]);
        // Secrets created before they carried labels (Phase 3).
        await runner.kubectl([
          'delete',
          'secret',
          `${slug}-ghcr-pull`,
          `${slug}-db-secret`,
          '--ignore-not-found=true',
        ]);
        await ctx.log('info', `Deleted PVC and secrets for ${slug} in ${ctx.resources.namespace}`);
      },
    },
    {
      key: 'cleanup_state',
      name: UNDEPLOY_STEP_DEFINITIONS[4].name,
      run: async (ctx) => {
        const environmentId = String(ctx.resources.environmentId);
        await db
          .update(environments)
          .set({
            deployed_version: null,
            deployed_image: null,
            deployed_commit_sha: null,
            gitops_revision: null,
            argocd_sync_status: null,
            argocd_health_status: null,
            argocd_message: null,
            observed_image: null,
            observed_replicas: null,
            observed_ready_replicas: null,
            observed_restarts: null,
            node_port: null,
            url: null,
            status: 'unknown',
            last_observed_at: new Date(),
            last_observed_error: null,
          })
          .where(eq(environments.id, environmentId));

        const deploymentId =
          typeof ctx.resources.deploymentId === 'string' ? ctx.resources.deploymentId : null;
        if (deploymentId) {
          await transitionDeployment(db, deploymentId, 'in_progress', 'succeeded', {
            completed_at: new Date(),
          });
        }

        await ctx.log('info', 'Cleared environment deployment state');
      },
    },
  ];
}
