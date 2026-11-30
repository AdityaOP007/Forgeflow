import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { db } from '../src/db/client.js';
import { environments, services } from '../src/db/schema.js';
import {
  buildServiceQueries,
  createPrometheusClient,
  InvalidLabelValueError,
  SUMMARY_QUERIES,
} from '../src/observability/prometheus.js';
import { buildChartValues } from '../src/k8s/helm.js';
import { templateSupportsMetrics } from '../src/templates/registry.js';
import { cleanTables, seedUsers, testAuthVerifier, testUsers } from './setup.js';

const NOW_MS = Date.parse('2026-11-29T12:00:30Z');
const NOW_S = Math.floor(NOW_MS / 1000);
const VIEWER = 'Bearer viewer-token';

interface RecordedQuery {
  path: string;
  method: string;
  params: URLSearchParams;
}

type Handler = (q: RecordedQuery) => {
  status?: number;
  body: unknown;
  delayMs?: number;
  raw?: string;
};

/** A real HTTP server that speaks the parts of the Prometheus HTTP API the API uses. */
class FakePrometheus {
  readonly queries: RecordedQuery[] = [];
  handler: Handler = () => ({
    body: { status: 'success', data: { resultType: 'vector', result: [] } },
  });
  private server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const params = req.method === 'POST' ? new URLSearchParams(body) : url.searchParams;
      const q = { path: url.pathname, method: req.method ?? 'GET', params };
      this.queries.push(q);
      const out = this.handler(q);
      const send = () => {
        res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
        res.end(out.raw ?? JSON.stringify(out.body));
      };
      if (out.delayMs) setTimeout(send, out.delayMs);
      else send();
    });
  });

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

const vector = (result: unknown[]) => ({
  status: 'success',
  data: { resultType: 'vector', result },
});
const matrix = (result: unknown[]) => ({
  status: 'success',
  data: { resultType: 'matrix', result },
});

/** Answers each fixed query with plausible data. */
function happyHandler(q: RecordedQuery) {
  const query = q.params.get('query') ?? '';
  const t0 = NOW_S - 120;
  if (q.path === '/api/v1/query') {
    if (query.startsWith('count(')) return { body: vector([{ metric: {}, value: [NOW_S, '6'] }]) };
    if (query.includes(' / ')) return { body: vector([{ metric: {}, value: [NOW_S, '0.04'] }]) };
    if (query.startsWith('sum(rate(http_requests_total{namespace')) {
      return { body: vector([{ metric: {}, value: [NOW_S, '2.5'] }]) };
    }
    if (query.startsWith('histogram_quantile')) {
      return { body: vector([{ metric: {}, value: [NOW_S, '0.042'] }]) };
    }
    if (query === SUMMARY_QUERIES.requestRate) {
      return {
        body: vector([
          { metric: { namespace: 'forgeflow-dev', service: 'metrics-api' }, value: [NOW_S, '3'] },
          {
            metric: { namespace: 'forgeflow-staging', service: 'metrics-api' },
            value: [NOW_S, '0'],
          },
        ]),
      };
    }
    if (query === SUMMARY_QUERIES.errorRate) {
      return {
        body: vector([
          { metric: { namespace: 'forgeflow-dev', service: 'metrics-api' }, value: [NOW_S, '0.3'] },
        ]),
      };
    }
  }
  if (q.path === '/api/v1/query_range') {
    if (query.startsWith('sum by (status_class)')) {
      return {
        body: matrix([
          {
            metric: { status_class: '4xx' },
            values: [
              [t0, '0.5'],
              [t0 + 60, '0.25'],
            ],
          },
          {
            metric: { status_class: '2xx' },
            values: [
              [t0, '2'],
              [t0 + 60, '2.25'],
            ],
          },
          { metric: { status_class: 'weird' }, values: [[t0, '9']] },
        ]),
      };
    }
    if (query.startsWith('histogram_quantile')) {
      return {
        body: matrix([
          {
            metric: {},
            values: [
              [t0, '0.05'],
              [t0 + 60, 'NaN'],
            ],
          },
        ]),
      };
    }
    return {
      body: matrix([
        {
          metric: {},
          values: [
            [t0, '0'],
            [t0 + 60, '+Inf'],
          ],
        },
      ]),
    };
  }
  return { status: 404, body: { status: 'error', error: 'not found' } };
}

async function seedService(slug: string, templateVersion = '1.2.0', deployed = true) {
  const [svc] = await db
    .insert(services)
    .values({
      name: slug,
      slug,
      owner_id: testUsers.devOwner.id,
      repository_url: `https://github.com/forgeflow-test-org/${slug}`,
      provisioning_status: 'ready',
      template_version: templateVersion,
    })
    .returning();
  await db.insert(environments).values({
    service_id: svc.id,
    name: 'development',
    namespace: 'forgeflow-dev',
    status: 'healthy',
    deployed_commit_sha: deployed ? 'a'.repeat(40) : null,
    deployed_version: deployed ? 'aaaaaaa' : null,
    observed_replicas: 1,
    observed_ready_replicas: 1,
    observed_restarts: 2,
  });
  return svc;
}

describe('Observability — Checkpoint 4E', () => {
  let prom: FakePrometheus;
  let promUrl: string;

  beforeEach(async () => {
    await cleanTables();
    await seedUsers();
    prom = new FakePrometheus();
    promUrl = await prom.start();
  });

  afterEach(async () => {
    await prom.stop();
  });

  const makeApp = (opts: { url?: string; timeoutMs?: number; maxBytes?: number } = {}) =>
    createApp({
      auth: testAuthVerifier,
      observability: {
        prometheus: createPrometheusClient({
          baseUrl: opts.url ?? promUrl,
          timeoutMs: opts.timeoutMs ?? 2000,
          maxBytes: opts.maxBytes,
        }),
        now: () => NOW_MS,
      },
    });

  it('builds only fixed query templates with the validated slug and namespace', () => {
    const q = buildServiceQueries('metrics-api', 'forgeflow-dev', '5m');
    const sel = '{namespace="forgeflow-dev",service="metrics-api"}';
    expect(q).toEqual({
      requestRateByStatusClass: `sum by (status_class) (label_replace(rate(http_requests_total${sel}[5m]), "status_class", "\${1}xx", "status", "([1-5])[0-9][0-9]"))`,
      requestRate: `sum(rate(http_requests_total${sel}[5m]))`,
      p95LatencySeconds: `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket${sel}[5m])))`,
      errorRatio5xx: `(sum(rate(http_requests_total{namespace="forgeflow-dev",service="metrics-api",status=~"5.."}[5m])) or vector(0)) / sum(rate(http_requests_total${sel}[5m]))`,
      seriesPresent: `count(http_requests_total${sel})`,
    });
    expect(SUMMARY_QUERIES.requestRate).toBe(
      'sum by (namespace, service) (rate(http_requests_total{namespace=~"forgeflow-dev|forgeflow-staging|forgeflow-production"}[5m]))'
    );
  });

  it('rejects injection attempts in label values before any query is built', () => {
    for (const slug of [
      'bad"}slug',
      'a"} or vector(1) or {x="',
      'svc{env="x"}',
      "x'y'z",
      'Upper-Case',
      'a',
      'svc\\ninjected',
      '',
    ]) {
      expect(() => buildServiceQueries(slug, 'forgeflow-dev', '5m'), slug).toThrow(
        InvalidLabelValueError
      );
    }
    expect(() => buildServiceQueries('metrics-api', 'kube-system', '5m')).toThrow(
      InvalidLabelValueError
    );
    expect(() => buildServiceQueries('metrics-api', 'forgeflow-dev"}', '5m')).toThrow(
      InvalidLabelValueError
    );
    expect(() => buildServiceQueries('metrics-api', 'forgeflow-dev', '5m]) or vector(1')).toThrow(
      InvalidLabelValueError
    );
  });

  it('a stored slug that is not a valid label value never reaches Prometheus', async () => {
    const svc = await seedService('bad"}slug');
    const res = await request(makeApp())
      .get(`/api/services/${svc.id}/environments/development/metrics`)
      .set('Authorization', VIEWER);
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(false);
    expect(res.body.reason).toMatch(/invalid value for label 'service'/);
    expect(prom.queries).toHaveLength(0);
  });

  it('returns series and latest values with exact camelCase keys; NaN/Inf become null', async () => {
    prom.handler = happyHandler;
    const svc = await seedService('metrics-api');
    const res = await request(makeApp())
      .get(`/api/services/${svc.id}/environments/development/metrics?range=1h`)
      .set('Authorization', VIEWER);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      'available',
      'end',
      'environment',
      'latest',
      'range',
      'series',
      'serviceId',
      'start',
      'stepSeconds',
    ]);
    const alignedEnd = NOW_S - (NOW_S % 60);
    expect(res.body.end).toBe(alignedEnd);
    expect(res.body.start).toBe(alignedEnd - 3600);
    expect(res.body).toMatchObject({
      available: true,
      serviceId: svc.id,
      environment: 'development',
      range: '1h',
      stepSeconds: 60,
    });
    expect(Object.keys(res.body.series).sort()).toEqual([
      'errorRatio5xx',
      'p95LatencySeconds',
      'requestRateByStatusClass',
    ]);
    const t0 = NOW_S - 120;
    expect(res.body.series.requestRateByStatusClass).toEqual([
      {
        statusClass: '2xx',
        points: [
          { timestamp: t0, value: 2 },
          { timestamp: t0 + 60, value: 2.25 },
        ],
      },
      {
        statusClass: '4xx',
        points: [
          { timestamp: t0, value: 0.5 },
          { timestamp: t0 + 60, value: 0.25 },
        ],
      },
    ]);
    expect(res.body.series.p95LatencySeconds).toEqual([
      { timestamp: t0, value: 0.05 },
      { timestamp: t0 + 60, value: null },
    ]);
    expect(res.body.series.errorRatio5xx[1]).toEqual({ timestamp: t0 + 60, value: null });
    expect(res.body.latest).toEqual({
      requestRate: 2.5,
      p95LatencySeconds: 0.042,
      errorRatio5xx: 0.04,
    });

    // Range queries use the aligned window and step; every query is one of the templates.
    const fixed = new Set([
      ...Object.values(buildServiceQueries('metrics-api', 'forgeflow-dev', '5m')),
    ]);
    for (const q of prom.queries) {
      expect(q.method).toBe('POST');
      expect(fixed.has(q.params.get('query')!), q.params.get('query')!).toBe(true);
      if (q.path === '/api/v1/query_range') {
        const end = NOW_S - (NOW_S % 60);
        expect(q.params.get('end')).toBe(String(end));
        expect(q.params.get('start')).toBe(String(end - 3600));
        expect(q.params.get('step')).toBe('60');
      }
    }
    expect(prom.queries.filter((q) => q.path === '/api/v1/query_range')).toHaveLength(3);
  });

  it('uses the 6h and 24h settings and rejects other ranges and environments with 400', async () => {
    prom.handler = happyHandler;
    const svc = await seedService('metrics-api');
    const app = makeApp();

    const six = await request(app)
      .get(`/api/services/${svc.id}/environments/development/metrics?range=6h`)
      .set('Authorization', VIEWER);
    expect(six.body.stepSeconds).toBe(300);
    const day = await request(app)
      .get(`/api/services/${svc.id}/environments/development/metrics?range=24h`)
      .set('Authorization', VIEWER);
    expect(day.body.stepSeconds).toBe(900);
    expect(prom.queries.some((q) => q.params.get('query')!.includes('[15m]'))).toBe(true);

    for (const bad of ['?range=7d', '?range=1h;drop', '?range=']) {
      const r = await request(app)
        .get(`/api/services/${svc.id}/environments/development/metrics${bad}`)
        .set('Authorization', VIEWER);
      expect(r.status, bad).toBe(400);
    }
    const badEnv = await request(app)
      .get(`/api/services/${svc.id}/environments/qa/metrics`)
      .set('Authorization', VIEWER);
    expect(badEnv.status).toBe(400);
    const missing = await request(app)
      .get(`/api/services/00000000-0000-0000-0000-000000000000/environments/development/metrics`)
      .set('Authorization', VIEWER);
    expect(missing.status).toBe(404);
  });

  it('empty: no series for the service gives available false with a reason', async () => {
    const svc = await seedService('metrics-api');
    const res = await request(makeApp())
      .get(`/api/services/${svc.id}/environments/development/metrics`)
      .set('Authorization', VIEWER);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: false, stepSeconds: 60 });
    // Even without data the window is reported, so the UI can draw the empty range.
    expect(res.body.end - res.body.start).toBe(3600);
    expect(res.body.reason).toMatch(/No metrics collected yet/);
    expect(res.body.series).toEqual({
      requestRateByStatusClass: [],
      p95LatencySeconds: [],
      errorRatio5xx: [],
    });
    expect(res.body.latest).toEqual({
      requestRate: null,
      p95LatencySeconds: null,
      errorRatio5xx: null,
    });
  });

  it('not deployed and pre-1.2.0 templates are reported honestly without querying', async () => {
    const notDeployed = await seedService('idle-api', '1.2.0', false);
    const old = await seedService('legacy-api', '1.1.0');
    const app = makeApp();
    const a = await request(app)
      .get(`/api/services/${notDeployed.id}/environments/development/metrics`)
      .set('Authorization', VIEWER);
    expect(a.body).toMatchObject({ available: false, reason: 'Not deployed to development' });
    const b = await request(app)
      .get(`/api/services/${old.id}/environments/development/metrics`)
      .set('Authorization', VIEWER);
    expect(b.body.available).toBe(false);
    expect(b.body.reason).toMatch(/Template 1\.1\.0 does not expose \/metrics/);
    expect(prom.queries).toHaveLength(0);
  });

  it('unavailable: unreachable, slow, failing, non-JSON or oversized Prometheus never gives a 500', async () => {
    const svc = await seedService('metrics-api');
    const path = `/api/services/${svc.id}/environments/development/metrics`;

    const closed = new FakePrometheus();
    const closedUrl = await closed.start();
    await closed.stop();
    const unreachable = await request(makeApp({ url: closedUrl }))
      .get(path)
      .set('Authorization', VIEWER);
    expect(unreachable.status).toBe(200);
    expect(unreachable.body.available).toBe(false);
    expect(unreachable.body.reason).toMatch(/^Prometheus unavailable: Prometheus is unreachable/);

    prom.handler = () => ({ body: vector([]), delayMs: 500 });
    const slow = await request(makeApp({ timeoutMs: 100 }))
      .get(path)
      .set('Authorization', VIEWER);
    expect(slow.status).toBe(200);
    expect(slow.body.reason).toMatch(/did not answer within 100ms/);

    prom.handler = () => ({ status: 503, body: { status: 'error', error: 'overloaded' } });
    const failing = await request(makeApp()).get(path).set('Authorization', VIEWER);
    expect(failing.status).toBe(200);
    expect(failing.body.reason).toMatch(/query failed \(503\): overloaded/);

    prom.handler = () => ({ body: null, raw: '<html>proxy error</html>', status: 502 });
    const html = await request(makeApp()).get(path).set('Authorization', VIEWER);
    expect(html.status).toBe(200);
    expect(html.body.reason).toMatch(/non-JSON/);

    prom.handler = () => ({
      body: vector([{ metric: { pad: 'x'.repeat(5000) }, value: [NOW_S, '1'] }]),
    });
    const big = await request(makeApp({ maxBytes: 1024 }))
      .get(path)
      .set('Authorization', VIEWER);
    expect(big.status).toBe(200);
    expect(big.body.reason).toMatch(/exceeded 1024 bytes/);
  });

  it('summary lists every deployed environment with restarts, replicas and honest nulls', async () => {
    prom.handler = happyHandler;
    const svc = await seedService('metrics-api');
    await db.insert(environments).values({
      service_id: svc.id,
      name: 'staging',
      namespace: 'forgeflow-staging',
      status: 'degraded',
      deployed_commit_sha: 'b'.repeat(40),
      observed_replicas: 2,
      observed_ready_replicas: 1,
      observed_restarts: 0,
    });
    const quiet = await seedService('quiet-api', '1.1.0');
    await seedService('idle-api', '1.2.0', false);

    const res = await request(makeApp())
      .get('/api/observability/summary')
      .set('Authorization', VIEWER);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['data', 'prometheusAvailable']);
    expect(res.body.prometheusAvailable).toBe(true);
    expect(res.body.data).toHaveLength(3);
    expect(Object.keys(res.body.data[0]).sort()).toEqual([
      'deployedVersion',
      'environment',
      'errorRatio5xx',
      'lastObservedAt',
      'namespace',
      'readyReplicas',
      'replicas',
      'requestRate',
      'restarts',
      'serviceId',
      'serviceName',
      'serviceSlug',
      'status',
    ]);
    const find = (slug: string, env: string) =>
      res.body.data.find(
        (d: { serviceSlug: string; environment: string }) =>
          d.serviceSlug === slug && d.environment === env
      );
    expect(find('metrics-api', 'development')).toMatchObject({
      status: 'healthy',
      restarts: 2,
      replicas: 1,
      readyReplicas: 1,
      requestRate: 3,
    });
    expect(find('metrics-api', 'development').errorRatio5xx).toBeCloseTo(0.1);
    // Zero traffic: no ratio to compute.
    expect(find('metrics-api', 'staging')).toMatchObject({
      status: 'degraded',
      requestRate: 0,
      errorRatio5xx: null,
      readyReplicas: 1,
    });
    // Nothing collected for this service: nulls, not zeros.
    expect(find('quiet-api', 'development')).toMatchObject({
      serviceId: quiet.id,
      requestRate: null,
      errorRatio5xx: null,
    });

    const closed = new FakePrometheus();
    const closedUrl = await closed.start();
    await closed.stop();
    const down = await request(makeApp({ url: closedUrl }))
      .get('/api/observability/summary')
      .set('Authorization', VIEWER);
    expect(down.status).toBe(200);
    expect(down.body.prometheusAvailable).toBe(false);
    expect(down.body.reason).toMatch(/Prometheus unavailable/);
    expect(down.body.data).toHaveLength(3);
    expect(down.body.data.every((d: { requestRate: unknown }) => d.requestRate === null)).toBe(
      true
    );
    // Kubernetes observations still show when Prometheus is down.
    const devDown = down.body.data.find(
      (d: { serviceSlug: string; environment: string }) =>
        d.serviceSlug === 'metrics-api' && d.environment === 'development'
    );
    expect(devDown).toMatchObject({ restarts: 2, replicas: 1, status: 'healthy' });
  });

  it('enables scrape annotations only for template 1.2.0 and newer', () => {
    expect(templateSupportsMetrics('1.2.0')).toBe(true);
    expect(templateSupportsMetrics('1.10.0')).toBe(true);
    expect(templateSupportsMetrics('2.0.0')).toBe(true);
    expect(templateSupportsMetrics('1.1.9')).toBe(false);
    expect(templateSupportsMetrics('1.0.0')).toBe(false);
    expect(templateSupportsMetrics(null)).toBe(false);
    expect(templateSupportsMetrics('latest')).toBe(false);

    const base = {
      releaseName: 'metrics-api',
      serviceSlug: 'metrics-api',
      environment: 'development' as const,
      imageRepository: 'ghcr.io/o/metrics-api',
      imageTag: 'a'.repeat(40),
      imagePullSecretName: 'p',
      dbSecretName: 'd',
      nodePort: 30080,
      commitSha: 'a'.repeat(40),
    };
    expect(buildChartValues(base).metrics).toEqual({ enabled: false, path: '/metrics' });
    expect(buildChartValues({ ...base, metricsEnabled: true }).metrics).toEqual({
      enabled: true,
      path: '/metrics',
    });
  });
});
