import React from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ExternalLink,
  GitBranch,
  RefreshCw,
  Rocket,
  ShieldCheck,
} from 'lucide-react';
import type {
  DeploymentItem,
  EnvironmentItem,
  EnvironmentName,
  EnvironmentStatus,
} from '@forgeflow/shared-types';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent } from './ui/card';
import { isSafeApplicationUrl } from '../lib/utils';

const TITLES: Record<EnvironmentName, string> = {
  development: 'Development',
  staging: 'Staging',
  production: 'Production',
};
const DEFAULT_NAMESPACES: Record<EnvironmentName, string> = {
  development: 'forgeflow-dev',
  staging: 'forgeflow-staging',
  production: 'forgeflow-production',
};

function healthVariant(status: EnvironmentStatus) {
  if (status === 'healthy') return 'healthy' as const;
  if (status === 'failed') return 'failed' as const;
  if (status === 'degraded' || status === 'drifted') return 'degraded' as const;
  return 'unknown' as const;
}

/** Argo CD reports its own words (Synced/OutOfSync, Healthy/Progressing/Degraded/Missing). */
function argoVariant(value: string) {
  if (value === 'Synced' || value === 'Healthy') return 'healthy' as const;
  if (value === 'Degraded' || value === 'Missing') return 'failed' as const;
  if (value === 'OutOfSync' || value === 'Progressing' || value === 'Suspended')
    return 'degraded' as const;
  return 'unknown' as const;
}

interface EnvironmentCardProps {
  name: EnvironmentName;
  env: EnvironmentItem | undefined;
  /** The open change for this environment (pending approval, queued or in progress). */
  openChange: DeploymentItem | undefined;
  requiresApproval: boolean;
  canModify: boolean;
  serviceReady: boolean;
  syncing: boolean;
  onDeploy: (env: EnvironmentName) => void;
  onUndeploy: (env: EnvironmentName) => void;
  onSync: (env: EnvironmentName) => void;
}

export function EnvironmentCard({
  name,
  env,
  openChange,
  requiresApproval,
  canModify,
  serviceReady,
  syncing,
  onDeploy,
  onUndeploy,
  onSync,
}: EnvironmentCardProps) {
  const deployed = Boolean(env?.deployedCommitSha);
  const status: EnvironmentStatus = deployed ? (env?.status ?? 'unknown') : 'unknown';
  const drifted = deployed && status === 'drifted';
  const failed = deployed && status === 'failed';
  const busy = Boolean(openChange);
  const reason = env?.lastObservedError;
  const argoDetail = env?.argocdMessage;

  return (
    <Card
      data-testid={`env-card-${name}`}
      className={`bg-slate-900/60 ${
        drifted
          ? 'border-amber-500/60 ring-1 ring-amber-500/30'
          : failed
            ? 'border-rose-500/50'
            : 'border-slate-800'
      }`}
    >
      <CardContent className="space-y-4 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold text-white">{TITLES[name]}</h3>
              {deployed ? (
                <Badge variant={healthVariant(status)} className="capitalize">
                  {status}
                </Badge>
              ) : (
                <Badge variant="outline" className="text-slate-400">
                  Not deployed
                </Badge>
              )}
              {requiresApproval && (
                <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                  <ShieldCheck className="h-3 w-3" />
                  Requires approval
                </span>
              )}
            </div>
            <p className="mt-1 font-mono text-xs text-slate-400">
              {env?.cluster ?? 'kind-forgeflow'} / {env?.namespace ?? DEFAULT_NAMESPACES[name]}
            </p>
          </div>
        </div>

        {deployed && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-slate-500">Argo CD</span>
            {env?.argocdSyncStatus ? (
              <Badge variant={argoVariant(env.argocdSyncStatus)}>{env.argocdSyncStatus}</Badge>
            ) : (
              <Badge variant="unknown">sync unknown</Badge>
            )}
            {env?.argocdHealthStatus ? (
              <Badge variant={argoVariant(env.argocdHealthStatus)}>{env.argocdHealthStatus}</Badge>
            ) : (
              <Badge variant="unknown">health unknown</Badge>
            )}
          </div>
        )}

        <dl className="grid grid-cols-2 gap-3 border-t border-slate-800 pt-3 text-xs">
          <div>
            <dt className="mb-1 font-semibold uppercase text-slate-400">Version</dt>
            <dd className="font-mono text-slate-200">
              {env?.deployedCommitSha ? env.deployedCommitSha.slice(0, 7) : '—'}
            </dd>
          </div>
          <div>
            <dt className="mb-1 font-semibold uppercase text-slate-400">Replicas</dt>
            <dd className="font-mono text-slate-200">
              {deployed
                ? `${env?.observedReadyReplicas ?? 0} / ${env?.observedReplicas ?? 0} ready`
                : '—'}
            </dd>
          </div>
          <div>
            <dt className="mb-1 font-semibold uppercase text-slate-400">Restarts</dt>
            <dd className="font-mono text-slate-200">
              {deployed ? (env?.observedRestarts ?? '—') : '—'}
            </dd>
          </div>
          <div>
            <dt className="mb-1 font-semibold uppercase text-slate-400">Application</dt>
            <dd>
              {deployed && isSafeApplicationUrl(env?.url) ? (
                <a
                  href={env.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-indigo-400 hover:underline"
                >
                  <span>Open :{new URL(env.url).port}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : (
                <span className="text-slate-500">—</span>
              )}
            </dd>
          </div>
          <div className="col-span-2">
            <dt className="mb-1 font-semibold uppercase text-slate-400">Last observed</dt>
            <dd className="font-mono text-slate-400">
              {env?.lastObservedAt ? new Date(env.lastObservedAt).toLocaleString() : 'Never'}
              {env?.gitopsRevision && (
                <span className="ml-2 inline-flex items-center gap-1 text-slate-500">
                  <GitBranch className="h-3 w-3" />
                  gitops {env.gitopsRevision.slice(0, 7)}
                </span>
              )}
            </dd>
          </div>
        </dl>

        {drifted && (
          <div className="flex gap-2 rounded border border-amber-500/30 bg-amber-950/30 p-2.5 text-xs text-amber-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              Drifted: the live state differs from what is committed in the GitOps repository (Argo
              CD does not self-heal). Use <strong>Sync</strong> to restore the committed state.
            </span>
          </div>
        )}
        {deployed && reason && (
          <div
            className={`break-words rounded border p-2.5 text-xs ${
              failed
                ? 'border-rose-500/30 bg-rose-950/30 text-rose-200'
                : 'border-amber-500/30 bg-amber-950/20 text-amber-200'
            }`}
          >
            {reason}
          </div>
        )}
        {deployed && argoDetail && (status !== 'healthy' || !reason) && (
          <details className="text-[11px] text-slate-400">
            <summary className="cursor-pointer select-none hover:text-slate-200">
              Argo CD detail
            </summary>
            <div className="mt-1 break-words rounded border border-slate-700 bg-slate-950/40 p-2 font-mono">
              {argoDetail}
            </div>
          </details>
        )}

        {openChange && (
          <div className="rounded border border-indigo-500/30 bg-indigo-950/30 p-2.5 text-xs text-indigo-200">
            {openChange.status === 'pending_approval' ? (
              <>
                A {openChange.action} of{' '}
                <span className="font-mono">{openChange.commitSha.slice(0, 7)}</span> is waiting for
                approval.{' '}
                <Link to="/approvals" className="underline">
                  Review it
                </Link>
              </>
            ) : (
              <>
                A {openChange.action} is {openChange.status.replace('_', ' ')}.
                {openChange.workflowRunId && (
                  <>
                    {' '}
                    <Link to={`/workflows/${openChange.workflowRunId}`} className="underline">
                      Follow it
                    </Link>
                  </>
                )}
              </>
            )}
          </div>
        )}

        {canModify && serviceReady && (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => onDeploy(name)}
              disabled={busy}
              className="space-x-1.5"
            >
              <Rocket className="h-3.5 w-3.5" />
              <span>{requiresApproval ? 'Request deploy' : 'Deploy'}</span>
            </Button>
            {deployed && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => onSync(name)}
                disabled={busy || syncing}
                className="space-x-1.5"
                title="Ask Argo CD to apply the committed state again"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                <span>Sync</span>
              </Button>
            )}
            {deployed && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => onUndeploy(name)}
                disabled={busy}
                className="border-rose-500/30 text-rose-300 hover:bg-rose-950/30"
              >
                Undeploy
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
