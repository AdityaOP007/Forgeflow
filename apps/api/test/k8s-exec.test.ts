import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  ALLOWED_HELM_SUBCOMMANDS,
  K8sArgValidationError,
  K8sCommandError,
  RealK8sRunner,
  validateHelmArgs,
  validateKubectlArgs,
} from '../src/k8s/exec.js';
import { FakeK8sRunner } from './fakes/fake-k8s-runner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_SRC = path.resolve(__dirname, '../src');

describe('K8sRunner argument validation & privilege boundary — Checkpoint 3A', () => {
  it('allows valid kubectl verbs and apply -f -', () => {
    expect(() => validateKubectlArgs(['get', 'pods'])).not.toThrow();
    expect(() => validateKubectlArgs(['apply', '-f', '-'])).not.toThrow();
    expect(() => validateKubectlArgs(['delete', 'pvc', '-l', 'app=test'])).not.toThrow();
    expect(() => validateKubectlArgs(['rollout', 'status', 'deployment/app'])).not.toThrow();
    expect(() => validateKubectlArgs(['auth', 'can-i', 'get', 'pods'])).not.toThrow();
    expect(() => validateKubectlArgs(['version', '--client'])).not.toThrow();
  });

  it('helm allowlist is render-only: template, lint and version (4C)', () => {
    expect([...ALLOWED_HELM_SUBCOMMANDS].sort()).toEqual(['lint', 'template', 'version']);
    for (const sub of ['template', 'lint', 'version']) {
      expect(() => validateHelmArgs([sub, 'my-release'])).not.toThrow();
    }
    for (const sub of [
      'upgrade',
      'install',
      'uninstall',
      'status',
      'history',
      'get',
      'list',
      'rollback',
    ]) {
      expect(() => validateHelmArgs([sub, 'my-release']), sub).toThrow(K8sArgValidationError);
    }
  });

  it('kubectl patch only targets Argo CD Applications with a merge patch of operation or the refresh annotation', () => {
    const ok = (body: unknown) => [
      'patch',
      'applications.argoproj.io',
      'orders-api-development',
      '--type',
      'merge',
      '-p',
      JSON.stringify(body),
    ];
    expect(() =>
      validateKubectlArgs(
        ok({ operation: { initiatedBy: { username: 'forgeflow-worker' }, sync: {} } })
      )
    ).not.toThrow();
    expect(() =>
      validateKubectlArgs(
        ok({ metadata: { annotations: { 'argocd.argoproj.io/refresh': 'normal' } } })
      )
    ).not.toThrow();

    const rejected: string[][] = [
      ['patch', 'deployment', 'orders-api', '--type', 'merge', '-p', '{"spec":{"replicas":0}}'],
      [
        'patch',
        'applicationsets.argoproj.io',
        'forgeflow-services',
        '--type',
        'merge',
        '-p',
        '{"operation":{}}',
      ],
      ['patch', 'applications.argoproj.io', 'x', '--type', 'json', '-p', '[]'],
      [
        'patch',
        'applications.argoproj.io',
        'Bad_Name',
        '--type',
        'merge',
        '-p',
        '{"operation":{}}',
      ],
      ['patch', 'applications.argoproj.io', 'x', '--type', 'merge', '-p', 'not-json'],
      ['patch', 'applications.argoproj.io', 'x', '--type', 'merge', '-p', '[1]'],
      ['patch', 'applications.argoproj.io', 'x', '--type', 'merge', '-p', '{}'],
      ok({ spec: { project: 'default' } }),
      ok({ operation: {}, spec: { destination: { namespace: 'kube-system' } } }),
      ok({ metadata: { labels: { a: 'b' } } }),
      ok({ metadata: { annotations: { 'argocd.argoproj.io/refresh': 'hard', other: 'x' } } }),
      ok({ metadata: { annotations: { 'argocd.argoproj.io/refresh': 'normal' }, finalizers: [] } }),
      [
        'patch',
        'applications.argoproj.io',
        'x',
        '--type',
        'merge',
        '-p',
        '{"operation":{}}',
        '--dry-run=client',
      ],
    ];
    for (const args of rejected) {
      expect(() => validateKubectlArgs(args), args.join(' ')).toThrow(K8sArgValidationError);
    }
  });

  it('rejects disallowed kubectl verbs and helm subcommands', () => {
    expect(() => validateKubectlArgs(['exec', 'pod/foo', '--', 'sh'])).toThrow(
      K8sArgValidationError
    );
    expect(() => validateKubectlArgs(['port-forward', 'pod/foo', '8080:80'])).toThrow(
      K8sArgValidationError
    );
    expect(() => validateKubectlArgs(['create', 'namespace', 'evil'])).toThrow(
      K8sArgValidationError
    );
    expect(() => validateHelmArgs(['repo', 'add', 'evil', 'https://example.com'])).toThrow(
      K8sArgValidationError
    );
    expect(() => validateHelmArgs(['plugin', 'install', 'foo'])).toThrow(K8sArgValidationError);
  });

  it('rejects kubectl apply without -f -', () => {
    expect(() => validateKubectlArgs(['apply', '-f', '/tmp/secret.yaml'])).toThrow(
      "kubectl apply must use '-f -'"
    );
    expect(() => validateKubectlArgs(['apply'])).toThrow("kubectl apply must use '-f -'");
  });

  it('rejects forbidden flags (--kubeconfig, --context, --namespace, -n, --all-namespaces, -A, --token, --server)', () => {
    const forbidden = [
      ['get', 'pods', '--kubeconfig', '/etc/passwd'],
      ['get', 'pods', '--kubeconfig=/etc/passwd'],
      ['get', 'pods', '--context', 'admin'],
      ['get', 'pods', '--namespace', 'kube-system'],
      ['get', 'pods', '-n', 'kube-system'],
      ['get', 'pods', '-n=default'],
      ['get', 'pods', '--all-namespaces'],
      ['get', 'pods', '-A'],
      ['get', 'pods', '--token', 'secret-token'],
      ['get', 'pods', '--server', 'https://evil:6443'],
    ];

    for (const args of forbidden) {
      expect(() => validateKubectlArgs(args)).toThrow(K8sArgValidationError);
      expect(() => validateHelmArgs(['template', 'rel', ...args.slice(2)])).toThrow(
        K8sArgValidationError
      );
    }
  });

  it('rejects arguments containing newline, CR, or NUL bytes', () => {
    expect(() => validateKubectlArgs(['get', 'pods\n--all-namespaces'])).toThrow(
      K8sArgValidationError
    );
    expect(() => validateKubectlArgs(['get', 'pods\rfoo'])).toThrow(K8sArgValidationError);
    expect(() => validateHelmArgs(['template', 'rel\0evil'])).toThrow(K8sArgValidationError);
  });

  it('redacts secrets in K8sCommandError', () => {
    const err = new K8sCommandError(
      'Failed with token: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def and ghp_0123456789abcdefghijklmnopqrstuvwxyz0123',
      1,
      'certificate-authority-data: LS0tLS1CRUdJTi...',
      'password=supersecret'
    );
    expect(err.message).not.toContain('eyJhbGci');
    expect(err.message).not.toContain('ghp_0123456789');
    expect(err.stdout).not.toContain('LS0tLS1CRUdJTi');
    expect(err.stderr).not.toContain('supersecret');
  });

  it('FakeK8sRunner records allowlisted calls and rejects invalid calls', async () => {
    const fake = new FakeK8sRunner();
    fake.onKubectl(() => ({ stdout: '{"items":[]}', stderr: '' }));
    const res = await fake.kubectl(['get', 'pods']);
    expect(res.stdout).toBe('{"items":[]}');
    expect(fake.calls).toHaveLength(1);
    await expect(fake.kubectl(['exec', 'pod/a'])).rejects.toThrow(K8sArgValidationError);
  });

  it('treats deprecation warnings on stderr with exit code 0 as success', async () => {
    const runner = new RealK8sRunner({
      kubectlBin: process.execPath,
      helmBin: process.execPath,
    });
    // Note: RealK8sRunner prepends '--namespace', '<ns>', so pass node script via stdin or check via node -e?
    // RealK8sRunner allowlists the first arg as verb; use Fake/Real or test with 'version' / node?
    // Since node treats '--namespace' as unknown flag unless avoided, we verify with a tiny temp wrapper or shell-less node shim:
    const tmpDir = fs.mkdtempSync(path.join('/tmp', 'forgeflow-helm-warn-'));
    const shim = path.join(tmpDir, 'helm-shim');
    fs.writeFileSync(
      shim,
      `#!${process.execPath}\nprocess.stderr.write('WARNING: deprecated flag\\n');\nprocess.stdout.write('v4.0.0\\n');\nprocess.exit(0);\n`,
      { mode: 0o755 }
    );
    try {
      const shimRunner = new RealK8sRunner({ helmBin: shim });
      const res = await shimRunner.helm(['version', '--short']);
      expect(res.stdout).toContain('v4.0.0');
      expect(res.stderr).toContain('WARNING: deprecated flag');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(runner).toBeDefined();
  });

  it('enforces privilege boundary: API routes/modules never import k8s/exec or read worker-kubeconfig', () => {
    const apiDirs = ['modules', 'routes', 'middleware'];
    for (const dir of apiDirs) {
      const fullDir = path.join(API_SRC, dir);
      if (!fs.existsSync(fullDir)) continue;
      for (const entry of fs.readdirSync(fullDir, { recursive: true }) as string[]) {
        if (!entry.endsWith('.ts')) continue;
        const content = fs.readFileSync(path.join(fullDir, entry), 'utf8');
        expect(content).not.toContain('k8s/exec');
        expect(content).not.toContain('worker-kubeconfig');
        expect(content).not.toContain('KUBECONFIG_WORKER_PATH');
      }
    }
  });
});
