import type { EnvironmentStatus } from '@forgeflow/shared-types';
import { TERMINAL_FAILURE_PHASES, type ArgoAppSummary } from './argo.js';

export interface WorkloadObservation {
  exists: boolean;
  desiredReplicas: number;
  readyReplicas: number;
  runningImage: string | null;
  /** e.g. "ImagePullBackOff: ..." when a pod is in a failing state. */
  podFailure: string | null;
}

export interface EnvironmentStatusInput {
  clusterReachable: boolean;
  previousStatus: EnvironmentStatus;
  /** Image ForgeFlow last deployed (null when nothing is deployed). */
  deployedImage: string | null;
  /** The Application, or null if it does not exist. */
  app: ArgoAppSummary | null;
  /**
   * True when the revision Argo CD compared against is the current gitops head for this
   * environment's path (i.e. Git has nothing newer for us that Argo has not seen).
   */
  revisionIsCurrent: boolean;
  workload: WorkloadObservation;
}

export interface EnvironmentStatusResult {
  status: EnvironmentStatus;
  reason: string | null;
}

const GOOD_STATUSES = new Set<EnvironmentStatus>(['healthy', 'degraded', 'drifted']);

/**
 * Pure status function for a GitOps-managed environment. First match wins:
 *  unknown  - cluster unreachable (a previous good status is kept, never overwritten)
 *  failed   - Application missing, health Degraded/Missing, a failed sync (or one Argo CD is
 *             retrying after failures), workload missing,
 *             desired 0, no ready replicas, or a pod in ImagePullBackOff/ErrImagePull/CrashLoopBackOff
 *  drifted  - OutOfSync while the compared revision is the current gitops head and no sync runs
 *  degraded - Progressing, OutOfSync for a newer revision, sync status unknown, some replicas
 *             not ready, or the running image differs from the deployed one
 *  healthy  - Synced and Healthy and the workload checks pass
 */
export function computeEnvironmentStatus(input: EnvironmentStatusInput): EnvironmentStatusResult {
  if (!input.clusterReachable) {
    return {
      status: GOOD_STATUSES.has(input.previousStatus) ? input.previousStatus : 'unknown',
      reason: 'Cluster unreachable',
    };
  }

  const { app, workload } = input;

  if (!app) return { status: 'failed', reason: 'Argo CD Application is missing' };
  // A failed operation for an older revision is stale once Argo CD reports Synced at a newer
  // one (automated sync does not run when live state already matches Git).
  const staleOperation =
    app.syncStatus === 'Synced' &&
    !!app.operationRevision &&
    !!app.revision &&
    app.operationRevision !== app.revision &&
    !app.operationRunning;
  // A failing sync is the most useful reason, so it is checked before health.
  if (app.operationRetryCount > 0) {
    // Argo CD retries failed automated syncs; the phase stays Running while it does.
    return {
      status: 'failed',
      reason: `Sync failing (retry ${app.operationRetryCount})${app.operationMessage ? `: ${app.operationMessage}` : ''}`,
    };
  }
  if (app.operationPhase && TERMINAL_FAILURE_PHASES.has(app.operationPhase) && !staleOperation) {
    return {
      status: 'failed',
      reason: `Sync ${app.operationPhase}${app.operationMessage ? `: ${app.operationMessage}` : ''}`,
    };
  }
  if (app.healthStatus === 'Degraded' || app.healthStatus === 'Missing') {
    return { status: 'failed', reason: `Argo CD health is ${app.healthStatus}` };
  }
  if (!workload.exists) return { status: 'failed', reason: 'Deployment missing from cluster' };
  if (workload.podFailure) return { status: 'failed', reason: workload.podFailure };
  if (workload.desiredReplicas === 0) {
    return { status: 'failed', reason: 'Deployment scaled to 0 replicas' };
  }
  if (workload.readyReplicas === 0) {
    return { status: 'failed', reason: `0/${workload.desiredReplicas} replicas ready` };
  }

  if (app.syncStatus === 'OutOfSync' && input.revisionIsCurrent && !app.operationRunning) {
    return { status: 'drifted', reason: 'Live state differs from Git (OutOfSync, selfHeal off)' };
  }

  if (app.healthStatus === 'Progressing') {
    return { status: 'degraded', reason: 'Argo CD health is Progressing' };
  }
  if (app.syncStatus === 'OutOfSync') {
    return { status: 'degraded', reason: 'Waiting for Argo CD to apply a newer Git revision' };
  }
  if (app.syncStatus !== 'Synced') {
    return { status: 'degraded', reason: `Argo CD sync status is ${app.syncStatus ?? 'unknown'}` };
  }
  if (workload.readyReplicas < workload.desiredReplicas) {
    return {
      status: 'degraded',
      reason: `Ready replicas ${workload.readyReplicas}/${workload.desiredReplicas}`,
    };
  }
  if (input.deployedImage && workload.runningImage !== input.deployedImage) {
    return {
      status: 'degraded',
      reason: `Running image '${workload.runningImage ?? 'none'}' differs from deployed image '${input.deployedImage}'`,
    };
  }
  if (app.healthStatus !== 'Healthy') {
    return { status: 'degraded', reason: `Argo CD health is ${app.healthStatus ?? 'unknown'}` };
  }
  return { status: 'healthy', reason: null };
}
