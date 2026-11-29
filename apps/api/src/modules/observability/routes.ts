import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import {
  environmentParamSchema,
  metricsQuerySchema,
  type ObservabilitySummaryResponse,
  type ServiceMetricsResponse,
} from '@forgeflow/shared-types';
import { getEnv } from '../../config/env.js';
import { createPrometheusClient, type PrometheusClient } from '../../observability/prometheus.js';
import { getObservabilitySummary, getServiceMetrics } from './service.js';

export interface ObservabilityRouterOptions {
  /** Overrides the client built from PROMETHEUS_URL (tests use a fake Prometheus server). */
  prometheus?: PrometheusClient;
  now?: () => number;
}

function resolveClient(opts: ObservabilityRouterOptions): () => PrometheusClient {
  let client = opts.prometheus ?? null;
  return () => {
    if (!client) {
      const env = getEnv();
      client = createPrometheusClient({
        baseUrl: env.PROMETHEUS_URL,
        timeoutMs: env.PROMETHEUS_TIMEOUT_MS,
      });
    }
    return client;
  };
}

function sendKnownError(err: unknown, res: Response, next: NextFunction): void {
  const e = err as { statusCode?: number; code?: string; message?: string };
  if (e.statusCode && e.statusCode < 500) {
    res.status(e.statusCode).json({ error: { code: e.code ?? 'BAD_REQUEST', message: e.message } });
    return;
  }
  next(err);
}

/** Mounted at /api/services */
export function createServiceMetricsRouter(opts: ObservabilityRouterOptions = {}): Router {
  const router = Router();
  const client = resolveClient(opts);

  // GET /api/services/:id/environments/:env/metrics?range=1h|6h|24h
  router.get(
    '/:id/environments/:env/metrics',
    async (req: Request, res: Response<ServiceMetricsResponse>, next: NextFunction) => {
      const env = environmentParamSchema.safeParse({ env: req.params.env });
      const query = metricsQuerySchema.safeParse(req.query);
      if (!env.success || !query.success) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: !env.success
              ? 'env must be one of development, staging, production'
              : 'range must be one of 1h, 6h, 24h',
          },
        } as unknown as ServiceMetricsResponse);
        return;
      }
      try {
        res.json(
          await getServiceMetrics(client(), req.params.id, env.data.env, query.data.range, opts.now)
        );
      } catch (err) {
        sendKnownError(err, res, next);
      }
    }
  );

  return router;
}

/** Mounted at /api/observability */
export function createObservabilityRouter(opts: ObservabilityRouterOptions = {}): Router {
  const router = Router();
  const client = resolveClient(opts);

  // GET /api/observability/summary
  router.get(
    '/summary',
    async (_req: Request, res: Response<ObservabilitySummaryResponse>, next: NextFunction) => {
      try {
        res.json(await getObservabilitySummary(client()));
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
