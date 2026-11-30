import React from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  CheckCircle2,
  CircleDashed,
  RefreshCw,
  Settings,
  ShieldCheck,
  XCircle,
  AlertCircle,
} from 'lucide-react';
import type {
  EnvironmentStatus,
  IntegrationCheck,
  IntegrationState,
} from '@forgeflow/shared-types';
import {
  fetchApprovalSettings,
  fetchDashboardSummary,
  fetchIntegrationsStatus,
} from '../lib/api-client';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Skeleton } from '../components/ui/skeleton';

const STATE_UI: Record<
  IntegrationState,
  { label: string; variant: 'healthy' | 'failed' | 'unknown' | 'degraded'; icon: React.ReactNode }
> = {
  ok: {
    label: 'Connected',
    variant: 'healthy',
    icon: <CheckCircle2 className="h-4 w-4 text-emerald-400" />,
  },
  error: {
    label: 'Problem',
    variant: 'failed',
    icon: <XCircle className="h-4 w-4 text-rose-400" />,
  },
  not_configured: {
    label: 'Not configured',
    variant: 'degraded',
    icon: <AlertCircle className="h-4 w-4 text-amber-400" />,
  },
  unknown: {
    label: 'Unknown',
    variant: 'unknown',
    icon: <CircleDashed className="h-4 w-4 text-slate-400" />,
  },
};

const STATUS_ORDER: EnvironmentStatus[] = ['healthy', 'degraded', 'drifted', 'failed', 'unknown'];

function IntegrationCard({ check }: { check: IntegrationCheck }) {
  const ui = STATE_UI[check.state];
  const details = Object.entries(check.details);
  return (
    <Card data-testid={`integration-${check.name}`}>
      <CardContent className="space-y-2 p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {ui.icon}
            <span className="font-semibold text-white">{check.label}</span>
          </div>
          <Badge variant={ui.variant}>{ui.label}</Badge>
        </div>
        <p className="text-sm text-slate-300">{check.message}</p>
        {details.length > 0 && (
          <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {details.map(([k, v]) => (
              <div key={k} className="flex gap-1">
                <dt className="text-slate-500">{k}</dt>
                <dd className="font-mono text-slate-300">{String(v)}</dd>
              </div>
            ))}
          </dl>
        )}
        <p className="text-[11px] text-slate-500">
          Checked by the {check.source === 'worker' ? 'worker' : 'API'}
          {check.checkedAt ? ` · ${new Date(check.checkedAt).toLocaleString()}` : ' · never'}
        </p>
      </CardContent>
    </Card>
  );
}

export function SettingsPage() {
  const integrations = useQuery({
    queryKey: ['integrationsStatus'],
    queryFn: fetchIntegrationsStatus,
    refetchInterval: 30000,
  });
  const summary = useQuery({ queryKey: ['dashboardSummary'], queryFn: fetchDashboardSummary });
  const approvalSettings = useQuery({
    queryKey: ['approvalSettings'],
    queryFn: fetchApprovalSettings,
  });

  return (
    <div className="max-w-7xl space-y-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center space-x-2 text-2xl font-bold tracking-tight text-white">
            <Settings className="h-6 w-6 text-indigo-400" />
            <span>Settings</span>
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Live status of the systems ForgeFlow depends on. Secret values are never shown.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="space-x-1.5"
          onClick={() => void integrations.refetch()}
          disabled={integrations.isFetching}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${integrations.isFetching ? 'animate-spin' : ''}`} />
          <span>Re-check</span>
        </Button>
      </div>

      <section className="space-y-3" aria-labelledby="integrations-heading">
        <h2 id="integrations-heading" className="text-lg font-semibold text-white">
          Integrations
        </h2>
        {integrations.isLoading ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-32 w-full" />
            ))}
          </div>
        ) : integrations.error ? (
          <Card>
            <CardContent className="p-6 text-sm text-rose-300">
              Could not load integration status: {(integrations.error as Error).message}
            </CardContent>
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {integrations.data?.checks.map((c) => (
              <IntegrationCard key={c.name} check={c} />
            ))}
          </div>
        )}
        <p className="text-xs text-slate-500">
          Argo CD and GHCR are checked by the worker, the only process holding the cluster and
          registry credentials; it reports every minute (GHCR every five minutes).
        </p>
      </section>

      <section className="space-y-3" aria-labelledby="environments-heading">
        <h2 id="environments-heading" className="text-lg font-semibold text-white">
          Environments
        </h2>
        <Card>
          <CardContent className="overflow-x-auto p-0">
            {summary.isLoading ? (
              <Skeleton className="m-6 h-24" />
            ) : (
              <table className="w-full text-left text-sm">
                <thead className="text-xs uppercase text-slate-400">
                  <tr>
                    <th className="px-6 py-3 font-medium">Environment</th>
                    <th className="px-6 py-3 font-medium">Namespace</th>
                    <th className="px-6 py-3 font-medium">Deployed services</th>
                    <th className="px-6 py-3 font-medium">Status</th>
                    <th className="px-6 py-3 font-medium">NodePorts</th>
                    <th className="px-6 py-3 font-medium">Changes</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.data?.environments.map((e) => (
                    <tr key={e.name} className="border-t border-slate-800">
                      <td className="px-6 py-3 font-medium capitalize text-white">{e.name}</td>
                      <td className="px-6 py-3 font-mono text-xs text-slate-300">{e.namespace}</td>
                      <td className="px-6 py-3 text-slate-300">{e.deployedServices}</td>
                      <td className="px-6 py-3">
                        <div className="flex flex-wrap gap-1">
                          {STATUS_ORDER.filter((s) => e.statusCounts[s] > 0).map((s) => (
                            <Badge
                              key={s}
                              variant={
                                s === 'healthy'
                                  ? 'healthy'
                                  : s === 'failed'
                                    ? 'failed'
                                    : s === 'unknown'
                                      ? 'unknown'
                                      : 'degraded'
                              }
                              className="capitalize"
                            >
                              {e.statusCounts[s]} {s}
                            </Badge>
                          ))}
                          {e.deployedServices === 0 && <span className="text-slate-500">—</span>}
                        </div>
                      </td>
                      <td className="px-6 py-3 font-mono text-xs text-slate-300">
                        {e.nodePorts.length > 0 ? e.nodePorts.join(', ') : '—'}
                      </td>
                      <td className="px-6 py-3 text-xs">
                        {approvalSettings.data?.approvalRequiredEnvironments.includes(e.name) ? (
                          <span className="inline-flex items-center gap-1 text-amber-300">
                            <ShieldCheck className="h-3.5 w-3.5" />
                            Requires approval
                          </span>
                        ) : (
                          <span className="text-slate-400">Direct</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
        <p className="text-xs text-slate-500">
          Applications use NodePorts 30080–30119 on 127.0.0.1 (unique across environments);
          Prometheus uses 30120.
        </p>
      </section>

      <section className="space-y-3" aria-labelledby="access-heading">
        <h2 id="access-heading" className="text-lg font-semibold text-white">
          Access & approvals
        </h2>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              {approvalSettings.data?.singleUserMode ? 'Local single-user mode' : 'Authenticated'}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm text-slate-300">
            {approvalSettings.data?.singleUserMode && (
              <p>
                There is no sign-in yet: every request acts as the built-in local admin, and the API
                listens on 127.0.0.1 only. This is the intended design: ForgeFlow is a local,
                single-user platform.
              </p>
            )}
            <p>
              Four-eyes rule (<code className="font-mono text-xs">APPROVAL_DISTINCT_APPROVER</code>
              ):{' '}
              <strong>
                {approvalSettings.data?.distinctApproverRequired
                  ? 'on: a requester cannot approve their own request'
                  : 'off: a requester may approve their own request'}
              </strong>
            </p>
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
