import { ARGOCD_REFRESH_ANNOTATION, K8sCommandError, type K8sRunner } from '../k8s/exec.js';
import { redactSecrets } from '../utils/redact.js';
import { ARGOCD_INITIATOR } from './paths.js';

/** The subset of an Argo CD Application object ForgeFlow reads. */
export interface ArgoApplication {
  metadata?: { name?: string; annotations?: Record<string, string> };
  operation?: unknown;
  status?: {
    sync?: { status?: string; revision?: string };
    health?: { status?: string; message?: string };
    conditions?: Array<{ type?: string; message?: string }>;
    operationState?: {
      phase?: string;
      message?: string;
      startedAt?: string;
      finishedAt?: string;
      retryCount?: number;
      operation?: { initiatedBy?: { username?: string; automated?: boolean } };
      syncResult?: { revision?: string };
    };
  };
}

export interface ArgoAppSummary {
  name: string;
  syncStatus: string | null;
  healthStatus: string | null;
  revision: string | null;
  operationPhase: string | null;
  operationRevision: string | null;
  operationMessage: string | null;
  operationStartedAt: string | null;
  operationInitiator: string | null;
  /** An operation is requested or running. */
  operationRunning: boolean;
  /** Failed attempts of the current operation that Argo CD is retrying (0 when none). */
  operationRetryCount: number;
  conditions: string[];
}

export const TERMINAL_FAILURE_PHASES = new Set(['Failed', 'Error']);

function isNotFound(err: unknown): boolean {
  return err instanceof K8sCommandError && /not\s*found/i.test(`${err.stderr} ${err.message}`);
}

export function summarizeApplication(app: ArgoApplication): ArgoAppSummary {
  const op = app.status?.operationState;
  const phase = op?.phase ?? null;
  return {
    name: app.metadata?.name ?? '',
    syncStatus: app.status?.sync?.status ?? null,
    healthStatus: app.status?.health?.status ?? null,
    revision: app.status?.sync?.revision ?? null,
    operationPhase: phase,
    operationRevision: op?.syncResult?.revision ?? null,
    operationMessage: op?.message ? redactSecrets(op.message) : null,
    operationStartedAt: op?.startedAt ?? null,
    operationInitiator: op?.operation?.initiatedBy?.username ?? null,
    operationRunning: app.operation !== undefined || phase === 'Running' || phase === 'Terminating',
    operationRetryCount: phase === 'Running' ? (op?.retryCount ?? 0) : 0,
    conditions: (app.status?.conditions ?? [])
      .map((c) => `${c.type ?? 'Condition'}: ${redactSecrets(c.message ?? '')}`.trim())
      .slice(0, 5),
  };
}

/** Human-readable, trimmed, redacted summary of an Application's state. */
export function describeApplication(app: ArgoAppSummary | null): string {
  if (!app) return 'Application not found';
  const parts = [
    `sync=${app.syncStatus ?? 'unknown'}`,
    `health=${app.healthStatus ?? 'unknown'}`,
    `revision=${app.revision ? app.revision.slice(0, 7) : 'none'}`,
  ];
  if (app.operationPhase) parts.push(`operation=${app.operationPhase}`);
  if (app.operationRetryCount > 0) parts.push(`retries=${app.operationRetryCount}`);
  if (app.operationMessage) parts.push(`message=${app.operationMessage}`);
  if (app.conditions.length > 0) parts.push(`conditions=[${app.conditions.join('; ')}]`);
  return redactSecrets(parts.join(', ')).slice(0, 1000);
}

export async function getApplication(
  argoRunner: K8sRunner,
  name: string
): Promise<ArgoAppSummary | null> {
  try {
    const res = await argoRunner.kubectl(['get', 'applications.argoproj.io', name, '-o', 'json']);
    return summarizeApplication(JSON.parse(res.stdout) as ArgoApplication);
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

export async function listApplications(argoRunner: K8sRunner): Promise<ArgoAppSummary[]> {
  const res = await argoRunner.kubectl(['get', 'applications.argoproj.io', '-o', 'json']);
  const parsed = JSON.parse(res.stdout) as { items?: ArgoApplication[] };
  return (parsed.items ?? []).map(summarizeApplication);
}

/** Patch body for a normal refresh (annotation documented by Argo CD). */
export function buildRefreshPatch(): string {
  return JSON.stringify({ metadata: { annotations: { [ARGOCD_REFRESH_ANNOTATION]: 'normal' } } });
}

/**
 * Patch body that starts a sync operation (Argo CD "sync with kubectl").
 * Built entirely from constants; never from user input.
 */
export function buildSyncPatch(): string {
  return JSON.stringify({
    operation: {
      initiatedBy: { username: ARGOCD_INITIATOR },
      sync: {
        prune: true,
        syncStrategy: { hook: {} },
        syncOptions: ['CreateNamespace=false', 'PrunePropagationPolicy=foreground'],
      },
    },
  });
}

export async function requestRefresh(argoRunner: K8sRunner, name: string): Promise<void> {
  await argoRunner.kubectl([
    'patch',
    'applications.argoproj.io',
    name,
    '--type',
    'merge',
    '-p',
    buildRefreshPatch(),
  ]);
}

export async function requestSync(argoRunner: K8sRunner, name: string): Promise<void> {
  await argoRunner.kubectl([
    'patch',
    'applications.argoproj.io',
    name,
    '--type',
    'merge',
    '-p',
    buildSyncPatch(),
  ]);
}

interface PodReadiness {
  metadata?: { name?: string };
  status?: { phase?: string; conditions?: Array<{ type?: string; status?: string }> };
}

/** Required Argo CD core components (pod name prefixes). */
export const REQUIRED_ARGOCD_COMPONENTS = [
  'argocd-application-controller',
  'argocd-applicationset-controller',
  'argocd-repo-server',
  'argocd-redis',
];

/** Returns a list of problems; empty when every required Argo CD component has a ready pod. */
export async function checkArgoPodsReady(argoRunner: K8sRunner): Promise<string[]> {
  const res = await argoRunner.kubectl(['get', 'pods', '-o', 'json']);
  const pods = ((JSON.parse(res.stdout) as { items?: PodReadiness[] }).items ?? []).map((p) => ({
    name: p.metadata?.name ?? '',
    ready:
      p.status?.phase === 'Running' &&
      (p.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True'),
  }));
  const problems: string[] = [];
  for (const component of REQUIRED_ARGOCD_COMPONENTS) {
    const matching = pods.filter((p) => p.name.startsWith(`${component}-`));
    if (matching.length === 0) problems.push(`${component}: no pod`);
    else if (!matching.some((p) => p.ready)) problems.push(`${component}: not ready`);
  }
  return problems;
}

export async function applicationSetExists(argoRunner: K8sRunner, name: string): Promise<boolean> {
  try {
    await argoRunner.kubectl(['get', 'applicationsets.argoproj.io', name, '-o', 'name']);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

interface K8sEventItem {
  type?: string;
  reason?: string;
  message?: string;
  involvedObject?: { kind?: string; name?: string };
  lastTimestamp?: string;
  eventTime?: string;
  metadata?: { creationTimestamp?: string };
}

/** Up to `limit` most recent Warning events in the runner's namespace, trimmed and redacted. */
export async function recentWarningEvents(
  envRunner: K8sRunner,
  serviceSlug: string,
  limit = 5
): Promise<string[]> {
  try {
    const res = await envRunner.kubectl([
      'get',
      'events',
      '--field-selector',
      'type=Warning',
      '-o',
      'json',
    ]);
    const items = (JSON.parse(res.stdout) as { items?: K8sEventItem[] }).items ?? [];
    return items
      .filter((e) => (e.involvedObject?.name ?? '').startsWith(serviceSlug))
      .sort((a, b) => {
        const ta = a.lastTimestamp ?? a.eventTime ?? a.metadata?.creationTimestamp ?? '';
        const tb = b.lastTimestamp ?? b.eventTime ?? b.metadata?.creationTimestamp ?? '';
        return tb.localeCompare(ta);
      })
      .slice(0, limit)
      .map((e) =>
        redactSecrets(
          `${e.reason ?? 'Warning'} ${e.involvedObject?.kind ?? ''}/${e.involvedObject?.name ?? ''}: ${e.message ?? ''}`
        ).slice(0, 200)
      );
  } catch {
    return [];
  }
}
