import { execFileSync } from 'child_process';

const CONTEXT = 'kind-forgeflow';
const NAMESPACE = 'argocd';
const ARGOCD_VERSION = 'v3.6.3';
const CORE_MANIFEST_URL = `https://raw.githubusercontent.com/argoproj/argo-cd/${ARGOCD_VERSION}/manifests/core-install.yaml`;

function run(bin, args, opts = {}) {
  return execFileSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  }).trim();
}

function runInherit(bin, args) {
  execFileSync(bin, args, { stdio: 'inherit' });
}

async function main() {
  console.log(`Installing Argo CD Core ${ARGOCD_VERSION} into namespace '${NAMESPACE}'...`);
  console.log(`Manifest source: ${CORE_MANIFEST_URL}`);

  // Ensure argocd namespace exists
  const nsJson = JSON.stringify({
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: { name: NAMESPACE, labels: { 'app.kubernetes.io/managed-by': 'forgeflow' } },
  });
  execFileSync('kubectl', ['--context', CONTEXT, 'apply', '-f', '-'], {
    input: nsJson,
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  // Server-Side Apply is required for large Argo CD CRDs
  runInherit('kubectl', [
    '--context',
    CONTEXT,
    '-n',
    NAMESPACE,
    'apply',
    '--server-side',
    '--force-conflicts',
    '-f',
    CORE_MANIFEST_URL,
  ]);

  console.log('Tuning argocd-cm timeout.reconciliation to 30s for local GitOps polling...');
  runInherit('kubectl', [
    '--context',
    CONTEXT,
    '-n',
    NAMESPACE,
    'patch',
    'configmap',
    'argocd-cm',
    '--type',
    'merge',
    '-p',
    JSON.stringify({ data: { 'timeout.reconciliation': '30s' } }),
  ]);

  // Restart repo-server and application-controller so argocd-cm changes take effect
  runInherit('kubectl', [
    '--context',
    CONTEXT,
    '-n',
    NAMESPACE,
    'rollout',
    'restart',
    'deployment/argocd-repo-server',
  ]);
  runInherit('kubectl', [
    '--context',
    CONTEXT,
    '-n',
    NAMESPACE,
    'rollout',
    'restart',
    'statefulset/argocd-application-controller',
  ]);

  console.log('Waiting for Argo CD pods to become Ready...');
  runInherit('kubectl', [
    '--context',
    CONTEXT,
    '-n',
    NAMESPACE,
    'wait',
    '--for=condition=Ready',
    'pods',
    '--all',
    '--timeout=300s',
  ]);

  console.log('\nArgo CD Core pods:');
  console.log(run('kubectl', ['--context', CONTEXT, '-n', NAMESPACE, 'get', 'pods', '-o', 'wide']));

  console.log('\nNode container memory usage:');
  console.log(run('docker', ['stats', '--no-stream', 'forgeflow-control-plane']));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
