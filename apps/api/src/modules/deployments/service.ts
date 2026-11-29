import { and, count, desc, eq, inArray } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  APPROVAL_REQUIRED_ENVIRONMENTS,
  PUBLISH_JOB_NAME,
  type ApprovalDecision,
  type DeploymentAction,
  type DeploymentApprovalSummary,
  type DeployServiceInput,
  type DeployServiceResponse,
  type DeploymentItem,
  type DeploymentStatus,
  type ListDeploymentsQuery,
  type PaginatedResponse,
  type EnvironmentName,
  type RollbackDeploymentInput,
  type SyncEnvironmentResponse,
  type UndeployServiceResponse,
} from '@forgeflow/shared-types';
import { db } from '../../db/client.js';
import { approvals, ciRuns, deployments, environments, services, users } from '../../db/schema.js';
import { enqueue } from '../../workflows/queue.js';
import { DEPLOY_STEP_DEFINITIONS } from '../../workflows/steps/deploy.js';
import { UNDEPLOY_STEP_DEFINITIONS } from '../../workflows/steps/undeploy.js';
import { SYNC_STEP_DEFINITIONS } from '../../workflows/steps/sync.js';
import { namespaceForEnvironment } from '../../gitops/paths.js';
import { listDeployableCommits, parseGitHubRepoUrl } from '../ci/service.js';
import { writeAuditLog } from '../services/service.js';

export function httpError(statusCode: number, code: string, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number; code: string };
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function assertServiceOwnerOrAdmin(
  svc: typeof services.$inferSelect,
  actorId: string,
  actorRole: string
): void {
  if (actorRole !== 'admin' && svc.owner_id !== actorId) {
    throw httpError(403, 'FORBIDDEN', 'Only the service owner or an admin can perform this action');
  }
}

export function serializeDeployment(
  row: typeof deployments.$inferSelect,
  extra: { environment?: EnvironmentName | null; approval?: DeploymentApprovalSummary | null } = {}
): DeploymentItem {
  return {
    id: row.id,
    serviceId: row.service_id,
    environmentId: row.environment_id,
    workflowRunId: row.workflow_run_id,
    commitSha: row.commit_sha,
    image: row.image,
    status: row.status as DeploymentStatus,
    action: row.action as DeploymentAction,
    environment: extra.environment ?? null,
    rollbackOf: row.rollback_of,
    triggeredBy: row.triggered_by,
    approval: extra.approval ?? null,
    helmRevision: row.helm_revision,
    gitopsCommitSha: row.gitops_commit_sha,
    argocdSyncStatus: row.argocd_sync_status,
    argocdHealthStatus: row.argocd_health_status,
    errorSummary: row.error_summary,
    startedAt: row.started_at?.toISOString() ?? null,
    completedAt: row.completed_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

/** Serializes rows with their environment name and approval summary (two batched lookups). */
export async function serializeDeployments(
  rows: (typeof deployments.$inferSelect)[]
): Promise<DeploymentItem[]> {
  if (rows.length === 0) return [];
  const envIds = [...new Set(rows.map((r) => r.environment_id))];
  const envRows = await db
    .select({ id: environments.id, name: environments.name })
    .from(environments)
    .where(inArray(environments.id, envIds));
  const envNames = new Map(envRows.map((e) => [e.id, e.name as EnvironmentName]));

  const requester = alias(users, 'requester');
  const decider = alias(users, 'decider');
  const approvalRows = await db
    .select({
      approval: approvals,
      requestedByName: requester.name,
      decidedByName: decider.name,
    })
    .from(approvals)
    .innerJoin(requester, eq(requester.id, approvals.requested_by))
    .leftJoin(decider, eq(decider.id, approvals.decided_by))
    .where(
      inArray(
        approvals.deployment_id,
        rows.map((r) => r.id)
      )
    );
  const byDeployment = new Map<string, DeploymentApprovalSummary>(
    approvalRows.map(({ approval, requestedByName, decidedByName }) => [
      approval.deployment_id,
      {
        id: approval.id,
        decision: approval.decision as ApprovalDecision,
        requestedBy: approval.requested_by,
        requestedByName,
        decidedBy: approval.decided_by,
        decidedByName: decidedByName ?? null,
        reason: approval.reason,
        createdAt: approval.created_at.toISOString(),
        decidedAt: approval.decided_at?.toISOString() ?? null,
      },
    ])
  );

  return rows.map((r) =>
    serializeDeployment(r, {
      environment: envNames.get(r.environment_id) ?? null,
      approval: byDeployment.get(r.id) ?? null,
    })
  );
}

/** Loads the service (owner or admin only) and its environment, creating it on first use. */
export async function ensureServiceAndEnv(
  serviceId: string,
  envName: EnvironmentName,
  actorId: string,
  actorRole: string
) {
  const [svc] = await db.select().from(services).where(eq(services.id, serviceId)).limit(1);
  if (!svc) {
    throw httpError(404, 'NOT_FOUND', 'Service not found');
  }
  assertServiceOwnerOrAdmin(svc, actorId, actorRole);

  if (svc.provisioning_status !== 'ready') {
    throw httpError(409, 'SERVICE_NOT_READY', 'Service must be ready before deploying');
  }

  let [env] = await db
    .select()
    .from(environments)
    .where(and(eq(environments.service_id, serviceId), eq(environments.name, envName)))
    .limit(1);

  if (!env) {
    // NodePort is allocated (from the shared 30080-30119 pool) when a deploy runs.
    await db
      .insert(environments)
      .values({
        service_id: serviceId,
        name: envName,
        cluster: 'kind-forgeflow',
        namespace: namespaceForEnvironment(envName),
        status: 'unknown',
      })
      .onConflictDoNothing({ target: [environments.service_id, environments.name] });
    [env] = await db
      .select()
      .from(environments)
      .where(and(eq(environments.service_id, serviceId), eq(environments.name, envName)))
      .limit(1);
  }

  return { svc, env };
}

export async function listDeployments(
  query: ListDeploymentsQuery
): Promise<PaginatedResponse<DeploymentItem>> {
  const { page, pageSize, status, serviceId, environment } = query;
  const offset = (page - 1) * pageSize;

  const conditions = [];
  if (status) conditions.push(eq(deployments.status, status));
  if (serviceId) conditions.push(eq(deployments.service_id, serviceId));

  if (environment) {
    const matchingEnvs = await db
      .select({ id: environments.id })
      .from(environments)
      .where(eq(environments.name, environment));
    const envIds = matchingEnvs.map((e) => e.id);
    if (envIds.length === 0) {
      return { data: [], total: 0, page, pageSize, totalPages: 0 };
    }
    conditions.push(inArray(deployments.environment_id, envIds));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [{ value: total }] = await db
    .select({ value: count() })
    .from(deployments)
    .where(whereClause);

  const rows = await db
    .select()
    .from(deployments)
    .where(whereClause)
    .orderBy(desc(deployments.created_at))
    .limit(pageSize)
    .offset(offset);

  return {
    data: await serializeDeployments(rows),
    total: Number(total),
    page,
    pageSize,
    totalPages: Math.ceil(Number(total) / pageSize),
  };
}

export async function getDeploymentById(id: string): Promise<DeploymentItem | null> {
  const [row] = await db.select().from(deployments).where(eq(deployments.id, id)).limit(1);
  return row ? (await serializeDeployments([row]))[0] : null;
}

export async function listServiceDeployments(serviceId: string): Promise<DeploymentItem[]> {
  const [svc] = await db.select().from(services).where(eq(services.id, serviceId)).limit(1);
  if (!svc) {
    throw httpError(404, 'NOT_FOUND', 'Service not found');
  }

  const rows = await db
    .select()
    .from(deployments)
    .where(eq(deployments.service_id, serviceId))
    .orderBy(desc(deployments.created_at))
    .limit(50);

  return serializeDeployments(rows);
}

async function resolveDeployableCommit(
  svc: typeof services.$inferSelect,
  requestedSha?: string
): Promise<string> {
  if (svc.template_version === '1.0.0') {
    throw httpError(
      409,
      'NO_PUBLISHED_IMAGE',
      'Service uses template version 1.0.0 which does not publish container images'
    );
  }

  if (!requestedSha) {
    const deployable = await listDeployableCommits(svc.id);
    if (deployable.length > 0) {
      return deployable[0].commitSha;
    }

    const completedGreen = await db
      .select({ id: ciRuns.id })
      .from(ciRuns)
      .where(
        and(
          eq(ciRuns.service_id, svc.id),
          eq(ciRuns.head_branch, 'main'),
          eq(ciRuns.status, 'completed'),
          eq(ciRuns.conclusion, 'success')
        )
      )
      .limit(1);

    if (completedGreen.length > 0) {
      throw httpError(
        409,
        'NO_PUBLISHED_IMAGE',
        `CI succeeded on main but no '${PUBLISH_JOB_NAME}' job succeeded`
      );
    }

    throw httpError(
      409,
      'CI_NOT_READY',
      'No completed green CI run found on main for this service'
    );
  }

  const sha = requestedSha.toLowerCase();
  const runs = await db
    .select()
    .from(ciRuns)
    .where(
      and(
        eq(ciRuns.service_id, svc.id),
        eq(ciRuns.head_sha, sha),
        eq(ciRuns.head_branch, 'main'),
        eq(ciRuns.status, 'completed'),
        eq(ciRuns.conclusion, 'success')
      )
    );

  if (runs.length === 0) {
    throw httpError(
      409,
      'CI_NOT_READY',
      `Commit ${sha.slice(0, 7)} does not have a completed green CI run on main`
    );
  }

  const hasPublished = runs.some(
    (r) =>
      Array.isArray(r.jobs) &&
      r.jobs.some((j) => j.name === PUBLISH_JOB_NAME && j.conclusion === 'success')
  );

  if (!hasPublished) {
    throw httpError(
      409,
      'NO_PUBLISHED_IMAGE',
      `Commit ${sha.slice(0, 7)} does not have a succeeded '${PUBLISH_JOB_NAME}' job`
    );
  }

  return sha;
}

function isUniqueViolation(err: unknown): boolean {
  const pgCode =
    (err as { code?: string; cause?: { code?: string } })?.code ??
    (err as { cause?: { code?: string } })?.cause?.code;
  return pgCode === '23505';
}

export function requiresApproval(env: EnvironmentName): boolean {
  return APPROVAL_REQUIRED_ENVIRONMENTS.includes(env);
}

type DeploymentRow = typeof deployments.$inferSelect;
type EnvironmentRow = typeof environments.$inferSelect;

/** The workflow a deployment row runs once it is queued (directly, or after approval). */
export function workflowForDeployment(
  dep: DeploymentRow,
  envName: EnvironmentName
): {
  type: 'deploy' | 'undeploy';
  input: Record<string, unknown>;
  steps: { key: string; name: string }[];
} {
  if (dep.action === 'undeploy') {
    return {
      type: 'undeploy',
      input: { deploymentId: dep.id, environmentName: envName },
      steps: [...UNDEPLOY_STEP_DEFINITIONS],
    };
  }
  const input: Record<string, unknown> = {
    deploymentId: dep.id,
    environment: envName,
    commitSha: dep.commit_sha,
  };
  if (dep.rollback_of) input.rollbackOf = dep.rollback_of;
  return { type: 'deploy', input, steps: [...DEPLOY_STEP_DEFINITIONS] };
}

const DIRECT_AUDIT_ACTION: Record<DeploymentAction, string> = {
  deploy: 'service.deploy',
  rollback: 'service.rollback',
  undeploy: 'service.undeploy',
};

interface SubmitResult {
  deploymentId: string;
  workflowId: string | null;
  status: 'queued' | 'pending_approval';
  approvalId?: string;
}

/**
 * Records a change to an environment. Environments that require approval get a
 * pending_approval deployment plus an approval row and NO workflow; others are queued
 * and their workflow is enqueued in the same transaction. The partial unique index
 * (pending_approval, queued, in_progress) allows one open change per environment.
 */
async function submitChange(
  svc: typeof services.$inferSelect,
  env: EnvironmentRow,
  values: {
    action: DeploymentAction;
    commitSha: string;
    image: string;
    rollbackOf?: string | null;
  },
  actorId: string
): Promise<SubmitResult> {
  const needsApproval = requiresApproval(env.name);
  let result: SubmitResult;
  try {
    result = await db.transaction(async (tx) => {
      const [dep] = await tx
        .insert(deployments)
        .values({
          service_id: svc.id,
          environment_id: env.id,
          commit_sha: values.commitSha,
          image: values.image,
          action: values.action,
          status: needsApproval ? 'pending_approval' : 'queued',
          rollback_of: values.rollbackOf ?? null,
          triggered_by: actorId,
        })
        .returning();

      if (needsApproval) {
        const [approval] = await tx
          .insert(approvals)
          .values({ deployment_id: dep.id, requested_by: actorId, decision: 'pending' })
          .returning();
        return {
          deploymentId: dep.id,
          workflowId: null,
          status: 'pending_approval' as const,
          approvalId: approval.id,
        };
      }

      const wf = workflowForDeployment(dep, env.name);
      const { run } = await enqueue(
        { serviceId: svc.id, type: wf.type, input: wf.input, steps: wf.steps, createdBy: actorId },
        tx
      );
      await tx
        .update(deployments)
        .set({ workflow_run_id: run.id })
        .where(eq(deployments.id, dep.id));
      return { deploymentId: dep.id, workflowId: run.id, status: 'queued' as const };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw httpError(
        409,
        'DEPLOYMENT_IN_PROGRESS',
        `A change is already pending approval, queued or in progress for '${svc.name}' (${env.name})`
      );
    }
    throw err;
  }

  if (result.approvalId) {
    await writeAuditLog(
      actorId,
      'deployment.approval_requested',
      'deployment',
      result.deploymentId
    );
  } else if (values.action === 'undeploy') {
    await writeAuditLog(actorId, DIRECT_AUDIT_ACTION.undeploy, 'service', svc.id);
  } else {
    await writeAuditLog(
      actorId,
      DIRECT_AUDIT_ACTION[values.action],
      'deployment',
      result.deploymentId
    );
  }
  return result;
}

/**
 * Promotion gate: a production deploy needs the same commit to have succeeded in
 * staging for this service ('rolled_back' counts: it ran successfully and was later
 * replaced).
 */
async function assertPromoted(svc: typeof services.$inferSelect, commitSha: string): Promise<void> {
  const [staging] = await db
    .select({ id: environments.id })
    .from(environments)
    .where(and(eq(environments.service_id, svc.id), eq(environments.name, 'staging')))
    .limit(1);
  const promoted = staging
    ? await db
        .select({ id: deployments.id })
        .from(deployments)
        .where(
          and(
            eq(deployments.environment_id, staging.id),
            eq(deployments.commit_sha, commitSha),
            inArray(deployments.status, ['succeeded', 'rolled_back']),
            inArray(deployments.action, ['deploy', 'rollback'])
          )
        )
        .limit(1)
    : [];
  if (promoted.length === 0) {
    throw httpError(
      409,
      'NOT_PROMOTED',
      `Commit ${commitSha.slice(0, 7)} has no succeeded staging deployment for '${svc.name}'; deploy it to staging first`
    );
  }
}

export async function triggerDeploy(
  serviceId: string,
  input: DeployServiceInput,
  actorId: string,
  actorRole: string
): Promise<DeployServiceResponse> {
  const { svc, env } = await ensureServiceAndEnv(serviceId, input.environment, actorId, actorRole);
  const parsedRepo = parseGitHubRepoUrl(svc.repository_url);
  if (!parsedRepo) {
    throw httpError(400, 'MISSING_REPOSITORY', 'Service does not have a valid GitHub repository');
  }

  const commitSha = await resolveDeployableCommit(svc, input.commitSha);
  const image = `ghcr.io/${parsedRepo.org.toLowerCase()}/${parsedRepo.repo.toLowerCase()}:${commitSha}`;

  if (
    env.status === 'healthy' &&
    env.deployed_commit_sha === commitSha &&
    env.deployed_image === image
  ) {
    const [existing] = await db
      .select()
      .from(deployments)
      .where(
        and(
          eq(deployments.environment_id, env.id),
          eq(deployments.commit_sha, commitSha),
          eq(deployments.status, 'succeeded'),
          inArray(deployments.action, ['deploy', 'rollback'])
        )
      )
      .orderBy(desc(deployments.created_at))
      .limit(1);

    if (existing) {
      return {
        deploymentId: existing.id,
        workflowId: existing.workflow_run_id,
        status: 'succeeded',
        noop: true,
      };
    }
  }

  if (env.name === 'production') {
    await assertPromoted(svc, commitSha);
  }

  return submitChange(svc, env, { action: 'deploy', commitSha, image }, actorId);
}

export async function triggerRollbackByDeploymentId(
  targetDeploymentId: string,
  input: RollbackDeploymentInput,
  actorId: string,
  actorRole: string
): Promise<DeployServiceResponse> {
  const [target] = await db
    .select()
    .from(deployments)
    .where(eq(deployments.id, targetDeploymentId))
    .limit(1);

  if (!target) {
    throw httpError(404, 'NOT_FOUND', 'Target deployment not found');
  }

  const { svc, env } = await ensureServiceAndEnv(
    target.service_id,
    input.environment,
    actorId,
    actorRole
  );

  if (target.environment_id !== env.id) {
    throw httpError(
      400,
      'INVALID_ROLLBACK_TARGET',
      `Target deployment does not belong to environment '${input.environment}'`
    );
  }

  if (target.action === 'undeploy') {
    throw httpError(409, 'INVALID_ROLLBACK_TARGET', 'An undeploy cannot be rolled back to');
  }

  if (target.status !== 'succeeded' && target.status !== 'rolled_back') {
    throw httpError(
      409,
      'INVALID_ROLLBACK_TARGET',
      `Only a succeeded or rolled_back deployment can be rolled back to (current status: '${target.status}')`
    );
  }

  if (env.deployed_image && env.deployed_commit_sha === target.commit_sha) {
    throw httpError(
      409,
      'ROLLBACK_TARGET_ALREADY_RUNNING',
      `Commit ${target.commit_sha.slice(0, 7)} is already running in '${input.environment}'`
    );
  }

  const parsedRepo = parseGitHubRepoUrl(svc.repository_url);
  if (!parsedRepo) {
    throw httpError(400, 'MISSING_REPOSITORY', 'Service does not have a valid GitHub repository');
  }

  const image = `ghcr.io/${parsedRepo.org.toLowerCase()}/${parsedRepo.repo.toLowerCase()}:${target.commit_sha}`;

  return submitChange(
    svc,
    env,
    { action: 'rollback', commitSha: target.commit_sha, image, rollbackOf: target.id },
    actorId
  );
}

export async function triggerUndeploy(
  serviceId: string,
  environmentName: EnvironmentName,
  actorId: string,
  actorRole: string
): Promise<UndeployServiceResponse> {
  const { svc, env } = await ensureServiceAndEnv(serviceId, environmentName, actorId, actorRole);

  // The undeploy row records what is being removed: the running image, or (after a
  // failed first deploy, when nothing is recorded as running) the latest attempt.
  let commitSha = env.deployed_commit_sha;
  let image = env.deployed_image;
  if (!commitSha || !image) {
    const [latest] = await db
      .select({ commit_sha: deployments.commit_sha, image: deployments.image })
      .from(deployments)
      .where(
        and(
          eq(deployments.environment_id, env.id),
          inArray(deployments.action, ['deploy', 'rollback'])
        )
      )
      .orderBy(desc(deployments.created_at))
      .limit(1);
    if (!latest) {
      throw httpError(
        409,
        'NOT_DEPLOYED',
        `'${svc.name}' has never been deployed to '${environmentName}'`
      );
    }
    commitSha = latest.commit_sha;
    image = latest.image;
  }

  return submitChange(svc, env, { action: 'undeploy', commitSha, image }, actorId);
}

export async function triggerSync(
  serviceId: string,
  environmentName: EnvironmentName,
  actorId: string,
  actorRole: string
): Promise<SyncEnvironmentResponse> {
  const [svc] = await db.select().from(services).where(eq(services.id, serviceId)).limit(1);
  if (!svc) {
    throw httpError(404, 'NOT_FOUND', 'Service not found');
  }
  assertServiceOwnerOrAdmin(svc, actorId, actorRole);

  const [env] = await db
    .select()
    .from(environments)
    .where(and(eq(environments.service_id, serviceId), eq(environments.name, environmentName)))
    .limit(1);
  if (!env || !env.deployed_commit_sha) {
    throw httpError(
      409,
      'NOT_DEPLOYED',
      `'${svc.name}' has nothing deployed in '${environmentName}' to sync`
    );
  }

  const active = await db
    .select({ id: deployments.id })
    .from(deployments)
    .where(
      and(
        eq(deployments.environment_id, env.id),
        inArray(deployments.status, ['pending_approval', 'queued', 'in_progress'])
      )
    )
    .limit(1);
  if (active.length > 0) {
    throw httpError(
      409,
      'DEPLOYMENT_IN_PROGRESS',
      `Cannot sync '${svc.name}' while a change is pending approval, queued or in progress`
    );
  }

  const { run } = await enqueue({
    serviceId,
    type: 'sync',
    input: { environment: environmentName },
    steps: [...SYNC_STEP_DEFINITIONS],
    createdBy: actorId,
  });

  await writeAuditLog(actorId, 'service.sync', 'environment', env.id);

  return { workflowId: run.id, status: 'queued' };
}
