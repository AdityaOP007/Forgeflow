/* global fetch */
// pnpm k8s:monitoring: installs (or updates) the ForgeFlow Prometheus with the ADMIN context,
// waits for it to become ready, and prints its scrape targets. Prometheus is reachable only on
// http://127.0.0.1:30120 (kind maps the NodePort to localhost).
import { execFileSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../');
const CONTEXT = 'kind-forgeflow';
const NAMESPACE = 'forgeflow-monitoring';
const MANIFEST = path.join(REPO_ROOT, 'infrastructure/kubernetes/monitoring/prometheus.yaml');
const URL = 'http://127.0.0.1:30120';

function kubectl(args, opts = {}) {
  return execFileSync('kubectl', ['--context', CONTEXT, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    ...opts,
  });
}

async function waitForPrometheus(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${URL}/-/ready`);
      if (res.ok) return;
    } catch {
      // not reachable yet
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Prometheus did not become ready at ${URL} within ${timeoutMs / 1000}s`);
}

async function main() {
  process.stdout.write(kubectl(['apply', '-f', MANIFEST]));
  // A ConfigMap change is not picked up by a running pod: restart to load it.
  process.stdout.write(kubectl(['-n', NAMESPACE, 'rollout', 'restart', 'deployment/prometheus']));
  process.stdout.write(
    kubectl(['-n', NAMESPACE, 'rollout', 'status', 'deployment/prometheus', '--timeout=180s'])
  );
  await waitForPrometheus();

  const build = await (await fetch(`${URL}/api/v1/status/buildinfo`)).json();
  console.log(`Prometheus ${build.data?.version} ready at ${URL}`);
  const targets = await (await fetch(`${URL}/api/v1/targets?state=active`)).json();
  const active = targets.data?.activeTargets ?? [];
  if (active.length === 0) {
    console.log('No scrape targets yet (deploy a template 1.2.0 service to see one).');
  }
  for (const t of active) {
    const l = t.labels ?? {};
    console.log(
      `target ${l.namespace}/${l.pod} service=${l.service} environment=${l.environment} health=${t.health}${t.lastError ? ` error=${t.lastError}` : ''}`
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
