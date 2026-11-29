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
const DEFAULT_REPO_URL = 'https://github.com/forgeflow-aditya/forgeflow-gitops.git';

function applyManifest(filePath, targetRepoUrl) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const rendered = raw.replaceAll(DEFAULT_REPO_URL, targetRepoUrl);
  execFileSync('kubectl', ['--context', CONTEXT, 'apply', '-f', '-'], {
    input: rendered,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
}

function main() {
  const org = process.env.GITHUB_ORG?.trim() || 'forgeflow-aditya';
  const repoName = process.env.GITOPS_REPO_NAME?.trim() || 'forgeflow-gitops';
  const targetRepoUrl = `https://github.com/${org}/${repoName}.git`;

  const appProjectPath = path.join(
    REPO_ROOT,
    'infrastructure/kubernetes/gitops/argocd-appproject.yaml'
  );
  const appSetPath = path.join(
    REPO_ROOT,
    'infrastructure/kubernetes/gitops/argocd-applicationset.yaml'
  );

  applyManifest(appProjectPath, targetRepoUrl);
  applyManifest(appSetPath, targetRepoUrl);
  console.log(`Applied AppProject and ApplicationSet for ${targetRepoUrl}.`);
}

main();
