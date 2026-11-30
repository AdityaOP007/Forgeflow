import { eq, isNotNull } from 'drizzle-orm';
import type { EnvironmentName } from '@forgeflow/shared-types';
import { db } from '../db/client.js';
import { environments, services } from '../db/schema.js';
import type { GitHubClient } from '../github/types.js';
import { describeApplication, listApplications, type ArgoAppSummary } from '../gitops/argo.js';
import {
  applicationName,
  DEFAULT_ARGOCD_NAMESPACE,
  DEFAULT_GITOPS_REPO,
  gitopsDir,
  namespaceForEnvironment,
} from '../gitops/paths.js';
import { isRevisionCurrentForPath } from '../gitops/repo.js';
import { computeEnvironmentStatus, type WorkloadObservation } from '../gitops/status.js';
import { redactSecrets } from '../utils/redact.js';
import type { K8sRunner } from './exec.js';

export interface K8sDeploymentItem {
  metadata?: {
    name?: string;
    labels?: Record<string, string>;
  };
  spec?: {
    replicas?: number;
    template?: {
      spec?: {
        containers?: Array<{ image?: string }>;
      };
    };
  };
  status?: {
    replicas?: number;
    readyReplicas?: number;
  };
}

export interface K8sPodItem {
  metadata?: {
    name?: string;
    labels?: Record<string, string>;
  };
  spec?: {
    containers?: Array<{ image?: string }>;
  };
  status?: {
    containerStatuses?: Array<{
      restartCount?: number;
      state?: {
        waiting?: { reason?: string; message?: string };
        terminated?: { reason?: string; message?: string };
      };
      lastState?: {
        terminated?: { reason?: string; message?: string };
      };
    }>;
  };
}

const FAILURE_POD_REASONS = new Set(['ImagePullBackOff', 'ErrImagePull', 'CrashLoopBackOff']);

export function extractPodFailureReason(pods: K8sPodItem[]): string | null {
  for (const pod of pods) {
    const statuses = pod.status?.containerStatuses ?? [];
    for (const cs of statuses) {
      const waitingReason = cs.state?.waiting?.reason;
      if (waitingReason && FAILURE_POD_REASONS.has(waitingReason)) {
        const msg = cs.state?.waiting?.message;
        return msg ? `${waitingReason}: ${redactSecrets(msg)}` : waitingReason;
      }
      const termReason = cs.state?.terminated?.reason;
      if (termReason && FAILURE_POD_REASONS.has(termReason)) {
        const msg = cs.state?.terminated?.message;
        return msg ? `${termReason}: ${redactSecrets(msg)}` : termReason;
      }
    }
  }
  return null;
}

/**
 * Failure (CrashLoopBackOff, ImagePullBackOff, ErrImagePull) of pods running `image`, so a
 * deploy is judged by its own new pods, not by an older pod that is being replaced.
 */
export function podFailureForImage(pods: K8sPodItem[], image: string): string | null {
  return extractPodFailureReason(pods.filter((p) => p.spec?.containers?.[0]?.image === image));
}

/** Pods of the service's application Deployment in the runner's namespace. */
export async function listServicePods(
  runner: K8sRunner,
  serviceSlug: string
): Promise<K8sPodItem[]> {
  const res = await runner.kubectl(['get', 'pods', '-o', 'json']);
  return servicePods((JSON.parse(res.stdout) as { items?: K8sPodItem[] }).items ?? [], serviceSlug);
}

/** Pods of the service's application Deployment (not its Postgres StatefulSet). */
export function servicePods(pods: K8sPodItem[], serviceSlug: string): K8sPodItem[] {
  return pods.filter(
    (p) =>
      p.metadata?.labels?.['app.kubernetes.io/name'] === serviceSlug ||
      (p.metadata?.name?.startsWith(`${serviceSlug}-`) &&
        !p.metadata?.name?.startsWith(`${serviceSlug}-postgres-`))
  );
}

export function sumRestarts(pods: K8sPodItem[]): number {
  return pods.reduce(
    (total, p) =>
      total + (p.status?.containerStatuses ?? []).reduce((n, cs) => n + (cs.restartCount ?? 0), 0),
    0
  );
}

export interface ServiceWorkload extends WorkloadObservation {
  restarts: number;
}

export function buildWorkloadObservation(
  deployment: K8sDeploymentItem | null,
  pods: K8sPodItem[]
): ServiceWorkload {
  return {
    exists: deployment !== null,
    desiredReplicas: deployment ? (deployment.spec?.replicas ?? 1) : 0,
    readyReplicas: deployment?.status?.readyReplicas ?? 0,
    runningImage: deployment?.spec?.template?.spec?.containers?.[0]?.image ?? null,
    podFailure: extractPodFailureReason(pods),
    restarts: sumRestarts(pods),
  };
}

async function listNamespaceWorkloads(
  runner: K8sRunner
): Promise<{ deployments: K8sDeploymentItem[]; pods: K8sPodItem[] }> {
  const depRes = await runner.kubectl(['get', 'deployments', '-o', 'json']);
  const deployments = (JSON.parse(depRes.stdout) as { items?: K8sDeploymentItem[] }).items ?? [];
  let pods: K8sPodItem[] = [];
  try {
    const podRes = await runner.kubectl(['get', 'pods', '-o', 'json']);
    pods = (JSON.parse(podRes.stdout) as { items?: K8sPodItem[] }).items ?? [];
  } catch {
    pods = [];
  }
  return { deployments, pods };
}

/** Observes one service's Deployment and pods in the runner's namespace. */
export async function observeServiceWorkload(
  runner: K8sRunner,
  serviceSlug: string
): Promise<ServiceWorkload> {
  const { deployments, pods } = await listNamespaceWorkloads(runner);
  const deployment = deployments.find((d) => d.metadata?.name === serviceSlug) ?? null;
  return buildWorkloadObservation(deployment, servicePods(pods, serviceSlug));
}

export interface ReconcileDeps {
  getK8sRunner: (namespace: string) => K8sRunner | null;
  getGitHubClient?: () => GitHubClient | null;
  getGitopsRepo?: () => string;
  getArgoNamespace?: () => string;
}

export interface ReconcileResult {
  checked: number;
  updated: number;
  errors: number;
}

/**
 * Reconciles deployed environments with Argo CD Applications and live workloads, writing
 * status, argocd_* columns, observed_restarts and last_observed_*.
 */
export async function reconcileEnvironments(deps: ReconcileDeps): Promise<ReconcileResult> {
  const deployedEnvs = await db
    .select({ env: environments, serviceSlug: services.slug })
    .from(environments)
    .innerJoin(services, eq(environments.service_id, services.id))
    .where(isNotNull(environments.deployed_commit_sha));

  if (deployedEnvs.length === 0) return { checked: 0, updated: 0, errors: 0 };

  const now = new Date();
  const argoNamespace = deps.getArgoNamespace?.() ?? DEFAULT_ARGOCD_NAMESPACE;
  const gitopsRepo = deps.getGitopsRepo?.() ?? DEFAULT_GITOPS_REPO;
  const gh = deps.getGitHubClient?.() ?? null;

  const markUnreachable = async (envRow: typeof environments.$inferSelect, msg: string) => {
    const result = computeEnvironmentStatus({
      clusterReachable: false,
      previousStatus: envRow.status,
      deployedImage: envRow.deployed_image,
      app: null,
      revisionIsCurrent: false,
      workload: {
        exists: false,
        desiredReplicas: 0,
        readyReplicas: 0,
        runningImage: null,
        podFailure: null,
      },
    });
    await db
      .update(environments)
      .set({
        status: result.status,
        last_observed_at: now,
        last_observed_error: `Cluster unreachable: ${redactSecrets(msg)}`.slice(0, 500),
      })
      .where(eq(environments.id, envRow.id));
  };

  let apps: Map<string, ArgoAppSummary>;
  try {
    const argoRunner = deps.getK8sRunner(argoNamespace);
    if (!argoRunner) throw new Error('Kubernetes worker kubeconfig is not configured');
    apps = new Map((await listApplications(argoRunner)).map((a) => [a.name, a]));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    for (const { env } of deployedEnvs) await markUnreachable(env, msg);
    return { checked: deployedEnvs.length, updated: 0, errors: deployedEnvs.length };
  }

  // Current gitops HEAD (once per cycle) so drift compares against the newest Git state.
  let repoHeadSha: string | null = null;
  if (gh) {
    try {
      const repo = await gh.getRepository(gitopsRepo);
      repoHeadSha = (await gh.getHeadCommit(gitopsRepo, repo.defaultBranch || 'main')).sha;
    } catch {
      repoHeadSha = null;
    }
  }

  const workloadsByNamespace = new Map<
    string,
    { deployments: K8sDeploymentItem[]; pods: K8sPodItem[] } | Error
  >();
  let updated = 0;
  let errors = 0;

  for (const { env, serviceSlug } of deployedEnvs) {
    const envName = env.name as EnvironmentName;
    const namespace = env.namespace ?? namespaceForEnvironment(envName);
    if (!workloadsByNamespace.has(namespace)) {
      try {
        const runner = deps.getK8sRunner(namespace);
        if (!runner) throw new Error('Kubernetes worker kubeconfig is not configured');
        workloadsByNamespace.set(namespace, await listNamespaceWorkloads(runner));
      } catch (err) {
        workloadsByNamespace.set(namespace, err instanceof Error ? err : new Error(String(err)));
      }
    }
    const workloads = workloadsByNamespace.get(namespace)!;
    if (workloads instanceof Error) {
      await markUnreachable(env, workloads.message);
      errors++;
      continue;
    }

    const app = apps.get(applicationName(serviceSlug, envName)) ?? null;
    const deployment = workloads.deployments.find((d) => d.metadata?.name === serviceSlug) ?? null;
    const workload = buildWorkloadObservation(deployment, servicePods(workloads.pods, serviceSlug));

    // Without GitHub access, fall back to "Argo is at ForgeFlow's last deploy commit".
    let revisionIsCurrent = !!app?.revision && app.revision === env.gitops_revision;
    if (gh && repoHeadSha) {
      try {
        revisionIsCurrent = await isRevisionCurrentForPath(
          gh,
          gitopsRepo,
          app?.revision ?? null,
          repoHeadSha,
          gitopsDir(serviceSlug, envName)
        );
      } catch {
        // keep the fallback
      }
    }

    const result = computeEnvironmentStatus({
      clusterReachable: true,
      previousStatus: env.status,
      deployedImage: env.deployed_image,
      app,
      revisionIsCurrent,
      workload,
    });

    await db
      .update(environments)
      .set({
        status: result.status,
        argocd_sync_status: app?.syncStatus ?? null,
        argocd_health_status: app?.healthStatus ?? null,
        argocd_message: app && result.status !== 'healthy' ? describeApplication(app) : null,
        observed_image: workload.runningImage,
        observed_replicas: workload.exists ? workload.desiredReplicas : 0,
        observed_ready_replicas: workload.readyReplicas,
        observed_restarts: workload.restarts,
        last_observed_at: now,
        last_observed_error: result.reason,
      })
      .where(eq(environments.id, env.id));
    updated++;
  }

  return { checked: deployedEnvs.length, updated, errors };
}
