import { describe, it } from 'vitest';
import { execFileSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { expect } from 'vitest';
import { RealK8sRunner } from '../src/k8s/exec.js';
import { renderServiceManifests } from '../src/k8s/helm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHART_PATH = path.resolve(__dirname, '../../../infrastructure/helm/service-chart');

function isHelmInstalled(): boolean {
  try {
    execFileSync('helm', ['version', '--short'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const hasHelm = isHelmInstalled();
const describeHelm = hasHelm ? describe : describe.skip;

if (!hasHelm) {
  console.warn('[helm-chart.test.ts] Skipping Helm chart tests: helm binary is not installed.');
}

describeHelm('Helm service-chart — Checkpoint 3A', () => {
  const validSetArgs = [
    '--set',
    'image.repository=ghcr.io/forgeflow-aditya/demo-service',
    '--set',
    'image.tag=0123456789abcdef0123456789abcdef01234567',
    '--set',
    'nodePort=30080',
    '--set',
    'database.existingSecret=demo-service-db',
  ];

  it('helm lint passes with valid required values', () => {
    const out = execFileSync('helm', ['lint', CHART_PATH, ...validSetArgs], {
      encoding: 'utf8',
    });
    expect(out).toContain('0 chart(s) failed');
  });

  it('helm template renders Deployment, NodePort Service, StatefulSet, headless Service, probes, securityContext, and labels without Secret objects', () => {
    const rendered = execFileSync(
      'helm',
      ['template', 'demo-service', CHART_PATH, ...validSetArgs],
      { encoding: 'utf8' }
    );

    expect(rendered).toContain('kind: Deployment');
    expect(rendered).toContain('kind: Service');
    expect(rendered).toContain('type: NodePort');
    expect(rendered).toContain('nodePort: 30080');
    expect(rendered).toContain('kind: StatefulSet');
    expect(rendered).toContain('clusterIP: None');
    expect(rendered).toContain('name: wait-for-db');
    expect(rendered).toContain('path: /health/ready');
    expect(rendered).toContain('path: /health');
    expect(rendered).toContain('runAsNonRoot: true');
    expect(rendered).toContain('runAsUser: 10001');
    expect(rendered).toContain('allowPrivilegeEscalation: false');
    expect(rendered).toContain('app.kubernetes.io/managed-by: forgeflow');
    expect(rendered).toContain('forgeflow.io/environment: development');
    expect(rendered).toContain('forgeflow.io/commit-sha:');
    expect(rendered).not.toContain('kind: Secret');
  });

  it('renderServiceManifests (real helm template via the wrapper) is GitOps-safe and labels the environment (4C)', async () => {
    const runner = new RealK8sRunner({
      kubeconfigPath: '/nonexistent/kubeconfig',
      namespace: 'forgeflow-staging',
    });
    const manifests = await renderServiceManifests(runner, {
      releaseName: 'demo-service',
      serviceSlug: 'demo-service',
      environment: 'staging',
      imageRepository: 'ghcr.io/forgeflow-aditya/demo-service',
      imageTag: '0123456789abcdef0123456789abcdef01234567',
      imagePullSecretName: 'demo-service-ghcr-pull',
      dbSecretName: 'demo-service-db-secret',
      nodePort: 30085,
      commitSha: '0123456789abcdef0123456789abcdef01234567',
      chartPath: CHART_PATH,
    });
    expect(manifests).toMatch(/^kind: Deployment$/m);
    expect(manifests).toMatch(/^kind: StatefulSet$/m);
    expect(manifests).not.toMatch(/^kind:\s*Secret/m);
    expect(manifests).toContain('forgeflow.io/environment: staging');
    expect(manifests).not.toContain('forgeflow.io/environment: development');
    expect(manifests).toContain('nodePort: 30085');
    expect(manifests).toContain(
      'image: "ghcr.io/forgeflow-aditya/demo-service:0123456789abcdef0123456789abcdef01234567"'
    );
    expect(manifests).toContain('name: demo-service-db-secret');
    // helm template does not put a namespace on objects; Argo CD sets the destination.
    expect(manifests).not.toMatch(/^\s+namespace:/m);
  });

  it('fails when required values are missing', () => {
    expect(() =>
      execFileSync(
        'helm',
        [
          'template',
          'demo-service',
          CHART_PATH,
          '--set',
          'image.tag=abc',
          '--set',
          'nodePort=30080',
          '--set',
          'database.existingSecret=demo-db',
        ],
        { encoding: 'utf8', stdio: 'pipe' }
      )
    ).toThrow();

    expect(() =>
      execFileSync(
        'helm',
        [
          'template',
          'demo-service',
          CHART_PATH,
          '--set',
          'image.repository=ghcr.io/a/b',
          '--set',
          'nodePort=30080',
          '--set',
          'database.existingSecret=demo-db',
        ],
        { encoding: 'utf8', stdio: 'pipe' }
      )
    ).toThrow();

    expect(() =>
      execFileSync(
        'helm',
        [
          'template',
          'demo-service',
          CHART_PATH,
          '--set',
          'image.repository=ghcr.io/a/b',
          '--set',
          'image.tag=abc',
          '--set',
          'database.existingSecret=demo-db',
        ],
        { encoding: 'utf8', stdio: 'pipe' }
      )
    ).toThrow();

    expect(() =>
      execFileSync(
        'helm',
        [
          'template',
          'demo-service',
          CHART_PATH,
          '--set',
          'image.repository=ghcr.io/a/b',
          '--set',
          'image.tag=abc',
          '--set',
          'nodePort=30080',
        ],
        { encoding: 'utf8', stdio: 'pipe' }
      )
    ).toThrow();
  });

  it('adds prometheus.io scrape annotations to the pod only when metrics.enabled is true (chart 0.3.0)', () => {
    const chart = execFileSync('helm', ['show', 'chart', CHART_PATH], { encoding: 'utf8' });
    expect(chart).toContain('version: 0.3.0');

    const off = execFileSync('helm', ['template', 'demo-service', CHART_PATH, ...validSetArgs], {
      encoding: 'utf8',
    });
    expect(off).not.toContain('prometheus.io/');

    const on = execFileSync(
      'helm',
      ['template', 'demo-service', CHART_PATH, ...validSetArgs, '--set', 'metrics.enabled=true'],
      { encoding: 'utf8' }
    );
    const deployment = on.split(/^---$/m).find((d) => /^kind: Deployment$/m.test(d))!;
    const podTemplate = deployment.slice(deployment.indexOf('  template:'));
    expect(podTemplate).toContain('prometheus.io/scrape: "true"');
    expect(podTemplate).toContain('prometheus.io/port: "8000"');
    expect(podTemplate).toContain('prometheus.io/path: "/metrics"');
    // Only the pod template carries them (Deployment metadata does not).
    expect(deployment.slice(0, deployment.indexOf('  template:'))).not.toContain('prometheus.io/');
  });
});
