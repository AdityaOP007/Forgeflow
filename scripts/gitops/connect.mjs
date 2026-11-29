import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../');
const envPath = path.join(REPO_ROOT, 'apps/api/.env');
if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const CONTEXT = 'kind-forgeflow';
const NAMESPACE = 'argocd';

function requireEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

async function main() {
  const appId = requireEnv('ARGOCD_GITHUB_APP_ID');
  const installationId = requireEnv('ARGOCD_GITHUB_APP_INSTALLATION_ID');
  const rawKeyPath = requireEnv('ARGOCD_GITHUB_APP_PRIVATE_KEY_PATH');
  const org = requireEnv('GITHUB_ORG');
  const repoName = process.env.GITOPS_REPO_NAME?.trim() || 'forgeflow-gitops';

  if (!/^\d+$/.test(appId)) {
    throw new Error('ARGOCD_GITHUB_APP_ID must be numeric');
  }
  if (!/^\d+$/.test(installationId)) {
    throw new Error('ARGOCD_GITHUB_APP_INSTALLATION_ID must be numeric');
  }

  const resolvedKeyPath = path.isAbsolute(rawKeyPath)
    ? rawKeyPath
    : path.resolve(REPO_ROOT, rawKeyPath);
  if (!fs.existsSync(resolvedKeyPath)) {
    throw new Error(`Argo CD GitHub App private key not found at ${resolvedKeyPath}`);
  }
  const privateKey = fs.readFileSync(resolvedKeyPath, 'utf8');
  if (!privateKey.includes('-----BEGIN') || !privateKey.includes('PRIVATE KEY-----')) {
    throw new Error(`File at ${resolvedKeyPath} is not a valid PEM private key`);
  }

  const repoUrl = `https://github.com/${org}/${repoName}.git`;
  const secretName = 'forgeflow-gitops-repo';

  const secretManifest = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: secretName,
      namespace: NAMESPACE,
      labels: {
        'argocd.argoproj.io/secret-type': 'repository',
      },
    },
    type: 'Opaque',
    stringData: {
      type: 'git',
      url: repoUrl,
      githubAppID: appId,
      githubAppInstallationID: installationId,
      githubAppPrivateKey: privateKey,
    },
  };

  execFileSync('kubectl', ['--context', CONTEXT, 'apply', '-f', '-'], {
    input: JSON.stringify(secretManifest),
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  console.log(
    `Applied Argo CD repository Secret '${secretName}' in namespace '${NAMESPACE}' for ${repoUrl}.`
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
