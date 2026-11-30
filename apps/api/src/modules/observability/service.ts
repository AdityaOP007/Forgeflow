import { and, eq, isNotNull } from 'drizzle-orm';
import type {
  EnvironmentName,
  EnvironmentStatus,
  MetricsRange,
  ObservabilitySummaryItem,
  ObservabilitySummaryResponse,
  ServiceMetricsResponse,
} from '@forgeflow/shared-types';
import { db } from '../../db/client.js';
import { environments, services } from '../../db/schema.js';
import { namespaceForEnvironment } from '../../gitops/paths.js';
import { templateSupportsMetrics } from '../../templates/registry.js';
import {
  buildServiceQueries,
  InvalidLabelValueError,
  PrometheusUnavailableError,
  RANGE_SETTINGS,
  SUMMARY_QUERIES,
  toNumber,
  toPoints,
  toStatusClassSeries,
  type PrometheusClient,
} from '../../observability/prometheus.js';
import { httpError } from '../deployments/service.js';

/** The step-aligned window for a range ending now. */
export function metricsWindow(range: MetricsRange, nowMs: number) {
  const { seconds, stepSeconds } = RANGE_SETTINGS[range];
  const now = Math.floor(nowMs / 1000);
  const end = now - (now % stepSeconds);
  return { now, start: end - seconds, end, stepSeconds };
}

function emptyMetrics(
  serviceId: string,
  environment: EnvironmentName,
  range: MetricsRange,
  reason: string,
  nowMs: number
): ServiceMetricsResponse {
  const w = metricsWindow(range, nowMs);
  return {
    available: false,
    reason,
    serviceId,
    environment,
    range,
    start: w.start,
    end: w.end,
    stepSeconds: w.stepSeconds,
    series: { requestRateByStatusClass: [], p95LatencySeconds: [], errorRatio5xx: [] },
    latest: { requestRate: null, p95LatencySeconds: null, errorRatio5xx: null },
  };
}

export async function getServiceMetrics(
  prom: PrometheusClient,
  serviceId: string,
  environment: EnvironmentName,
  range: MetricsRange,
  now: () => number = () => Date.now()
): Promise<ServiceMetricsResponse> {
  const [svc] = await db.select().from(services).where(eq(services.id, serviceId)).limit(1);
  if (!svc) throw httpError(404, 'NOT_FOUND', 'Service not found');

  const [env] = await db
    .select()
    .from(environments)
    .where(and(eq(environments.service_id, serviceId), eq(environments.name, environment)))
    .limit(1);
  if (!env || !env.deployed_commit_sha) {
    return emptyMetrics(serviceId, environment, range, `Not deployed to ${environment}`, now());
  }
  if (!templateSupportsMetrics(svc.template_version)) {
    return emptyMetrics(
      serviceId,
      environment,
      range,
      `Template ${svc.template_version ?? 'unknown'} does not expose /metrics (1.2.0 or newer is needed)`,
      now()
    );
  }

  const settings = RANGE_SETTINGS[range];
  let queries: ReturnType<typeof buildServiceQueries>;
  try {
    queries = buildServiceQueries(
      svc.slug,
      env.namespace ?? namespaceForEnvironment(environment),
      settings.window
    );
  } catch (err) {
    if (err instanceof InvalidLabelValueError) {
      return emptyMetrics(serviceId, environment, range, err.message, now());
    }
    throw err;
  }

  const { now: end, start, end: alignedEnd, stepSeconds: step } = metricsWindow(range, now());

  try {
    const present = await prom.query(queries.seriesPresent, end);
    if (present.length === 0 || (toNumber(present[0].value?.[1]) ?? 0) === 0) {
      return emptyMetrics(
        serviceId,
        environment,
        range,
        'No metrics collected yet (Prometheus has no series for this service and environment)',
        now()
      );
    }

    const [byClass, p95, errors, latestRate, latestP95, latestErrors] = await Promise.all([
      prom.queryRange(queries.requestRateByStatusClass, start, alignedEnd, step),
      prom.queryRange(queries.p95LatencySeconds, start, alignedEnd, step),
      prom.queryRange(queries.errorRatio5xx, start, alignedEnd, step),
      prom.query(queries.requestRate, end),
      prom.query(queries.p95LatencySeconds, end),
      prom.query(queries.errorRatio5xx, end),
    ]);

    return {
      available: true,
      serviceId,
      environment,
      range,
      start,
      end: alignedEnd,
      stepSeconds: step,
      series: {
        requestRateByStatusClass: toStatusClassSeries(byClass),
        p95LatencySeconds: toPoints(p95[0]),
        errorRatio5xx: toPoints(errors[0]),
      },
      latest: {
        requestRate: toNumber(latestRate[0]?.value?.[1]),
        p95LatencySeconds: toNumber(latestP95[0]?.value?.[1]),
        errorRatio5xx: toNumber(latestErrors[0]?.value?.[1]),
      },
    };
  } catch (err) {
    if (err instanceof PrometheusUnavailableError) {
      return emptyMetrics(
        serviceId,
        environment,
        range,
        `Prometheus unavailable: ${err.message}`,
        now()
      );
    }
    throw err;
  }
}

export async function getObservabilitySummary(
  prom: PrometheusClient
): Promise<ObservabilitySummaryResponse> {
  const rows = await db
    .select({ env: environments, svc: services })
    .from(environments)
    .innerJoin(services, eq(services.id, environments.service_id))
    .where(isNotNull(environments.deployed_commit_sha))
    .orderBy(services.name, environments.name);

  const key = (namespace: string, slug: string) => `${namespace}/${slug}`;
  const rate = new Map<string, number | null>();
  const errorRate = new Map<string, number | null>();
  let prometheusAvailable = true;
  let reason: string | undefined;
  try {
    const [r, e] = await Promise.all([
      prom.query(SUMMARY_QUERIES.requestRate),
      prom.query(SUMMARY_QUERIES.errorRate),
    ]);
    for (const s of r) rate.set(key(s.metric.namespace, s.metric.service), toNumber(s.value?.[1]));
    for (const s of e) {
      errorRate.set(key(s.metric.namespace, s.metric.service), toNumber(s.value?.[1]));
    }
  } catch (err) {
    if (!(err instanceof PrometheusUnavailableError)) throw err;
    prometheusAvailable = false;
    reason = `Prometheus unavailable: ${err.message}`;
  }

  const data = rows.map(({ env, svc }): ObservabilitySummaryItem => {
    const environment = env.name as EnvironmentName;
    const namespace = env.namespace ?? namespaceForEnvironment(environment);
    const k = key(namespace, svc.slug);
    const requestRate = rate.get(k) ?? null;
    // 5xx share: only when there is traffic to divide by; no 5xx series with traffic means 0.
    let errorRatio5xx: number | null = null;
    if (requestRate !== null && requestRate > 0) {
      errorRatio5xx = (errorRate.get(k) ?? 0) / requestRate;
    }
    return {
      serviceId: svc.id,
      serviceName: svc.name,
      serviceSlug: svc.slug,
      environment,
      namespace: env.namespace,
      status: env.status as EnvironmentStatus,
      deployedVersion: env.deployed_version,
      replicas: env.observed_replicas,
      readyReplicas: env.observed_ready_replicas,
      restarts: env.observed_restarts,
      lastObservedAt: env.last_observed_at?.toISOString() ?? null,
      requestRate,
      errorRatio5xx,
    };
  });

  return prometheusAvailable
    ? { prometheusAvailable, data }
    : { prometheusAvailable, reason, data };
}
