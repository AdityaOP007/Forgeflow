import { and, count, desc, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  APPROVAL_REQUIRED_ENVIRONMENTS,
  type ApprovalDecision,
  type ApprovalDecisionResponse,
  type ApprovalItem,
  type ApprovalSettingsResponse,
  type DeploymentAction,
  type DeploymentStatus,
  type EnvironmentName,
  type ListApprovalsQuery,
  type PaginatedResponse,
} from '@forgeflow/shared-types';
import { db } from '../../db/client.js';
import { approvals, deployments, environments, services, users } from '../../db/schema.js';
import { getEnv } from '../../config/env.js';
import { assertDeploymentTransition } from '../../deployments/state-machine.js';
import { enqueue } from '../../workflows/queue.js';
import { writeAuditLog } from '../services/service.js';
import { httpError, workflowForDeployment } from '../deployments/service.js';

export interface Actor {
  userId: string;
  role: string;
}

export function getApprovalSettings(singleUserMode: boolean): ApprovalSettingsResponse {
  return {
    singleUserMode,
    distinctApproverRequired: getEnv().APPROVAL_DISTINCT_APPROVER,
    approvalRequiredEnvironments: [...APPROVAL_REQUIRED_ENVIRONMENTS],
  };
}

async function loadRequest(deploymentId: string) {
  const [row] = await db
    .select({ deployment: deployments, approval: approvals, envName: environments.name })
    .from(deployments)
    .innerJoin(environments, eq(environments.id, deployments.environment_id))
    .leftJoin(approvals, eq(approvals.deployment_id, deployments.id))
    .where(eq(deployments.id, deploymentId))
    .limit(1);
  if (!row) throw httpError(404, 'NOT_FOUND', 'Deployment not found');
  if (!row.approval) {
    throw httpError(409, 'NO_APPROVAL_REQUIRED', 'This deployment has no approval request');
  }
  return {
    deployment: row.deployment,
    approval: row.approval,
    envName: row.envName as EnvironmentName,
  };
}

function alreadyDecided(decision: string): Error {
  return httpError(
    409,
    'APPROVAL_ALREADY_DECIDED',
    `This request is no longer pending (decision: '${decision}')`
  );
}

/**
 * Settles a pending approval with a compare-and-set on decision = 'pending' and moves
 * the deployment out of pending_approval in the same transaction. A concurrent second
 * decision matches no row and gets 409, so a request can start at most one workflow.
 */
async function decide(
  deploymentId: string,
  actor: Actor,
  decision: Exclude<ApprovalDecision, 'pending'>,
  reason: string | null
): Promise<ApprovalDecisionResponse> {
  const { deployment, approval, envName } = await loadRequest(deploymentId);
  if (approval.decision !== 'pending') throw alreadyDecided(approval.decision);

  if (decision === 'approved' && getEnv().APPROVAL_DISTINCT_APPROVER) {
    if (approval.requested_by === actor.userId) {
      throw httpError(
        403,
        'SELF_APPROVAL_NOT_ALLOWED',
        'You cannot approve your own request; another approver must decide'
      );
    }
  }
  if (decision === 'cancelled' && approval.requested_by !== actor.userId) {
    throw httpError(403, 'FORBIDDEN', 'Only the requester can cancel this request');
  }

  const toStatus: DeploymentStatus =
    decision === 'approved' ? 'queued' : decision === 'rejected' ? 'rejected' : 'cancelled';
  assertDeploymentTransition('pending_approval', toStatus);

  const result = await db.transaction(async (tx) => {
    const now = new Date();
    const [settled] = await tx
      .update(approvals)
      .set({ decision, decided_by: actor.userId, decided_at: now, reason })
      .where(and(eq(approvals.id, approval.id), eq(approvals.decision, 'pending')))
      .returning({ id: approvals.id });
    if (!settled) return null;

    const [moved] = await tx
      .update(deployments)
      .set({
        status: toStatus,
        ...(toStatus === 'queued' ? {} : { completed_at: now }),
      })
      .where(and(eq(deployments.id, deployment.id), eq(deployments.status, 'pending_approval')))
      .returning();
    if (!moved) {
      throw httpError(
        409,
        'CONFLICT',
        `Deployment is no longer pending approval (status: '${deployment.status}')`
      );
    }

    let workflowId: string | null = null;
    if (toStatus === 'queued') {
      const wf = workflowForDeployment(moved, envName);
      const { run } = await enqueue(
        {
          serviceId: moved.service_id,
          type: wf.type,
          input: wf.input,
          steps: wf.steps,
          createdBy: approval.requested_by,
        },
        tx
      );
      await tx
        .update(deployments)
        .set({ workflow_run_id: run.id })
        .where(eq(deployments.id, moved.id));
      workflowId = run.id;
    }
    return { status: toStatus, workflowId };
  });

  if (!result) {
    const [current] = await db
      .select({ decision: approvals.decision })
      .from(approvals)
      .where(eq(approvals.id, approval.id))
      .limit(1);
    throw alreadyDecided(current?.decision ?? 'unknown');
  }

  await writeAuditLog(actor.userId, `deployment.${decision}`, 'deployment', deployment.id);

  return {
    approvalId: approval.id,
    deploymentId: deployment.id,
    decision,
    status: result.status,
    workflowId: result.workflowId,
  };
}

export function approveDeployment(
  deploymentId: string,
  actor: Actor,
  comment?: string
): Promise<ApprovalDecisionResponse> {
  return decide(deploymentId, actor, 'approved', comment?.trim() ? comment.trim() : null);
}

export function rejectDeployment(
  deploymentId: string,
  actor: Actor,
  reason: string
): Promise<ApprovalDecisionResponse> {
  return decide(deploymentId, actor, 'rejected', reason.trim());
}

export function cancelDeploymentRequest(
  deploymentId: string,
  actor: Actor
): Promise<ApprovalDecisionResponse> {
  return decide(deploymentId, actor, 'cancelled', null);
}

export async function listApprovals(
  query: ListApprovalsQuery
): Promise<PaginatedResponse<ApprovalItem>> {
  const { page, pageSize, status } = query;
  const where = status ? eq(approvals.decision, status) : undefined;
  const requester = alias(users, 'requester');
  const decider = alias(users, 'decider');

  const [{ value: total }] = await db.select({ value: count() }).from(approvals).where(where);

  const rows = await db
    .select({
      approval: approvals,
      deployment: deployments,
      serviceName: services.name,
      serviceSlug: services.slug,
      envName: environments.name,
      requesterName: requester.name,
      requesterEmail: requester.email,
      deciderName: decider.name,
      deciderEmail: decider.email,
    })
    .from(approvals)
    .innerJoin(deployments, eq(deployments.id, approvals.deployment_id))
    .innerJoin(services, eq(services.id, deployments.service_id))
    .innerJoin(environments, eq(environments.id, deployments.environment_id))
    .innerJoin(requester, eq(requester.id, approvals.requested_by))
    .leftJoin(decider, eq(decider.id, approvals.decided_by))
    .where(where)
    .orderBy(desc(approvals.created_at))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  return {
    data: rows.map((r): ApprovalItem => ({
      id: r.approval.id,
      deploymentId: r.deployment.id,
      serviceId: r.deployment.service_id,
      serviceName: r.serviceName,
      serviceSlug: r.serviceSlug,
      environment: r.envName as EnvironmentName,
      action: r.deployment.action as DeploymentAction,
      commitSha: r.deployment.commit_sha,
      image: r.deployment.image,
      deploymentStatus: r.deployment.status as DeploymentStatus,
      workflowRunId: r.deployment.workflow_run_id,
      decision: r.approval.decision as ApprovalDecision,
      requestedBy: r.approval.requested_by,
      requestedByName: r.requesterName,
      requestedByEmail: r.requesterEmail,
      decidedBy: r.approval.decided_by,
      decidedByName: r.deciderName ?? null,
      decidedByEmail: r.deciderEmail ?? null,
      reason: r.approval.reason,
      createdAt: r.approval.created_at.toISOString(),
      decidedAt: r.approval.decided_at?.toISOString() ?? null,
    })),
    total: Number(total),
    page,
    pageSize,
    totalPages: Math.ceil(Number(total) / pageSize),
  };
}
