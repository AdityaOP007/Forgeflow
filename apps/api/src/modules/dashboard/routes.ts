import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import type {
  DashboardSummary,
  EnvironmentName,
  EnvironmentOverviewItem,
  EnvironmentStatus,
} from '@forgeflow/shared-types';
import { ENVIRONMENT_NAMESPACES } from '../../gitops/paths.js';
import { db } from '../../db/client.js';
import { approvals, services, environments, workflowRuns, ciRuns } from '../../db/schema.js';
import { count, eq, and, gte, inArray, isNotNull, sql } from 'drizzle-orm';

export const dashboardRouter = Router();

dashboardRouter.get(
  '/summary',
  async (_req: Request, res: Response<DashboardSummary>, next: NextFunction) => {
    try {
      // Total services
      const [{ value: totalServices }] = await db.select({ value: count() }).from(services);

      // Get all environment statuses
      const envStatuses = await db
        .select({
          service_id: environments.service_id,
          status: environments.status,
        })
        .from(environments);

      // Group by service to compute per-service health
      const serviceHealth = new Map<string, string[]>();
      for (const e of envStatuses) {
        const arr = serviceHealth.get(e.service_id) || [];
        arr.push(e.status);
        serviceHealth.set(e.service_id, arr);
      }

      let healthyCount = 0;
      let unhealthyCount = 0;
      for (const [, statuses] of serviceHealth) {
        const hasFailed = statuses.some((s) => s === 'failed');
        const hasDegraded = statuses.some((s) => s === 'degraded');
        const hasDrifted = statuses.some((s) => s === 'drifted');
        const allHealthy = statuses.every((s) => s === 'healthy');

        if (hasFailed || hasDegraded || hasDrifted) {
          unhealthyCount++;
        } else if (allHealthy) {
          healthyCount++;
        }
      }

      // Unknown = total services minus services with known health
      const unknownCount = Number(totalServices) - healthyCount - unhealthyCount;

      // Currently deployed environments (deployed_image IS NOT NULL)
      const [{ value: activeDeployments }] = await db
        .select({ value: count() })
        .from(environments)
        .where(isNotNull(environments.deployed_image));

      // Active workflows (queued + running)
      const [{ value: activeWorkflows }] = await db
        .select({ value: count() })
        .from(workflowRuns)
        .where(inArray(workflowRuns.status, ['queued', 'running']));

      // Failed builds in last 24h (completed ci_runs with conclusion failure or timed_out)
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const [{ value: failedBuilds }] = await db
        .select({ value: count() })
        .from(ciRuns)
        .where(
          and(
            eq(ciRuns.status, 'completed'),
            inArray(ciRuns.conclusion, ['failure', 'timed_out']),
            gte(
              sql`COALESCE(${ciRuns.completed_at}, ${ciRuns.updated_at}, ${ciRuns.created_at})`,
              twentyFourHoursAgo
            )
          )
        );

      // Failed workflows in last 24h
      const [{ value: failedWorkflows }] = await db
        .select({ value: count() })
        .from(workflowRuns)
        .where(
          and(eq(workflowRuns.status, 'failed'), gte(workflowRuns.created_at, twentyFourHoursAgo))
        );

      const [{ value: pendingApprovals }] = await db
        .select({ value: count() })
        .from(approvals)
        .where(eq(approvals.decision, 'pending'));

      // Per-environment overview of what is deployed (environment rows without a deployed
      // commit are requests or undeployed leftovers and do not count).
      const envRows = await db
        .select({
          name: environments.name,
          status: environments.status,
          node_port: environments.node_port,
        })
        .from(environments)
        .where(isNotNull(environments.deployed_commit_sha));
      const emptyCounts = (): Record<EnvironmentStatus, number> => ({
        healthy: 0,
        degraded: 0,
        drifted: 0,
        failed: 0,
        unknown: 0,
      });
      const overview: EnvironmentOverviewItem[] = (
        Object.keys(ENVIRONMENT_NAMESPACES) as EnvironmentName[]
      ).map((name) => {
        const rows = envRows.filter((r) => r.name === name);
        const statusCounts = emptyCounts();
        for (const r of rows) statusCounts[r.status as EnvironmentStatus]++;
        return {
          name,
          namespace: ENVIRONMENT_NAMESPACES[name],
          deployedServices: rows.length,
          statusCounts,
          nodePorts: rows
            .map((r) => r.node_port)
            .filter((p): p is number => typeof p === 'number')
            .sort((a, b) => a - b),
        };
      });

      res.json({
        pendingApprovals: Number(pendingApprovals),
        environments: overview,
        totalServices: Number(totalServices),
        healthyCount,
        unhealthyCount,
        unknownCount,
        activeDeployments: Number(activeDeployments),
        failedBuilds: Number(failedBuilds),
        failedWorkflows: Number(failedWorkflows),
        activeWorkflows: Number(activeWorkflows),
      });
    } catch (err) {
      next(err);
    }
  }
);
