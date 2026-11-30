import { K8sCommandError, type K8sExecOptions, type K8sExecResult } from '../../src/k8s/exec.js';
import type { FakeGitHubClient } from './fake-github-client.js';
import type { FakeK8sRunner } from './fake-k8s-runner.js';

/**
 * Behaviour of a simulated Argo CD Application when it syncs a revision:
 *  healthy   - sync Succeeded, Synced + Healthy (default)
 *  fail      - sync Failed (e.g. a kind the AppProject rejects)
 *  retrying  - like real Argo CD 3.x automated sync: phase stays Running, retryCount grows
 *  degraded  - sync Succeeded but health Degraded
 *  stuck     - the ApplicationSet never creates the Application
 *  imagePull - sync Succeeded, pods in ImagePullBackOff, health Degraded
 *  crashLoop - sync Succeeded, new pods in CrashLoopBackOff, health stays Progressing (as in
 *              real Argo CD until the Deployment's progress deadline)
 */
export type FakeAppBehavior =
  'healthy' | 'fail' | 'retrying' | 'degraded' | 'stuck' | 'imagePull' | 'crashLoop';

interface FakeDeployment {
  name: string;
  image: string;
  replicas: number;
  ready: number;
  podFailure?: string;
  restarts: number;
}

interface FakeApp {
  name: string;
  slug: string;
  env: string;
  namespace: string;
  syncStatus: string;
  healthStatus: string;
  revision: string | null;
  operation: unknown;
  opState: {
    phase: string;
    message: string;
    startedAt: string;
    syncResult: { revision: string };
    initiatedBy: { username?: string; automated?: boolean };
    retryCount?: number;
  } | null;
  /** Manifests of the last applied revision. */
  applied: string | null;
  /** Live state was changed outside Git. */
  drift: boolean;
}

export interface FakeArgoClusterOptions {
  gh: FakeGitHubClient;
  gitopsRepo?: string;
  now?: () => number;
}

const ENV_FROM_DIR = /^services\/([a-z0-9-]+)\/(development|staging|production)\/config\.json$/;

function notFound(what: string): never {
  throw new K8sCommandError('NotFound', 1, '', `Error from server (NotFound): ${what} not found`);
}

function json(obj: unknown): K8sExecResult {
  return { stdout: JSON.stringify(obj), stderr: '' };
}

/** Very small renderer mirroring the chart's relevant output (Deployment + Services). */
export function fakeHelmTemplate(valuesJson: string): string {
  const v = JSON.parse(valuesJson) as {
    name: string;
    environment: string;
    image: { repository: string; tag: string };
    replicas: number;
    nodePort: number;
    commitSha: string;
    imagePullSecretName: string;
    database: { existingSecret: string };
  };
  const labels = `    app.kubernetes.io/name: ${v.name}\n    app.kubernetes.io/instance: ${v.name}\n    app.kubernetes.io/managed-by: forgeflow\n    forgeflow.io/environment: ${v.environment}`;
  return [
    '---',
    '# Source: service-chart/templates/service.yaml',
    'apiVersion: v1',
    'kind: Service',
    'metadata:',
    `  name: ${v.name}`,
    '  labels:',
    labels,
    'spec:',
    '  type: NodePort',
    '  ports:',
    `    - nodePort: ${v.nodePort}`,
    '---',
    '# Source: service-chart/templates/deployment.yaml',
    'apiVersion: apps/v1',
    'kind: Deployment',
    'metadata:',
    `  name: ${v.name}`,
    '  labels:',
    labels,
    '  annotations:',
    `    forgeflow.io/commit-sha: "${v.commitSha}"`,
    'spec:',
    `  replicas: ${v.replicas}`,
    '  template:',
    '    spec:',
    '      imagePullSecrets:',
    `        - name: ${v.imagePullSecretName}`,
    '      containers:',
    '        - name: app',
    `          image: "${v.image.repository}:${v.image.tag}"`,
    '          env:',
    '            - name: DATABASE_URL',
    '              valueFrom:',
    '                secretKeyRef:',
    `                  name: ${v.database.existingSecret}`,
    '                  key: DATABASE_URL',
    '',
  ].join('\n');
}

function parseManifest(manifests: string): { image: string; replicas: number } | null {
  const image = manifests.match(/^\s+image: "([^"]+)"$/m)?.[1];
  const replicas = Number(manifests.match(/^ {2}replicas: (\d+)$/m)?.[1] ?? '1');
  if (!image) return null;
  return { image, replicas };
}

/**
 * Simulated cluster: environment namespaces + Argo CD core reading the gitops repo from a
 * FakeGitHubClient. Plug it into a FakeK8sRunner with `attach(runner)`.
 */
export class FakeArgoCluster {
  readonly gh: FakeGitHubClient;
  readonly gitopsRepo: string;
  readonly secrets = new Map<string, Map<string, Record<string, unknown>>>();
  readonly deployments = new Map<string, Map<string, FakeDeployment>>();
  readonly pvcs = new Map<string, Set<string>>();
  readonly apps = new Map<string, FakeApp>();
  readonly behavior = new Map<string, FakeAppBehavior>();
  readonly warningEvents = new Map<string, Array<Record<string, unknown>>>();
  argoPodsReady = true;
  applicationSetPresent = true;
  clusterReachable = true;
  private readonly nowFn: () => number;

  constructor(opts: FakeArgoClusterOptions) {
    this.gh = opts.gh;
    this.gitopsRepo = opts.gitopsRepo ?? 'forgeflow-gitops';
    this.nowFn = opts.now ?? (() => Date.now());
    if (!this.gh.repos.has(this.gitopsRepo)) {
      void this.gh.createRepository({
        name: this.gitopsRepo,
        description: 'ForgeFlow GitOps [forgeflow:gitops]',
      });
    }
  }

  attach(runner: FakeK8sRunner): this {
    runner.setDefaultKubectl((args, opts, ns) => this.kubectl(args, opts, ns ?? 'forgeflow-dev'));
    runner.setDefaultHelm((args, opts) => this.helm(args, opts));
    return this;
  }

  setBehavior(appName: string, behavior: FakeAppBehavior): void {
    this.behavior.set(appName, behavior);
  }

  /** Admin-context change of a live Deployment (drift). */
  scaleLive(namespace: string, name: string, replicas: number): void {
    const d = this.deployments.get(namespace)?.get(name);
    if (!d) throw new Error(`no deployment ${namespace}/${name}`);
    d.replicas = replicas;
    d.ready = replicas;
    const app = [...this.apps.values()].find((a) => a.namespace === namespace && a.slug === name);
    if (app) {
      app.syncStatus = 'OutOfSync';
      app.drift = true;
    }
  }

  secretNames(namespace: string): string[] {
    return [...(this.secrets.get(namespace)?.keys() ?? [])].sort();
  }

  deployment(namespace: string, name: string): FakeDeployment | undefined {
    return this.deployments.get(namespace)?.get(name);
  }

  private nsMap<T>(m: Map<string, Map<string, T>>, ns: string): Map<string, T> {
    if (!m.has(ns)) m.set(ns, new Map());
    return m.get(ns)!;
  }

  private iso(): string {
    return new Date(this.nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  /** Simulates the ApplicationSet controller + automated sync against the repo HEAD. */
  private reconcileFromGit(): void {
    const head = this.gh.branchCommits(this.gitopsRepo).at(-1)!;
    const desired = new Map<string, { slug: string; env: string; namespace: string }>();
    for (const [p, content] of head.files) {
      const m = p.match(ENV_FROM_DIR);
      if (!m) continue;
      const cfg = JSON.parse(content) as { namespace: string };
      desired.set(`${m[1]}-${m[2]}`, { slug: m[1], env: m[2], namespace: cfg.namespace });
    }
    // Deletions (finalizer prunes resources).
    for (const [name, app] of this.apps) {
      if (!desired.has(name)) {
        this.deployments.get(app.namespace)?.delete(app.slug);
        this.apps.delete(name);
      }
    }
    for (const [name, d] of desired) {
      const behavior = this.behavior.get(name) ?? 'healthy';
      if (behavior === 'stuck') continue;
      let app = this.apps.get(name);
      if (!app) {
        app = {
          name,
          slug: d.slug,
          env: d.env,
          namespace: d.namespace,
          syncStatus: 'OutOfSync',
          healthStatus: 'Missing',
          revision: null,
          operation: undefined,
          opState: null,
          applied: null,
          drift: false,
        };
        this.apps.set(name, app);
      }
      if (app.revision === head.sha) continue;
      const manifests = head.files.get(`services/${d.slug}/${d.env}/manifests.yaml`) ?? '';
      app.revision = head.sha;
      if (app.applied === manifests) {
        // Live already matches Git: Argo reports Synced (unless drifted) and runs no sync.
        if (!app.drift) app.syncStatus = 'Synced';
        continue;
      }
      this.applyRevision(app, manifests, behavior, head.sha, { automated: true });
    }
  }

  private applyRevision(
    app: FakeApp,
    manifests: string,
    behavior: FakeAppBehavior,
    revision: string,
    initiatedBy: { username?: string; automated?: boolean }
  ): void {
    const base = { startedAt: this.iso(), syncResult: { revision }, initiatedBy };
    if (behavior === 'retrying') {
      app.syncStatus = 'OutOfSync';
      app.opState = {
        ...base,
        phase: 'Running',
        retryCount: 0,
        message:
          'one or more synchronization tasks are not valid: resource rbac.authorization.k8s.io:Role is not permitted in project forgeflow. Retrying attempt #1',
      };
      return;
    }
    if (behavior === 'fail') {
      app.syncStatus = 'OutOfSync';
      app.opState = {
        ...base,
        phase: 'Failed',
        message:
          'one or more objects failed to apply: resource :Secret is not permitted in project forgeflow',
      };
      app.healthStatus = app.applied ? app.healthStatus : 'Missing';
      return;
    }
    const parsed = parseManifest(manifests);
    if (parsed) {
      const deps = this.nsMap(this.deployments, app.namespace);
      const prev = deps.get(app.slug);
      deps.set(app.slug, {
        name: app.slug,
        image: parsed.image,
        replicas: parsed.replicas,
        ready: behavior === 'imagePull' || behavior === 'crashLoop' ? 0 : parsed.replicas,
        podFailure:
          behavior === 'imagePull'
            ? 'ImagePullBackOff'
            : behavior === 'crashLoop'
              ? 'CrashLoopBackOff'
              : undefined,
        restarts: prev?.restarts ?? 0,
      });
      if (!this.pvcs.has(app.namespace)) this.pvcs.set(app.namespace, new Set());
      this.pvcs.get(app.namespace)!.add(`data-${app.slug}-postgres-0`);
    }
    app.applied = manifests;
    app.drift = false;
    app.syncStatus = 'Synced';
    app.healthStatus =
      behavior === 'healthy' ? 'Healthy' : behavior === 'crashLoop' ? 'Progressing' : 'Degraded';
    app.opState = { ...base, phase: 'Succeeded', message: 'successfully synced (all tasks run)' };
  }

  private appJson(app: FakeApp): Record<string, unknown> {
    if (app.opState?.phase === 'Running' && app.opState.retryCount !== undefined) {
      app.opState.retryCount++; // each observation, Argo has retried once more
    }
    return {
      metadata: { name: app.name, namespace: 'argocd' },
      ...(app.operation !== undefined ? { operation: app.operation } : {}),
      status: {
        sync: { status: app.syncStatus, revision: app.revision ?? undefined },
        health: { status: app.healthStatus },
        ...(app.opState
          ? {
              operationState: {
                phase: app.opState.phase,
                message: app.opState.message,
                startedAt: app.opState.startedAt,
                ...(app.opState.retryCount !== undefined
                  ? { retryCount: app.opState.retryCount }
                  : {}),
                operation: { initiatedBy: app.opState.initiatedBy },
                syncResult: app.opState.syncResult,
              },
            }
          : {}),
      },
    };
  }

  private podItems(ns: string): Array<Record<string, unknown>> {
    if (ns === 'argocd') {
      return [
        'argocd-application-controller-0',
        'argocd-applicationset-controller-56846db5fb-abcde',
        'argocd-repo-server-749c7ff46b-abcde',
        'argocd-redis-86d4d669f7-abcde',
      ].map((name) => ({
        metadata: { name },
        status: {
          phase: 'Running',
          conditions: [{ type: 'Ready', status: this.argoPodsReady ? 'True' : 'False' }],
        },
      }));
    }
    return [...(this.deployments.get(ns)?.values() ?? [])].map((d) => ({
      metadata: {
        name: `${d.name}-5d9c7b6f4-x1y2z`,
        labels: { 'app.kubernetes.io/name': d.name, 'app.kubernetes.io/instance': d.name },
      },
      spec: { containers: [{ image: d.image }] },
      status: {
        containerStatuses: [
          {
            restartCount: d.restarts,
            state: d.podFailure
              ? {
                  waiting: {
                    reason: d.podFailure,
                    message:
                      d.podFailure === 'CrashLoopBackOff'
                        ? 'back-off 40s restarting failed container'
                        : 'Back-off pulling image',
                  },
                }
              : { running: {} },
          },
        ],
      },
    }));
  }

  private deploymentJson(d: FakeDeployment): Record<string, unknown> {
    return {
      metadata: { name: d.name, labels: { 'app.kubernetes.io/name': d.name } },
      spec: { replicas: d.replicas, template: { spec: { containers: [{ image: d.image }] } } },
      status: { replicas: d.replicas, readyReplicas: d.ready },
    };
  }

  kubectl(args: string[], opts: K8sExecOptions | undefined, ns: string): K8sExecResult {
    if (!this.clusterReachable) {
      throw new K8sCommandError('Connection refused', 1, '', 'dial tcp 127.0.0.1:6443: refused');
    }
    const [verb, kind, name] = args;
    if (verb === 'version') return json({ clientVersion: {}, serverVersion: {} });

    if (ns === 'argocd' && kind === 'applications.argoproj.io') {
      this.reconcileFromGit();
      if (verb === 'get') {
        if (name && name !== '-o') {
          const app = this.apps.get(name);
          if (!app) notFound(`applications.argoproj.io "${name}"`);
          return json(this.appJson(app));
        }
        return json({ items: [...this.apps.values()].map((a) => this.appJson(a)) });
      }
      if (verb === 'patch') {
        const app = this.apps.get(name);
        if (!app) notFound(`applications.argoproj.io "${name}"`);
        const body = JSON.parse(args[6]) as { operation?: { initiatedBy?: { username?: string } } };
        if (body.operation) {
          const head = this.gh.branchCommits(this.gitopsRepo).at(-1)!;
          const manifests = head.files.get(`services/${app.slug}/${app.env}/manifests.yaml`) ?? '';
          this.applyRevision(app, manifests, this.behavior.get(name) ?? 'healthy', head.sha, {
            username: body.operation.initiatedBy?.username,
          });
        }
        return { stdout: `application.argoproj.io/${name} patched`, stderr: '' };
      }
    }
    if (ns === 'argocd' && kind === 'applicationsets.argoproj.io') {
      if (!this.applicationSetPresent) notFound(`applicationsets.argoproj.io "${name}"`);
      return { stdout: `applicationset.argoproj.io/${name}`, stderr: '' };
    }
    if (verb === 'get' && kind === 'pods') return json({ items: this.podItems(ns) });
    if (verb === 'get' && kind === 'events') {
      return json({ items: this.warningEvents.get(ns) ?? [] });
    }
    if (verb === 'get' && kind === 'deployments') {
      return json({
        items: [...(this.deployments.get(ns)?.values() ?? [])].map((d) => this.deploymentJson(d)),
      });
    }
    if (verb === 'get' && kind === 'deployment') {
      const d = this.deployments.get(ns)?.get(name);
      if (!d) notFound(`deployments.apps "${name}"`);
      return json(this.deploymentJson(d));
    }
    if (verb === 'get' && kind === 'secret') {
      if (!this.secrets.get(ns)?.has(name)) notFound(`secrets "${name}"`);
      return { stdout: `secret/${name}`, stderr: '' };
    }
    if (verb === 'apply' && opts?.stdin) {
      const manifest = JSON.parse(opts.stdin) as { kind?: string; metadata?: { name?: string } };
      if (manifest.kind === 'Secret' && manifest.metadata?.name) {
        this.nsMap(this.secrets, ns).set(
          manifest.metadata.name,
          manifest as unknown as Record<string, unknown>
        );
      }
      return { stdout: `secret/${manifest.metadata?.name} configured`, stderr: '' };
    }
    if (verb === 'delete' && kind === 'pvc') {
      this.pvcs.get(ns)?.clear();
      return { stdout: '', stderr: '' };
    }
    if (verb === 'delete' && kind === 'secret') {
      const secrets = this.secrets.get(ns);
      if (args[2] === '-l') {
        const selector = args[3];
        for (const [n, s] of [...(secrets?.entries() ?? [])]) {
          const labels = ((s.metadata as { labels?: Record<string, string> })?.labels ??
            {}) as Record<string, string>;
          const ok = selector.split(',').every((kv) => {
            const [k, v] = kv.split('=');
            return labels[k] === v;
          });
          if (ok) secrets?.delete(n);
        }
      } else {
        for (const n of args.slice(2).filter((a) => !a.startsWith('--'))) secrets?.delete(n);
      }
      return { stdout: '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  }

  helm(args: string[], opts: K8sExecOptions | undefined): K8sExecResult {
    if (args[0] === 'version') return { stdout: 'v4.2.2+gb05881c\n', stderr: '' };
    if (args[0] === 'template')
      return { stdout: fakeHelmTemplate(opts?.stdin ?? '{}'), stderr: '' };
    return { stdout: '', stderr: '' };
  }
}
