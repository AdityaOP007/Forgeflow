import { Router } from 'express';
import type { Request, Response } from 'express';
import type {
  GitHubIntegrationStatus,
  IntegrationCheck,
  IntegrationsStatusResponse,
} from '@forgeflow/shared-types';
import { db } from '../../db/client.js';
import { systemChecks } from '../../db/schema.js';
import { getEnv, getGitHubConfig, type GitHubConfig } from '../../config/env.js';
import { RealGitHubClient } from '../../github/client.js';
import type { GitHubClient } from '../../github/types.js';
import { redactSecrets } from '../../utils/redact.js';

const CACHE_TTL_MS = 30 * 1000;

interface CachedStatus {
  status: GitHubIntegrationStatus;
  expiresAtMs: number;
}

let cachedStatus: CachedStatus | null = null;

export function resetGitHubIntegrationCache(): void {
  cachedStatus = null;
}

export interface IntegrationsRouterOptions {
  createClient?: (config: GitHubConfig) => GitHubClient;
  checkPrometheus?: () => Promise<IntegrationCheck>;
  now?: () => number;
}

/** Worker results older than this are reported as unknown (the worker may not be running). */
export const WORKER_CHECK_STALE_MS = 5 * 60 * 1000;

const WORKER_CHECK_LABELS: Record<'argocd' | 'ghcr', string> = {
  argocd: 'Argo CD',
  ghcr: 'GHCR image pulls',
};

function flatDetails(raw: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export async function readWorkerChecks(
  nowMs: number = Date.now()
): Promise<Record<'argocd' | 'ghcr', IntegrationCheck>> {
  const rows = await db.select().from(systemChecks);
  const result = {} as Record<'argocd' | 'ghcr', IntegrationCheck>;
  for (const name of ['argocd', 'ghcr'] as const) {
    const row = rows.find((r) => r.name === name);
    const base = { name, label: WORKER_CHECK_LABELS[name], source: 'worker' as const };
    if (!row) {
      result[name] = {
        ...base,
        state: 'unknown',
        message: 'Not reported yet: the worker runs this check (start it with pnpm dev)',
        checkedAt: null,
        details: {},
      };
      continue;
    }
    const stale = nowMs - row.checked_at.getTime() > WORKER_CHECK_STALE_MS;
    result[name] = {
      ...base,
      state: stale ? 'unknown' : row.ok ? 'ok' : 'error',
      message: stale
        ? `Last report is from ${row.checked_at.toISOString()} (is the worker running?): ${row.message}`
        : row.message,
      checkedAt: row.checked_at.toISOString(),
      details: flatDetails(row.details),
    };
  }
  return result;
}

/** Prometheus readiness, version and scrape targets, over its HTTP API (no credentials). */
export async function checkPrometheus(): Promise<IntegrationCheck> {
  const env = getEnv();
  const base = env.PROMETHEUS_URL.replace(/\/+$/, '');
  const checkedAt = new Date().toISOString();
  const get = async (path: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.PROMETHEUS_TIMEOUT_MS);
    try {
      const res = await fetch(`${base}${path}`, { signal: controller.signal });
      return { ok: res.ok, status: res.status, text: (await res.text()).slice(0, 200_000) };
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const ready = await get('/-/ready');
    if (!ready.ok) {
      return {
        name: 'prometheus',
        label: 'Prometheus',
        state: 'error',
        message: `Prometheus at ${base} is not ready (HTTP ${ready.status})`,
        checkedAt,
        source: 'api',
        details: { url: base },
      };
    }
    const build = JSON.parse((await get('/api/v1/status/buildinfo')).text) as {
      data?: { version?: string };
    };
    const targets = JSON.parse((await get('/api/v1/targets?state=active')).text) as {
      data?: { activeTargets?: { health?: string }[] };
    };
    const active = targets.data?.activeTargets ?? [];
    const up = active.filter((t) => t.health === 'up').length;
    return {
      name: 'prometheus',
      label: 'Prometheus',
      state: 'ok',
      message: `Prometheus ${build.data?.version ?? ''} ready; ${up} of ${active.length} scrape target(s) up`,
      checkedAt,
      source: 'api',
      details: { url: base, version: build.data?.version ?? 'unknown', targets: active.length, up },
    };
  } catch {
    return {
      name: 'prometheus',
      label: 'Prometheus',
      state: 'error',
      message: `Prometheus is unreachable at ${base} (install it with pnpm k8s:monitoring)`,
      checkedAt,
      source: 'api',
      details: { url: base },
    };
  }
}

export function createIntegrationsRouter(options: IntegrationsRouterOptions = {}): Router {
  const router = Router();
  const createClient = options.createClient ?? ((cfg: GitHubConfig) => new RealGitHubClient(cfg));

  async function githubStatus(): Promise<GitHubIntegrationStatus> {
    const now = Date.now();
    if (cachedStatus && cachedStatus.expiresAtMs > now) {
      return cachedStatus.status;
    }

    const cfgResult = getGitHubConfig();
    if (!cfgResult.configured || !cfgResult.config) {
      const status: GitHubIntegrationStatus = {
        configured: false,
        connected: false,
        org: null,
        message: cfgResult.error || 'GitHub App integration is not configured',
      };
      cachedStatus = { status, expiresAtMs: now + CACHE_TTL_MS };
      return status;
    }

    const { config } = cfgResult;
    try {
      const client = createClient(config);
      const info = await client.getInstallationInfo();
      const orgMatches = info.accountLogin.toLowerCase() === config.org.toLowerCase();

      const status: GitHubIntegrationStatus = orgMatches
        ? {
            configured: true,
            connected: true,
            org: config.org,
            message: `Connected to GitHub organization '${config.org}'`,
          }
        : {
            configured: true,
            connected: false,
            org: config.org,
            message: `Installation account '${info.accountLogin}' does not match GITHUB_ORG '${config.org}'`,
          };

      cachedStatus = { status, expiresAtMs: now + CACHE_TTL_MS };
      return status;
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const status: GitHubIntegrationStatus = {
        configured: true,
        connected: false,
        org: config.org,
        message: redactSecrets(rawMsg),
      };
      cachedStatus = { status, expiresAtMs: now + CACHE_TTL_MS };
      return status;
    }
  }

  router.get('/github', async (_req: Request, res: Response<GitHubIntegrationStatus>) => {
    res.json(await githubStatus());
  });

  // GET /api/integrations/status: GitHub and Prometheus checked here; Argo CD and GHCR as
  // last reported by the worker (the only process holding those credentials).
  router.get('/status', async (_req: Request, res: Response<IntegrationsStatusResponse>, next) => {
    try {
      const [gh, prom, workerChecks] = await Promise.all([
        githubStatus(),
        (options.checkPrometheus ?? checkPrometheus)(),
        readWorkerChecks(),
      ]);
      const github: IntegrationCheck = {
        name: 'github',
        label: 'GitHub App',
        state: !gh.configured ? 'not_configured' : gh.connected ? 'ok' : 'error',
        message: gh.message,
        checkedAt: new Date().toISOString(),
        source: 'api',
        details: gh.org ? { org: gh.org } : {},
      };
      res.json({ checks: [github, workerChecks.ghcr, workerChecks.argocd, prom] });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export const integrationsRouter = createIntegrationsRouter();
