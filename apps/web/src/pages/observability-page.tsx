import React, { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { Activity, AlertTriangle, BarChart3, RefreshCw, ServerCrash } from 'lucide-react';
import type {
  EnvironmentName,
  EnvironmentStatus,
  MetricsRange,
  ObservabilitySummaryItem,
  StatusClass,
} from '@forgeflow/shared-types';
import { fetchObservabilitySummary, fetchServiceMetrics } from '../lib/api-client';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Select } from '../components/ui/select';
import { Skeleton } from '../components/ui/skeleton';
import { LineChart, type ChartSeries } from '../components/charts/line-chart';

// Reference palette, dark steps. 2xx/4xx/5xx take the first three slots (blue, orange,
// aqua), which validate on every pair against the slate-900 surface; rarer classes follow.
const STATUS_CLASS_COLORS: Record<StatusClass, string> = {
  '2xx': '#338ced',
  '4xx': '#e76624',
  '5xx': '#00a888',
  '3xx': '#d28e05',
  '1xx': '#e24d8b',
};
const SINGLE_SERIES_COLOR = '#338ced';
const ENV_ORDER: EnvironmentName[] = ['development', 'staging', 'production'];
const RANGES: MetricsRange[] = ['1h', '6h', '24h'];

function formatRate(v: number): string {
  if (v === 0) return '0';
  if (v < 0.01) return v.toExponential(1);
  return v < 10 ? v.toFixed(2) : v.toFixed(0);
}
const formatSeconds = (v: number) => (v < 1 ? `${(v * 1000).toFixed(0)} ms` : `${v.toFixed(2)} s`);
const formatRatio = (v: number) => `${(v * 100).toFixed(v > 0 && v < 0.01 ? 2 : 1)}%`;

function StatusBadge({ status }: { status: EnvironmentStatus }) {
  const variant =
    status === 'healthy'
      ? 'healthy'
      : status === 'failed'
        ? 'failed'
        : status === 'degraded' || status === 'drifted'
          ? 'degraded'
          : 'unknown';
  return (
    <Badge variant={variant} className="capitalize">
      {status}
    </Badge>
  );
}

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <div className="text-xs uppercase tracking-wide text-slate-400">{label}</div>
      <div className="mt-1 text-xl font-semibold text-white">{value}</div>
      {hint && <div className="mt-0.5 text-[11px] text-slate-500">{hint}</div>}
    </div>
  );
}

const keyOf = (i: Pick<ObservabilitySummaryItem, 'serviceId' | 'environment'>) =>
  `${i.serviceId}:${i.environment}`;

export function ObservabilityPage() {
  const [params, setParams] = useSearchParams();
  const [range, setRange] = useState<MetricsRange>(
    (RANGES as string[]).includes(params.get('range') ?? '')
      ? (params.get('range') as MetricsRange)
      : '1h'
  );

  const summaryQuery = useQuery({
    queryKey: ['observabilitySummary'],
    queryFn: fetchObservabilitySummary,
    refetchInterval: 15000,
  });
  const items = useMemo(() => summaryQuery.data?.data ?? [], [summaryQuery.data]);

  const services = useMemo(() => {
    const map = new Map<string, string>();
    for (const i of items) map.set(i.serviceId, i.serviceName);
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [items]);

  const serviceId = params.get('service') ?? services[0]?.[0] ?? '';
  const envsForService = ENV_ORDER.filter((e) =>
    items.some((i) => i.serviceId === serviceId && i.environment === e)
  );
  const requestedEnv = params.get('env') as EnvironmentName | null;
  const environment: EnvironmentName | undefined =
    requestedEnv && envsForService.includes(requestedEnv) ? requestedEnv : envsForService[0];

  // Keep the URL in step with what is shown (shareable link).
  useEffect(() => {
    if (!serviceId || !environment) return;
    const next = new URLSearchParams({ service: serviceId, env: environment, range });
    if (next.toString() !== params.toString()) setParams(next, { replace: true });
  }, [serviceId, environment, range, params, setParams]);

  const selected = items.find((i) => i.serviceId === serviceId && i.environment === environment);

  const metricsQuery = useQuery({
    queryKey: ['serviceMetrics', serviceId, environment, range],
    queryFn: () => fetchServiceMetrics(serviceId, environment!, range),
    enabled: Boolean(serviceId && environment),
    refetchInterval: 15000,
  });
  const metrics = metricsQuery.data;

  const rateSeries: ChartSeries[] = (metrics?.series.requestRateByStatusClass ?? []).map((s) => ({
    key: s.statusClass,
    label: s.statusClass,
    color: STATUS_CLASS_COLORS[s.statusClass],
    points: s.points,
  }));

  const select = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) next.set(k, v);
    setParams(next, { replace: true });
  };

  const prometheusDown =
    summaryQuery.data?.prometheusAvailable === false ||
    (metrics && !metrics.available && metrics.reason?.startsWith('Prometheus unavailable'));

  return (
    <div className="space-y-6 max-w-7xl">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center space-x-2 text-2xl font-bold tracking-tight text-white">
            <Activity className="h-6 w-6 text-indigo-400" />
            <span>Observability</span>
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Request rate, latency and errors collected by Prometheus from services on template 1.2.0
            or newer. Only data Prometheus actually collected is shown.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void summaryQuery.refetch();
            void metricsQuery.refetch();
          }}
          className="space-x-1.5"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>Refresh</span>
        </Button>
      </div>

      {summaryQuery.isLoading ? (
        <div className="space-y-4">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : summaryQuery.error ? (
        <Card>
          <CardContent className="p-6 text-sm text-rose-300">
            Could not load observability data: {(summaryQuery.error as Error).message}
          </CardContent>
        </Card>
      ) : items.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 p-10 text-center">
            <BarChart3 className="h-10 w-10 text-slate-600" />
            <div className="text-lg font-semibold text-white">Nothing deployed yet</div>
            <p className="max-w-md text-sm text-slate-400">
              Deploy a service to an environment and its metrics appear here once Prometheus scrapes
              it.
            </p>
            <Link to="/services" className="text-sm text-indigo-400 hover:underline">
              Go to the service catalog
            </Link>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Filters: one row above the charts */}
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1">
              <span className="block text-xs font-semibold uppercase text-slate-400">Service</span>
              <Select
                aria-label="Service"
                value={serviceId}
                onChange={(e) => select({ service: e.target.value })}
                className="w-56"
              >
                {services.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </Select>
            </label>
            <label className="space-y-1">
              <span className="block text-xs font-semibold uppercase text-slate-400">
                Environment
              </span>
              <Select
                aria-label="Environment"
                value={environment ?? ''}
                onChange={(e) => select({ env: e.target.value })}
                className="w-44"
              >
                {envsForService.map((e) => (
                  <option key={e} value={e}>
                    {e}
                  </option>
                ))}
              </Select>
            </label>
            <div className="space-y-1">
              <span className="block text-xs font-semibold uppercase text-slate-400">Range</span>
              <div className="flex overflow-hidden rounded-md border border-slate-700" role="group">
                {RANGES.map((r) => (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={r === range}
                    onClick={() => setRange(r)}
                    className={`px-3 py-1.5 text-sm ${
                      r === range
                        ? 'bg-indigo-600 text-white'
                        : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    {r}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Kubernetes observations (from the reconciler, independent of Prometheus) */}
          {selected && (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="Status" value={<StatusBadge status={selected.status} />} />
              <Stat
                label="Replicas"
                value={
                  selected.replicas === null
                    ? '—'
                    : `${selected.readyReplicas ?? 0} / ${selected.replicas}`
                }
                hint="ready / desired"
              />
              <Stat label="Restarts" value={selected.restarts ?? '—'} />
              <Stat
                label="Last observed"
                value={
                  <span className="text-base">
                    {selected.lastObservedAt
                      ? new Date(selected.lastObservedAt).toLocaleTimeString()
                      : '—'}
                  </span>
                }
                hint={selected.deployedVersion ? `version ${selected.deployedVersion}` : undefined}
              />
            </div>
          )}

          {prometheusDown ? (
            <Card className="border-amber-500/30">
              <CardContent className="flex items-start gap-3 p-6">
                <ServerCrash className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
                <div className="space-y-1 text-sm">
                  <div className="font-semibold text-amber-200">Prometheus unavailable</div>
                  <p className="text-slate-400">
                    {(metrics?.reason ?? summaryQuery.data?.reason ?? '').replace(
                      /^Prometheus unavailable:\s*/,
                      ''
                    )}
                    . Install or restart it with{' '}
                    <code className="font-mono text-slate-300">pnpm k8s:monitoring</code>. The
                    Kubernetes figures above still come from the cluster.
                  </p>
                </div>
              </CardContent>
            </Card>
          ) : metricsQuery.isLoading ? (
            <Skeleton className="h-64 w-full" />
          ) : metricsQuery.error ? (
            <Card>
              <CardContent className="p-6 text-sm text-rose-300">
                Could not load metrics: {(metricsQuery.error as Error).message}
              </CardContent>
            </Card>
          ) : metrics && !metrics.available ? (
            <Card>
              <CardContent className="flex items-start gap-3 p-6">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-slate-400" />
                <div className="space-y-1 text-sm">
                  <div className="font-semibold text-white">No metrics yet</div>
                  <p className="text-slate-400">{metrics.reason}.</p>
                  <p className="text-slate-500">
                    Prometheus scrapes every 15 seconds; traffic sent before the first scrape of a
                    new pod is not counted as a rate.
                  </p>
                </div>
              </CardContent>
            </Card>
          ) : metrics ? (
            <>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <Stat
                  label="Request rate"
                  value={
                    metrics.latest.requestRate === null
                      ? '—'
                      : `${formatRate(metrics.latest.requestRate)} req/s`
                  }
                  hint="last 5 minutes"
                />
                <Stat
                  label="p95 latency"
                  value={
                    metrics.latest.p95LatencySeconds === null
                      ? '—'
                      : formatSeconds(metrics.latest.p95LatencySeconds)
                  }
                  hint="last 5 minutes"
                />
                <Stat
                  label="5xx ratio"
                  value={
                    metrics.latest.errorRatio5xx === null
                      ? '—'
                      : formatRatio(metrics.latest.errorRatio5xx)
                  }
                  hint={metrics.latest.errorRatio5xx === null ? 'no traffic' : 'last 5 minutes'}
                />
              </div>

              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">Request rate by status class (req/s)</CardTitle>
                </CardHeader>
                <CardContent>
                  {rateSeries.length === 0 ? (
                    <p className="text-sm text-slate-400">No requests in this range.</p>
                  ) : (
                    <LineChart
                      title="Request rate by status class"
                      series={rateSeries}
                      formatValue={formatRate}
                      xDomain={[metrics.start, metrics.end]}
                      stepSeconds={metrics.stepSeconds}
                    />
                  )}
                </CardContent>
              </Card>

              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base">p95 latency</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <LineChart
                      title="p95 latency"
                      series={[
                        {
                          key: 'p95',
                          label: 'p95',
                          color: SINGLE_SERIES_COLOR,
                          points: metrics.series.p95LatencySeconds,
                        },
                      ]}
                      formatValue={formatSeconds}
                      xDomain={[metrics.start, metrics.end]}
                      stepSeconds={metrics.stepSeconds}
                    />
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base">5xx ratio</CardTitle>
                  </CardHeader>
                  <CardContent>
                    {metrics.series.errorRatio5xx.length === 0 ? (
                      <p className="text-sm text-slate-400">No traffic in this range.</p>
                    ) : (
                      <LineChart
                        title="5xx ratio"
                        series={[
                          {
                            key: 'err',
                            label: '5xx ratio',
                            color: SINGLE_SERIES_COLOR,
                            points: metrics.series.errorRatio5xx,
                          },
                        ]}
                        formatValue={formatRatio}
                        xDomain={[metrics.start, metrics.end]}
                        stepSeconds={metrics.stepSeconds}
                        yMax={Math.max(
                          0.05,
                          ...metrics.series.errorRatio5xx.map((p) => p.value ?? 0)
                        )}
                      />
                    )}
                  </CardContent>
                </Card>
              </div>
              <p className="text-xs text-slate-500">
                Step {metrics.stepSeconds}s · points are aligned to the step, so the newest point
                can trail by up to one step.
              </p>
            </>
          ) : null}

          {/* Every deployed environment */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">All deployed environments</CardTitle>
            </CardHeader>
            <CardContent className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs uppercase text-slate-400">
                  <tr>
                    <th className="py-2 pr-4 font-medium">Service</th>
                    <th className="py-2 pr-4 font-medium">Environment</th>
                    <th className="py-2 pr-4 font-medium">Status</th>
                    <th className="py-2 pr-4 font-medium">Replicas</th>
                    <th className="py-2 pr-4 font-medium">Restarts</th>
                    <th className="py-2 pr-4 font-medium">Req/s</th>
                    <th className="py-2 pr-4 font-medium">5xx</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((i) => (
                    <tr
                      key={keyOf(i)}
                      className={`border-t border-slate-800 ${
                        keyOf(i) === (selected ? keyOf(selected) : '') ? 'bg-slate-800/40' : ''
                      }`}
                    >
                      <td className="py-2 pr-4">
                        <button
                          type="button"
                          className="text-indigo-400 hover:underline"
                          onClick={() => select({ service: i.serviceId, env: i.environment })}
                        >
                          {i.serviceName}
                        </button>
                      </td>
                      <td className="py-2 pr-4 font-mono text-xs text-slate-300">
                        {i.environment}
                      </td>
                      <td className="py-2 pr-4">
                        <StatusBadge status={i.status} />
                      </td>
                      <td className="py-2 pr-4 font-mono text-xs text-slate-300">
                        {i.replicas === null ? '—' : `${i.readyReplicas ?? 0}/${i.replicas}`}
                      </td>
                      <td className="py-2 pr-4 font-mono text-xs text-slate-300">
                        {i.restarts ?? '—'}
                      </td>
                      <td className="py-2 pr-4 font-mono text-xs text-slate-300">
                        {i.requestRate === null ? '—' : formatRate(i.requestRate)}
                      </td>
                      <td className="py-2 pr-4 font-mono text-xs text-slate-300">
                        {i.errorRatio5xx === null ? '—' : formatRatio(i.errorRatio5xx)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-xs text-slate-500">
                — means Prometheus collected nothing for that environment (for example a service on
                a template older than 1.2.0).
              </p>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
