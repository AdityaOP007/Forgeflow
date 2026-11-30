import fs from 'fs';
import path from 'path';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { PUBLISH_JOB_NAME, type EnvironmentName } from '@forgeflow/shared-types';
import { db } from '../../db/client.js';
import { ciRuns, deployments, environments } from '../../db/schema.js';
import { transitionDeployment } from '../../deployments/state-machine.js';
import type { GitHubClient } from '../../github/types.js';
import type { K8sRunner } from '../../k8s/exec.js';
import {
  checkHttpHealth,
  ensureDbSecret,
  ensureGhcrPullSecret,
  getClusterDeploymentInfo,
  renderServiceManifests,
  SERVICE_CHART_PATH,
} from '../../k8s/helm.js';
import { allocateEnvironmentNodePort } from '../../k8s/nodeport.js';
import {
  listServicePods,
  observeServiceWorkload,
  podFailureForImage,
} from '../../k8s/reconciler.js';
import { parseGitHubRepoUrl } from '../../modules/ci/service.js';
import { redactSecrets } from '../../utils/redact.js';
import {
  applicationSetExists,
  checkArgoPodsReady,
  describeApplication,
  getApplication,
  recentWarningEvents,
  requestRefresh,
  TERMINAL_FAILURE_PHASES,
  type ArgoAppSummary,
} from '../../gitops/argo.js';
import {
  applicationName,
  buildCommitMessage,
  buildConfigJson,
  DEFAULT_APPLICATIONSET_NAME,
  DEFAULT_ARGOCD_NAMESPACE,
  DEFAULT_GITOPS_REPO,
  gitopsDir,
  namespaceForEnvironment,
} from '../../gitops/paths.js';
import { createRevisionMatcher, writeGitopsFiles } from '../../gitops/repo.js';
import { computeEnvironmentStatus } from '../../gitops/status.js';
import { templateSupportsMetrics } from '../../templates/registry.js';
import type { Step, StepContext } from '../executor.js';

export const DEPLOY_STEP_DEFINITIONS: ReadonlyArray<{ key: string; name: string }> = [
  { key: 'preflight', name: 'Preflight checks & CI verification' },
  { key: 'prepare', name: 'Prepare secrets & NodePort in target namespace' },
  { key: 'render', name: 'Render manifests (helm template)' },
  { key: 'commit', name: 'Commit manifests to the GitOps repository' },
  { key: 'sync_wait', name: 'Wait for Argo CD sync & health' },
  { key: 'verify', name: 'Verify workload image, readiness & HTTP health' },
];

export interface GitopsDeps {
  /** Runner bound to a namespace (an environment namespace or the Argo CD namespace). */
  getK8sRunner: (namespace: string) => K8sRunner | null;
  getGitHubClient?: () => GitHubClient | null;
  getGitopsRepo?: () => string;
  getArgoNamespace?: () => string;
  getApplicationSetName?: () => string;
  /** Overall wait for Argo CD (sync and Application removal), seconds. */
  getDeployTimeoutSeconds?: () => number;
  getPollIntervalMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface DeployStepsDeps extends GitopsDeps {
  getGhcrCredentials: () => { username: string; token: string } | null;
  getExpectedOrg?: () => string | null;
  getChartPath?: () => string;
  checkHttp?: typeof checkHttpHealth;
}

const IMAGE_REF_REGEX = /^ghcr\.io\/[a-z0-9._-]+\/[a-z0-9._-]+:[0-9a-f]{40}$/;
const ENV_NAMES = new Set<EnvironmentName>(['development', 'staging', 'production']);
const REFRESH_EVERY_MS = 30_000;
/** Fail a deploy once Argo CD has retried our sync this many times (tolerates one blip). */
export const SYNC_RETRY_FAILURE_THRESHOLD = 2;
/**
 * Fail a deploy once the NEW pods have been crash-looping or unable to pull their image for
 * this long. Argo CD keeps reporting Progressing for such a Deployment until its progress
 * deadline (10 minutes), so without this a broken release only fails at the timeout.
 */
export const POD_FAILURE_GRACE_MS = 60_000;

export function buildImageRef(
  org: string,
  repo: string,
  commitSha: string
): {
  repository: string;
  image: string;
} {
  const repository = `ghcr.io/${org.toLowerCase()}/${repo.toLowerCase()}`;
  return {
    repository,
    image: `${repository}:${commitSha}`,
  };
}

export function resolveGitopsSettings(deps: GitopsDeps) {
  return {
    repo: deps.getGitopsRepo?.() ?? DEFAULT_GITOPS_REPO,
    argoNamespace: deps.getArgoNamespace?.() ?? DEFAULT_ARGOCD_NAMESPACE,
    applicationSet: deps.getApplicationSetName?.() ?? DEFAULT_APPLICATIONSET_NAME,
    timeoutMs: (deps.getDeployTimeoutSeconds?.() ?? 600) * 1000,
    pollMs: deps.getPollIntervalMs?.() ?? 5000,
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    now: deps.now ?? (() => Date.now()),
  };
}

export function requireRunner(deps: GitopsDeps, namespace: string): K8sRunner {
  const runner = deps.getK8sRunner(namespace);
  if (!runner) throw new Error('Kubernetes worker kubeconfig is not configured');
  return runner;
}

export function requireGitHub(deps: GitopsDeps): GitHubClient {
  const gh = deps.getGitHubClient?.() ?? null;
  if (!gh) throw new Error('GitHub App is not configured; the GitOps repository is unreachable');
  return gh;
}

export function parseEnvironmentName(raw: unknown): EnvironmentName {
  const name = String(raw ?? 'development') as EnvironmentName;
  if (!ENV_NAMES.has(name)) throw new Error(`Invalid environment '${String(raw)}'`);
  return name;
}

/** Shared preflight: cluster, GitOps repo, Argo CD pods and ApplicationSet. */
export async function gitopsPreflight(
  deps: GitopsDeps,
  namespace: string,
  ctx: StepContext
): Promise<{ repoBranch: string }> {
  const settings = resolveGitopsSettings(deps);
  const envRunner = requireRunner(deps, namespace);
  try {
    await envRunner.kubectl(['version', '--output=json']);
  } catch (err) {
    throw new Error(
      `Kubernetes cluster is not reachable: ${redactSecrets(err instanceof Error ? err.message : String(err))}`
    );
  }

  const gh = requireGitHub(deps);
  let repoBranch: string;
  try {
    const repo = await gh.getRepository(settings.repo);
    repoBranch = repo.defaultBranch || 'main';
  } catch (err) {
    throw new Error(
      `GitOps repository '${settings.repo}' is not reachable: ${redactSecrets(err instanceof Error ? err.message : String(err))}`
    );
  }

  const argoRunner = requireRunner(deps, settings.argoNamespace);
  const problems = await checkArgoPodsReady(argoRunner);
  if (problems.length > 0) {
    throw new Error(`Argo CD is not ready: ${problems.join(', ')}`);
  }
  if (!(await applicationSetExists(argoRunner, settings.applicationSet))) {
    throw new Error(
      `ApplicationSet '${settings.applicationSet}' not found in '${settings.argoNamespace}' (run pnpm gitops:apply)`
    );
  }
  await ctx.log(
    'info',
    `Preflight: cluster reachable, GitOps repo '${settings.repo}' (${repoBranch}) reachable, Argo CD ready, ApplicationSet '${settings.applicationSet}' present`
  );
  return { repoBranch };
}

async function observeEnvironmentAfterFailure(
  deps: DeployStepsDeps,
  environmentId: string,
  namespace: string,
  serviceSlug: string,
  app: ArgoAppSummary | null
): Promise<void> {
  try {
    const runner = requireRunner(deps, namespace);
    const [env] = await db
      .select()
      .from(environments)
      .where(eq(environments.id, environmentId))
      .limit(1);
    if (!env) return;
    const workload = await observeServiceWorkload(runner, serviceSlug);
    const result = computeEnvironmentStatus({
      clusterReachable: true,
      previousStatus: env.status,
      deployedImage: env.deployed_image,
      app,
      revisionIsCurrent: false,
      workload,
    });
    await db
      .update(environments)
      .set({
        status: env.deployed_commit_sha ? result.status : 'failed',
        argocd_sync_status: app?.syncStatus ?? null,
        argocd_health_status: app?.healthStatus ?? null,
        argocd_message: app ? describeApplication(app) : null,
        observed_image: workload.runningImage,
        observed_replicas: workload.exists ? workload.desiredReplicas : 0,
        observed_ready_replicas: workload.readyReplicas,
        observed_restarts: workload.restarts,
        last_observed_at: new Date(),
        last_observed_error: result.reason,
      })
      .where(eq(environments.id, environmentId));
  } catch {
    // Observation is best effort; the step error is what matters.
  }
}

export function createDeploySteps(deps: DeployStepsDeps): Step[] {
  const httpHealth = deps.checkHttp ?? checkHttpHealth;

  return [
    {
      key: 'preflight',
      name: DEPLOY_STEP_DEFINITIONS[0].name,
      run: async (ctx) => {
        if (!ctx.service) {
          throw new Error(`Service '${ctx.run.service_id}' not found`);
        }
        if (ctx.service.provisioning_status !== 'ready') {
          throw new Error(`Service '${ctx.service.slug}' is not ready for deployment`);
        }

        const deploymentId = String(ctx.input.deploymentId ?? '');
        const commitSha = String(ctx.input.commitSha ?? '').toLowerCase();
        const environmentName = parseEnvironmentName(
          ctx.input.environment ?? ctx.input.environmentName
        );
        const namespace = namespaceForEnvironment(environmentName);

        if (!deploymentId || !/^[0-9a-f]{40}$/.test(commitSha)) {
          throw new Error('Invalid deploy workflow input: missing deploymentId or commitSha');
        }

        // Chart present
        const chartPath = deps.getChartPath?.() ?? SERVICE_CHART_PATH;
        if (!fs.existsSync(path.join(chartPath, 'Chart.yaml'))) {
          throw new Error(`Helm chart not found at '${chartPath}'`);
        }

        // GHCR credentials present (names only!)
        const ghcr = deps.getGhcrCredentials();
        if (!ghcr || !ghcr.username || !ghcr.token) {
          throw new Error(
            'Missing required environment variables: GHCR_PULL_USERNAME and GHCR_PULL_TOKEN (see docs/ghcr-setup.md)'
          );
        }

        // Image reference validation
        const parsedRepo = parseGitHubRepoUrl(
          ctx.service.repository_url,
          deps.getExpectedOrg?.() ?? null
        );
        if (!parsedRepo) {
          throw new Error(`Service '${ctx.service.slug}' has no valid GitHub repository URL`);
        }
        const { repository, image } = buildImageRef(parsedRepo.org, parsedRepo.repo, commitSha);
        if (!IMAGE_REF_REGEX.test(image)) {
          throw new Error(`Invalid container image reference '${image}'`);
        }

        // Cluster, GitOps repo, Argo CD pods, ApplicationSet
        const { repoBranch } = await gitopsPreflight(deps, namespace, ctx);

        // CI re-check (DB + live GitHub)
        const matchingRuns = await db
          .select()
          .from(ciRuns)
          .where(
            and(
              eq(ciRuns.service_id, ctx.service.id),
              eq(ciRuns.head_sha, commitSha),
              eq(ciRuns.head_branch, 'main'),
              eq(ciRuns.status, 'completed'),
              eq(ciRuns.conclusion, 'success')
            )
          );

        let ciVerified = matchingRuns.some(
          (r) =>
            Array.isArray(r.jobs) &&
            r.jobs.some((j) => j.name === PUBLISH_JOB_NAME && j.conclusion === 'success')
        );

        const ghClient = requireGitHub(deps);
        const remoteRuns = await ghClient.listWorkflowRuns(parsedRepo.repo, {
          branch: 'main',
          headSha: commitSha,
          perPage: 10,
        });
        const greenRun = remoteRuns.find(
          (r) => r.status === 'completed' && r.conclusion === 'success'
        );
        if (!greenRun) {
          ciVerified = false;
        } else {
          const remoteJobs = await ghClient.listWorkflowJobs(
            parsedRepo.repo,
            greenRun.id,
            greenRun.runAttempt
          );
          ciVerified = remoteJobs.some(
            (j) => j.name === PUBLISH_JOB_NAME && j.conclusion === 'success'
          );
        }

        if (!ciVerified) {
          throw new Error(
            `Commit ${commitSha.slice(0, 7)} does not have a completed green CI run with '${PUBLISH_JOB_NAME}' on main`
          );
        }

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

        const [dep] = await db
          .select()
          .from(deployments)
          .where(eq(deployments.id, deploymentId))
          .limit(1);
        if (!dep) {
          throw new Error(`Deployment '${deploymentId}' not found`);
        }
        if (dep.status === 'queued') {
          await transitionDeployment(db, dep.id, 'queued', 'in_progress', {
            started_at: new Date(),
          });
        }

        await ctx.saveResource('deploymentId', dep.id);
        await ctx.saveResource('rollbackOf', dep.rollback_of ?? null);
        await ctx.saveResource('environmentId', env.id);
        await ctx.saveResource('environmentName', environmentName);
        await ctx.saveResource('namespace', namespace);
        await ctx.saveResource(
          'applicationName',
          applicationName(ctx.service.slug, environmentName)
        );
        await ctx.saveResource('gitopsBranch', repoBranch);
        await ctx.saveResource('releaseName', ctx.service.slug);
        await ctx.saveResource('imageRepository', repository);
        await ctx.saveResource('image', image);
        await ctx.saveResource('commitSha', commitSha);
        await ctx.saveResource('chartPath', chartPath);
      },
    },
    {
      key: 'prepare',
      name: DEPLOY_STEP_DEFINITIONS[1].name,
      run: async (ctx) => {
        const namespace = String(ctx.resources.namespace);
        const runner = requireRunner(deps, namespace);
        const ghcr = deps.getGhcrCredentials();
        if (!ghcr) {
          throw new Error(
            'Missing required environment variables: GHCR_PULL_USERNAME and GHCR_PULL_TOKEN (see docs/ghcr-setup.md)'
          );
        }

        const environmentId = String(ctx.resources.environmentId);
        const { nodePort, url } = await allocateEnvironmentNodePort(environmentId);
        const slug = ctx.service!.slug;
        const ghcrSecretName = `${slug}-ghcr-pull`;
        const dbSecretName = `${slug}-db-secret`;

        await db
          .update(environments)
          .set({ cluster: 'kind-forgeflow', namespace })
          .where(eq(environments.id, environmentId));

        await ctx.log('info', `Allocated NodePort ${nodePort} (${url})`);
        await ensureGhcrPullSecret(runner, ghcrSecretName, slug, ghcr.username, ghcr.token);
        await ensureDbSecret(runner, dbSecretName, slug);
        await ctx.log(
          'info',
          `Ensured secrets ${ghcrSecretName} and ${dbSecretName} in namespace ${namespace}`
        );

        await ctx.saveResource('nodePort', nodePort);
        await ctx.saveResource('url', url);
        await ctx.saveResource('ghcrSecretName', ghcrSecretName);
        await ctx.saveResource('dbSecretName', dbSecretName);
      },
    },
    {
      key: 'render',
      name: DEPLOY_STEP_DEFINITIONS[2].name,
      run: async (ctx) => {
        const namespace = String(ctx.resources.namespace);
        const runner = requireRunner(deps, namespace);
        const environmentName = parseEnvironmentName(ctx.resources.environmentName);
        const commitSha = String(ctx.resources.commitSha);
        const nodePort = Number(ctx.resources.nodePort);
        const ghcr = deps.getGhcrCredentials();

        const manifests = await renderServiceManifests(
          runner,
          {
            releaseName: String(ctx.resources.releaseName),
            serviceSlug: ctx.service!.slug,
            environment: environmentName,
            imageRepository: String(ctx.resources.imageRepository),
            imageTag: commitSha,
            imagePullSecretName: String(ctx.resources.ghcrSecretName),
            dbSecretName: String(ctx.resources.dbSecretName),
            nodePort,
            commitSha,
            chartPath: String(ctx.resources.chartPath ?? SERVICE_CHART_PATH),
            metricsEnabled: templateSupportsMetrics(ctx.service!.template_version),
          },
          ghcr ? [ghcr.token] : []
        );
        const configJson = buildConfigJson({
          service: ctx.service!.slug,
          environment: environmentName,
          namespace,
          nodePort,
        });

        await ctx.saveResource('manifests', manifests);
        await ctx.saveResource('configJson', configJson);
        await ctx.log(
          'info',
          `Rendered ${manifests.split(/^---$/m).length - 1} manifest documents (no Secret objects)`
        );
      },
    },
    {
      key: 'commit',
      name: DEPLOY_STEP_DEFINITIONS[3].name,
      run: async (ctx) => {
        const settings = resolveGitopsSettings(deps);
        const gh = requireGitHub(deps);
        const environmentName = parseEnvironmentName(ctx.resources.environmentName);
        const commitSha = String(ctx.resources.commitSha);
        const dir = gitopsDir(ctx.service!.slug, environmentName);
        const result = await writeGitopsFiles({
          gh,
          repo: settings.repo,
          branch: String(ctx.resources.gitopsBranch),
          dir,
          files: {
            [`${dir}/manifests.yaml`]: String(ctx.resources.manifests),
            [`${dir}/config.json`]: String(ctx.resources.configJson),
          },
          message: buildCommitMessage(
            'deploy',
            ctx.service!.slug,
            environmentName,
            ctx.run.id,
            commitSha
          ),
          log: (m) => ctx.log('warn', m),
        });

        const deploymentId = String(ctx.resources.deploymentId);
        await db
          .update(deployments)
          .set({ gitops_commit_sha: result.sha })
          .where(eq(deployments.id, deploymentId));
        await ctx.saveResource('gitopsCommitSha', result.sha);
        await ctx.log(
          'info',
          result.committed
            ? `Committed ${dir} to ${settings.repo} as ${result.sha.slice(0, 7)}`
            : `GitOps repo already holds this content for ${dir}; reusing ${result.sha.slice(0, 7)}`
        );
      },
    },
    {
      key: 'sync_wait',
      name: DEPLOY_STEP_DEFINITIONS[4].name,
      run: async (ctx) => {
        const settings = resolveGitopsSettings(deps);
        const argoRunner = requireRunner(deps, settings.argoNamespace);
        const namespace = String(ctx.resources.namespace);
        const envRunner = requireRunner(deps, namespace);
        const appName = String(ctx.resources.applicationName);
        const expected = String(ctx.resources.gitopsCommitSha);
        const environmentName = parseEnvironmentName(ctx.resources.environmentName);
        const matches = createRevisionMatcher(
          deps.getGitHubClient?.() ?? null,
          settings.repo,
          gitopsDir(ctx.service!.slug, environmentName)
        );

        const deadline = settings.now() + settings.timeoutMs;
        let lastRefresh = 0;
        let app: ArgoAppSummary | null = null;
        let lastLogged = '';
        let podsFailingSince: number | null = null;
        const image = String(ctx.resources.image);

        const fail = async (reason: string): Promise<never> => {
          const events = await recentWarningEvents(envRunner, ctx.service!.slug);
          await observeEnvironmentAfterFailure(
            deps,
            String(ctx.resources.environmentId),
            namespace,
            ctx.service!.slug,
            app
          );
          const detail = [reason, describeApplication(app)];
          if (events.length > 0) detail.push(`warning events: ${events.join(' | ')}`);
          throw new Error(redactSecrets(detail.join('. ')).slice(0, 1800));
        };

        for (;;) {
          app = await getApplication(argoRunner, appName);
          if (app) {
            const revOk = await matches(app.revision, expected);
            const opOk = await matches(app.operationRevision, expected);
            if (!revOk && settings.now() - lastRefresh >= REFRESH_EVERY_MS) {
              await requestRefresh(argoRunner, appName);
              lastRefresh = settings.now();
            }
            if (opOk && app.operationPhase && TERMINAL_FAILURE_PHASES.has(app.operationPhase)) {
              await fail(`Argo CD sync ${app.operationPhase}`);
            }
            if (opOk && app.operationRetryCount >= SYNC_RETRY_FAILURE_THRESHOLD) {
              await fail(`Argo CD sync is failing (retried ${app.operationRetryCount} times)`);
            }
            // Done when Argo compared our revision and live state matches it: either our sync
            // operation succeeded, or no sync was needed (live already matched) and none runs.
            const applied =
              (opOk && app.operationPhase === 'Succeeded') ||
              (!opOk && !app.operationRunning && app.syncStatus === 'Synced');
            if (revOk && applied) {
              if (app.healthStatus === 'Degraded') await fail('Argo CD health is Degraded');
              if (app.syncStatus === 'Synced' && app.healthStatus === 'Healthy') break;
              let podFailure: string | null = null;
              try {
                podFailure = podFailureForImage(
                  await listServicePods(envRunner, ctx.service!.slug),
                  image
                );
              } catch {
                podFailure = null; // observation is best effort; the timeout still applies
              }
              if (!podFailure) {
                podsFailingSince = null;
              } else {
                podsFailingSince ??= settings.now();
                if (settings.now() - podsFailingSince >= POD_FAILURE_GRACE_MS) {
                  await fail(
                    `New pods running ${image.split(':').pop()!.slice(0, 7)} are failing (${podFailure}) for ${Math.round((settings.now() - podsFailingSince) / 1000)}s`
                  );
                }
              }
            }
          }
          const state = describeApplication(app);
          if (state !== lastLogged) {
            await ctx.log('info', `Waiting for ${appName}: ${state}`);
            lastLogged = state;
          }
          if (settings.now() >= deadline) {
            await fail(
              `Timed out after ${Math.round(settings.timeoutMs / 1000)}s waiting for Argo CD to sync ${appName} to ${expected.slice(0, 7)}`
            );
          }
          await settings.sleep(settings.pollMs);
        }

        const deploymentId = String(ctx.resources.deploymentId);
        await db
          .update(deployments)
          .set({ argocd_sync_status: app.syncStatus, argocd_health_status: app.healthStatus })
          .where(eq(deployments.id, deploymentId));
        await ctx.saveResource('argocdSyncStatus', app.syncStatus);
        await ctx.saveResource('argocdHealthStatus', app.healthStatus);
        await ctx.log(
          'info',
          `${appName} Synced and Healthy at ${(app.revision ?? '').slice(0, 7)} (operation ${app.operationPhase})`
        );
      },
    },
    {
      key: 'verify',
      name: DEPLOY_STEP_DEFINITIONS[5].name,
      run: async (ctx) => {
        const deploymentId = String(ctx.resources.deploymentId);
        const environmentId = String(ctx.resources.environmentId);
        const namespace = String(ctx.resources.namespace);
        const commitSha = String(ctx.resources.commitSha);
        const image = String(ctx.resources.image);
        const gitopsCommitSha = String(ctx.resources.gitopsCommitSha);
        const rollbackOf =
          typeof ctx.resources.rollbackOf === 'string' ? ctx.resources.rollbackOf : null;
        const runner = requireRunner(deps, namespace);

        const clusterInfo = await getClusterDeploymentInfo(runner, ctx.service!.slug);
        if (!clusterInfo.exists || clusterInfo.readyReplicas < 1) {
          throw new Error(
            `Deployment '${ctx.service!.slug}' is not ready in ${namespace} (readyReplicas=${clusterInfo.readyReplicas})`
          );
        }
        if (clusterInfo.image !== image) {
          throw new Error(
            `Cluster image mismatch: expected '${image}', got '${clusterInfo.image ?? 'none'}'`
          );
        }

        const url = String(ctx.resources.url);
        const health = await httpHealth(url);
        if (!health.ok) {
          throw new Error(`HTTP health verification failed at ${url}: ${health.error}`);
        }

        const now = new Date();
        await db
          .update(environments)
          .set({
            cluster: 'kind-forgeflow',
            namespace,
            deployed_version: commitSha.slice(0, 7),
            deployed_image: image,
            deployed_commit_sha: commitSha,
            gitops_revision: gitopsCommitSha,
            argocd_sync_status: (ctx.resources.argocdSyncStatus as string | undefined) ?? null,
            argocd_health_status: (ctx.resources.argocdHealthStatus as string | undefined) ?? null,
            argocd_message: null,
            observed_image: clusterInfo.image,
            observed_replicas: clusterInfo.replicas,
            observed_ready_replicas: clusterInfo.readyReplicas,
            last_observed_at: now,
            last_observed_error: null,
            status: 'healthy',
          })
          .where(eq(environments.id, environmentId));

        if (rollbackOf) {
          // Only the previously current succeeded deployment becomes rolled_back;
          // the rollback target stays succeeded and can be rolled back to again.
          const [previouslyCurrent] = await db
            .select({ id: deployments.id })
            .from(deployments)
            .where(
              and(
                eq(deployments.environment_id, environmentId),
                eq(deployments.status, 'succeeded'),
                inArray(deployments.action, ['deploy', 'rollback']),
                ne(deployments.id, deploymentId),
                ne(deployments.id, rollbackOf)
              )
            )
            .orderBy(desc(deployments.created_at))
            .limit(1);

          if (previouslyCurrent) {
            await transitionDeployment(db, previouslyCurrent.id, 'succeeded', 'rolled_back');
          }
        }

        await transitionDeployment(db, deploymentId, 'in_progress', 'succeeded', {
          completed_at: now,
        });

        await ctx.log(
          'info',
          `Verified ${ctx.service!.slug} healthy at ${url} with commit ${commitSha.slice(0, 7)} (gitops ${gitopsCommitSha.slice(0, 7)})`
        );
      },
    },
  ];
}
