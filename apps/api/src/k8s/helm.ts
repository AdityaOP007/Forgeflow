import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { K8sCommandError, type K8sRunner } from './exec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SERVICE_CHART_PATH = path.resolve(
  __dirname,
  '../../../../infrastructure/helm/service-chart'
);

/** Labels put on worker-created Secrets so undeploy can find and delete them by label. */
export function secretLabels(serviceSlug: string): Record<string, string> {
  return {
    'app.kubernetes.io/instance': serviceSlug,
    'app.kubernetes.io/managed-by': 'forgeflow',
    'forgeflow.io/secret': 'true',
  };
}

export function secretLabelSelector(serviceSlug: string): string {
  return `app.kubernetes.io/instance=${serviceSlug},forgeflow.io/secret=true`;
}

export async function ensureGhcrPullSecret(
  runner: K8sRunner,
  secretName: string,
  serviceSlug: string,
  username: string,
  token: string
): Promise<void> {
  const auth = Buffer.from(`${username}:${token}`).toString('base64');
  const dockerconfig = JSON.stringify({
    auths: {
      'ghcr.io': {
        username,
        password: token,
        auth,
      },
    },
  });

  const manifest = JSON.stringify({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: secretName, labels: secretLabels(serviceSlug) },
    type: 'kubernetes.io/dockerconfigjson',
    data: {
      '.dockerconfigjson': Buffer.from(dockerconfig).toString('base64'),
    },
  });

  await runner.kubectl(['apply', '-f', '-'], { stdin: manifest });
}

export async function ensureDbSecret(
  runner: K8sRunner,
  secretName: string,
  serviceSlug: string
): Promise<void> {
  try {
    await runner.kubectl(['get', 'secret', secretName, '-o', 'name']);
    return;
  } catch (err) {
    if (!(err instanceof K8sCommandError) || !/not found/i.test(err.stderr + ' ' + err.message)) {
      throw err;
    }
  }

  const password = crypto.randomBytes(24).toString('hex');
  const dbName = serviceSlug.replace(/-/g, '_');
  const databaseUrl = `postgresql+psycopg://postgres:${password}@${serviceSlug}-postgres:5432/${dbName}`;
  const manifest = JSON.stringify({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: secretName, labels: secretLabels(serviceSlug) },
    type: 'Opaque',
    stringData: {
      POSTGRES_PASSWORD: password,
      DATABASE_URL: databaseUrl,
    },
  });

  await runner.kubectl(['apply', '-f', '-'], { stdin: manifest });
}

export interface RenderParams {
  releaseName: string;
  serviceSlug: string;
  environment: 'development' | 'staging' | 'production';
  imageRepository: string;
  imageTag: string;
  imagePullSecretName: string;
  dbSecretName: string;
  nodePort: number;
  commitSha: string;
  replicas?: number;
  chartPath?: string;
  /** Adds the prometheus.io scrape annotations (services on template 1.2.0+). */
  metricsEnabled?: boolean;
}

export class RenderValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RenderValidationError';
  }
}

/** Builds the Helm values for a service. Contains Secret NAMES only, never secret values. */
export function buildChartValues(params: RenderParams): Record<string, unknown> {
  return {
    name: params.serviceSlug,
    environment: params.environment,
    image: {
      repository: params.imageRepository,
      tag: params.imageTag,
      pullPolicy: 'IfNotPresent',
    },
    imagePullSecretName: params.imagePullSecretName,
    port: 8000,
    nodePort: params.nodePort,
    replicas: params.replicas ?? 1,
    commitSha: params.commitSha,
    metrics: {
      enabled: params.metricsEnabled ?? false,
      path: '/metrics',
    },
    database: {
      enabled: true,
      existingSecret: params.dbSecretName,
      storage: '1Gi',
    },
  };
}

const SECRET_KIND_REGEX = /^kind:\s*["']?Secret["']?\s*$/m;

/**
 * Throws if rendered manifests contain a Secret object or any of the given secret values.
 */
export function assertManifestsSafe(manifests: string, secretValues: string[] = []): void {
  if (SECRET_KIND_REGEX.test(manifests)) {
    throw new RenderValidationError('Rendered manifests must not contain Secret objects');
  }
  for (const v of secretValues) {
    if (v && manifests.includes(v)) {
      throw new RenderValidationError('Rendered manifests contain a secret value');
    }
  }
  if (!/^kind:\s*Deployment\s*$/m.test(manifests)) {
    throw new RenderValidationError('Rendered manifests do not contain a Deployment');
  }
}

/** Renders the service chart with `helm template` (no cluster access). */
export async function renderServiceManifests(
  runner: K8sRunner,
  params: RenderParams,
  secretValues: string[] = []
): Promise<string> {
  const values = JSON.stringify(buildChartValues(params));
  const res = await runner.helm(
    ['template', params.releaseName, params.chartPath ?? SERVICE_CHART_PATH, '-f', '-'],
    { stdin: values, timeoutMs: 60_000 }
  );
  const manifests = res.stdout.endsWith('\n') ? res.stdout : `${res.stdout}\n`;
  assertManifestsSafe(manifests, secretValues);
  return manifests;
}

export interface ClusterDeploymentInfo {
  exists: boolean;
  image: string | null;
  specReplicas: number;
  replicas: number;
  readyReplicas: number;
  commitShaAnnotation: string | null;
}

export async function getClusterDeploymentInfo(
  runner: K8sRunner,
  deploymentName: string
): Promise<ClusterDeploymentInfo> {
  try {
    const res = await runner.kubectl(['get', 'deployment', deploymentName, '-o', 'json']);
    const parsed = JSON.parse(res.stdout) as {
      metadata?: { annotations?: Record<string, string> };
      spec?: {
        replicas?: number;
        template?: { spec?: { containers?: Array<{ image?: string }> } };
      };
      status?: { replicas?: number; readyReplicas?: number };
    };
    return {
      exists: true,
      image: parsed.spec?.template?.spec?.containers?.[0]?.image ?? null,
      specReplicas: parsed.spec?.replicas ?? 1,
      replicas: parsed.status?.replicas ?? 0,
      readyReplicas: parsed.status?.readyReplicas ?? 0,
      commitShaAnnotation: parsed.metadata?.annotations?.['forgeflow.io/commit-sha'] ?? null,
    };
  } catch (err) {
    if (err instanceof K8sCommandError && /not found/i.test(err.stderr + ' ' + err.message)) {
      return {
        exists: false,
        image: null,
        specReplicas: 0,
        replicas: 0,
        readyReplicas: 0,
        commitShaAnnotation: null,
      };
    }
    throw err;
  }
}

export async function checkHttpHealth(
  url: string,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: boolean; error?: string }> {
  const maxAttempts = 5;
  let lastError = 'unknown error';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let allOk = true;
    for (const suffix of ['/health', '/health/ready']) {
      try {
        const res = await fetchFn(`${url}${suffix}`, {
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          allOk = false;
          lastError = `${suffix} returned HTTP ${res.status}`;
          break;
        }
      } catch (err) {
        allOk = false;
        lastError = `${suffix} check failed: ${err instanceof Error ? err.message : String(err)}`;
        break;
      }
    }
    if (allOk) return { ok: true };
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return { ok: false, error: lastError };
}
