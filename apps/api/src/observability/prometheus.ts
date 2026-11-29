import {
  StatusClass,
  type MetricsPoint,
  type MetricsRange,
  type StatusClassSeries,
} from '@forgeflow/shared-types';
import { ENVIRONMENT_NAMESPACES } from '../gitops/paths.js';

/**
 * Prometheus access for the API. Only FIXED query templates are sent; the only variable
 * parts are a service slug and a namespace, both checked against strict patterns before
 * they are placed in a label matcher. User-supplied PromQL is never accepted.
 */

const SLUG_LABEL = /^[a-z][a-z0-9-]{2,39}$/;
const ALLOWED_NAMESPACES = new Set(Object.values(ENVIRONMENT_NAMESPACES));
const NAMESPACE_MATCHER = [...ALLOWED_NAMESPACES].join('|');

export const RANGE_SETTINGS: Record<
  MetricsRange,
  { seconds: number; stepSeconds: number; window: string }
> = {
  '1h': { seconds: 3600, stepSeconds: 60, window: '5m' },
  '6h': { seconds: 6 * 3600, stepSeconds: 300, window: '5m' },
  '24h': { seconds: 24 * 3600, stepSeconds: 900, window: '15m' },
};

/** Upper bound on points per series (the fixed ranges stay well below it). */
export const MAX_POINTS_PER_SERIES = 400;
const MAX_SERIES = 10;

export class InvalidLabelValueError extends Error {
  constructor(label: string) {
    super(`Refusing to build a query: invalid value for label '${label}'`);
    this.name = 'InvalidLabelValueError';
  }
}

export class PrometheusUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'PrometheusUnavailableError';
  }
}

function selector(slug: string, namespace: string, extra = ''): string {
  if (!SLUG_LABEL.test(slug)) throw new InvalidLabelValueError('service');
  if (!ALLOWED_NAMESPACES.has(namespace)) throw new InvalidLabelValueError('namespace');
  return `{namespace="${namespace}",service="${slug}"${extra}}`;
}

/** The complete set of queries for one service environment. */
export function buildServiceQueries(slug: string, namespace: string, window: string) {
  if (!/^\d+m$/.test(window)) throw new InvalidLabelValueError('window');
  const all = selector(slug, namespace);
  const errors = selector(slug, namespace, ',status=~"5.."');
  const buckets = `http_request_duration_seconds_bucket${all}`;
  return {
    requestRateByStatusClass: `sum by (status_class) (label_replace(rate(http_requests_total${all}[${window}]), "status_class", "\${1}xx", "status", "([1-5])[0-9][0-9]"))`,
    requestRate: `sum(rate(http_requests_total${all}[${window}]))`,
    p95LatencySeconds: `histogram_quantile(0.95, sum by (le) (rate(${buckets}[${window}])))`,
    // No 5xx series yet counts as 0 errors; with no traffic the division is empty (null).
    errorRatio5xx: `(sum(rate(http_requests_total${errors}[${window}])) or vector(0)) / sum(rate(http_requests_total${all}[${window}]))`,
    seriesPresent: `count(http_requests_total${all})`,
  };
}

/** Per-environment totals over the last 5 minutes, for every ForgeFlow namespace. */
export const SUMMARY_QUERIES = {
  requestRate: `sum by (namespace, service) (rate(http_requests_total{namespace=~"${NAMESPACE_MATCHER}"}[5m]))`,
  errorRate: `sum by (namespace, service) (rate(http_requests_total{namespace=~"${NAMESPACE_MATCHER}",status=~"5.."}[5m]))`,
} as const;

type PromVectorSample = { metric: Record<string, string>; value: [number, string] };
type PromMatrixSample = { metric: Record<string, string>; values: [number, string][] };

export interface PrometheusClient {
  query(promql: string, time?: number): Promise<PromVectorSample[]>;
  queryRange(promql: string, start: number, end: number, step: number): Promise<PromMatrixSample[]>;
}

export interface PrometheusClientOptions {
  baseUrl: string;
  timeoutMs: number;
  /** Largest response body accepted, in bytes. */
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new PrometheusUnavailableError(`Prometheus response exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createPrometheusClient(opts: PrometheusClientOptions): PrometheusClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const base = opts.baseUrl.replace(/\/+$/, '');

  async function call(path: string, params: Record<string, string>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const aborted = (err as { name?: string })?.name === 'AbortError';
      throw new PrometheusUnavailableError(
        aborted
          ? `Prometheus did not answer within ${opts.timeoutMs}ms`
          : `Prometheus is unreachable at ${base}`
      );
    }
    try {
      const text = await readCapped(res, maxBytes);
      let body: { status?: string; data?: { result?: unknown }; error?: string };
      try {
        body = JSON.parse(text);
      } catch {
        throw new PrometheusUnavailableError(
          `Prometheus returned a non-JSON response (${res.status})`
        );
      }
      if (!res.ok || body.status !== 'success') {
        throw new PrometheusUnavailableError(
          `Prometheus query failed (${res.status}): ${String(body.error ?? 'unknown error').slice(0, 200)}`
        );
      }
      const result = body.data?.result;
      return Array.isArray(result) ? result.slice(0, MAX_SERIES) : [];
    } catch (err) {
      if (err instanceof PrometheusUnavailableError) throw err;
      const aborted = (err as { name?: string })?.name === 'AbortError';
      throw new PrometheusUnavailableError(
        aborted ? `Prometheus did not answer within ${opts.timeoutMs}ms` : 'Prometheus read failed'
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async query(promql, time) {
      const params: Record<string, string> = { query: promql };
      if (time !== undefined) params.time = String(time);
      return (await call('/api/v1/query', params)) as PromVectorSample[];
    },
    async queryRange(promql, start, end, step) {
      return (await call('/api/v1/query_range', {
        query: promql,
        start: String(start),
        end: String(end),
        step: String(step),
      })) as PromMatrixSample[];
    },
  };
}

/** Prometheus encodes sample values as strings and may return NaN or ±Inf. */
export function toNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function toPoints(sample: PromMatrixSample | undefined): MetricsPoint[] {
  if (!sample || !Array.isArray(sample.values)) return [];
  return sample.values
    .slice(0, MAX_POINTS_PER_SERIES)
    .map(([t, v]) => ({ timestamp: Number(t), value: toNumber(v) }));
}

export function toStatusClassSeries(samples: PromMatrixSample[]): StatusClassSeries[] {
  const out: StatusClassSeries[] = [];
  for (const s of samples) {
    const parsed = StatusClass.safeParse(s.metric?.status_class);
    if (!parsed.success) continue;
    out.push({ statusClass: parsed.data, points: toPoints(s) });
  }
  return out.sort((a, b) => a.statusClass.localeCompare(b.statusClass));
}
