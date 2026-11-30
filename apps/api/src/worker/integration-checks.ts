import { desc, isNotNull } from 'drizzle-orm';
import { db } from '../db/client.js';
import { environments, systemChecks } from '../db/schema.js';
import type { K8sRunner } from '../k8s/exec.js';
import { applicationSetExists, checkArgoPodsReady, listApplications } from '../gitops/argo.js';
import { DEFAULT_APPLICATIONSET_NAME, DEFAULT_ARGOCD_NAMESPACE } from '../gitops/paths.js';
import { redactSecrets } from '../utils/redact.js';

/**
 * Integration checks that need credentials only the worker holds (the restricted cluster
 * kubeconfig and the GHCR pull token). Results go to system_checks; the API only reads
 * them. Messages never contain secret values.
 */

export interface CheckResult {
  ok: boolean;
  message: string;
  details?: Record<string, unknown>;
}

export async function recordSystemCheck(name: 'argocd' | 'ghcr', result: CheckResult) {
  const values = {
    name,
    ok: result.ok,
    message: redactSecrets(result.message).slice(0, 500),
    details: result.details ?? {},
    checked_at: new Date(),
  };
  await db
    .insert(systemChecks)
    .values(values)
    .onConflictDoUpdate({ target: systemChecks.name, set: values });
}

export async function checkArgoCd(
  getRunner: (namespace: string) => K8sRunner | null,
  argoNamespace = DEFAULT_ARGOCD_NAMESPACE,
  applicationSet = DEFAULT_APPLICATIONSET_NAME
): Promise<CheckResult> {
  const runner = getRunner(argoNamespace);
  if (!runner) return { ok: false, message: 'Worker kubeconfig is not configured' };
  try {
    const problems = await checkArgoPodsReady(runner);
    if (problems.length > 0) {
      return { ok: false, message: `Argo CD is not ready: ${problems.join(', ')}` };
    }
    if (!(await applicationSetExists(runner, applicationSet))) {
      return {
        ok: false,
        message: `ApplicationSet '${applicationSet}' not found (run pnpm gitops:apply)`,
      };
    }
    const apps = await listApplications(runner);
    const synced = apps.filter((a) => a.syncStatus === 'Synced').length;
    const healthy = apps.filter((a) => a.healthStatus === 'Healthy').length;
    return {
      ok: true,
      message: `Argo CD ready; ${apps.length} Application(s): ${synced} Synced, ${healthy} Healthy`,
      details: { applications: apps.length, synced, healthy, applicationSet },
    };
  } catch (err) {
    return {
      ok: false,
      message: `Argo CD check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Verifies the GHCR pull credentials by asking GHCR for a pull token scoped to the image
 * of the most recently deployed environment (GHCR answers 200 for valid credentials, 403
 * for a bad token). The token is sent only to ghcr.io.
 */
export async function checkGhcr(
  credentials: { username: string; token: string } | null,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000
): Promise<CheckResult> {
  if (!credentials || !credentials.username || !credentials.token) {
    return {
      ok: false,
      message: 'GHCR_PULL_USERNAME and GHCR_PULL_TOKEN are not set (see docs/ghcr-setup.md)',
    };
  }
  const [latest] = await db
    .select({ image: environments.deployed_image })
    .from(environments)
    .where(isNotNull(environments.deployed_image))
    .orderBy(desc(environments.last_observed_at))
    .limit(1);
  const repo = /^ghcr\.io\/([a-z0-9._-]+\/[a-z0-9._-]+):/.exec(latest?.image ?? '')?.[1];
  if (!repo) {
    return {
      ok: true,
      message: 'Credentials are set; not verified yet (no deployed image to check against)',
      details: { verified: false },
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const basic = Buffer.from(`${credentials.username}:${credentials.token}`).toString('base64');
    const res = await fetchImpl(
      `https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull`,
      { headers: { Authorization: `Basic ${basic}` }, signal: controller.signal }
    );
    await res.arrayBuffer();
    if (res.ok) {
      return {
        ok: true,
        message: `Pull credentials accepted by GHCR for ${repo}`,
        details: { verified: true, repository: repo },
      };
    }
    return {
      ok: false,
      message:
        res.status === 401 || res.status === 403
          ? `GHCR rejected the pull credentials for ${repo} (HTTP ${res.status}); the token may be expired or lack read:packages`
          : `GHCR answered HTTP ${res.status} for ${repo}`,
      details: { verified: false, repository: repo, status: res.status },
    };
  } catch (err) {
    const aborted = (err as { name?: string })?.name === 'AbortError';
    return {
      ok: false,
      message: aborted ? `GHCR did not answer within ${timeoutMs}ms` : 'GHCR is unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}
