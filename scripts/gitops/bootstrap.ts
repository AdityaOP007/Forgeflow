import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../');
dotenv.config({ path: path.join(REPO_ROOT, 'apps/api/.env') });

import { getGitHubConfig } from '../../apps/api/src/config/env.js';
import { RealGitHubClient } from '../../apps/api/src/github/client.js';
import { GitHubError, type GitHubRepository } from '../../apps/api/src/github/types.js';

const GITOPS_REPO = 'forgeflow-gitops';
const OWNERSHIP_MARKER = '[forgeflow:gitops]';
const DESCRIPTION = `ForgeFlow GitOps desired-state repository ${OWNERSHIP_MARKER}`;

async function main() {
  const cfg = getGitHubConfig();
  if (!cfg.configured || !cfg.config) {
    throw new Error(cfg.error || 'GitHub App is not configured in apps/api/.env');
  }

  const client = new RealGitHubClient(cfg.config);
  const org = cfg.config.org;
  const fullName = `${org}/${GITOPS_REPO}`;

  let repo: GitHubRepository | null = null;
  try {
    repo = await client.getRepository(GITOPS_REPO);
  } catch (err) {
    if (!(err instanceof GitHubError && err.code === 'NOT_FOUND')) {
      throw err;
    }
  }

  let createdNow = false;
  if (!repo) {
    console.log(`Creating private GitOps repository ${fullName}...`);
    repo = await client.createRepository({
      name: GITOPS_REPO,
      description: DESCRIPTION,
      private: true,
    });
    createdNow = true;
    console.log(`Created ${repo.fullName} (private=${repo.private}, branch=${repo.defaultBranch})`);
  } else {
    if (!repo.description || !repo.description.includes(OWNERSHIP_MARKER)) {
      throw new Error(
        `Existing repository ${fullName} does not contain ownership marker ${OWNERSHIP_MARKER}`
      );
    }
    console.log(
      `Repository ${repo.fullName} already exists (private=${repo.private}, branch=${repo.defaultBranch}).`
    );
  }

  const branch = repo.defaultBranch || 'main';
  const readmeContent = [
    '# ForgeFlow GitOps',
    '',
    'Desired-state Kubernetes manifests managed by ForgeFlow and synced by Argo CD.',
    '',
    'Directory layout:',
    '',
    '```text',
    'services/<service-slug>/<environment>/',
    '  config.json      # { "service", "environment", "namespace", "nodePort" }',
    '  manifests.yaml   # Rendered Kubernetes Deployment & Service (no Secrets)',
    '```',
    '',
  ].join('\n');

  if (createdNow) {
    console.log('Committing initial README.md and services/.gitkeep...');
    const commit = await client.createCommitWithFiles({
      repo: GITOPS_REPO,
      branch,
      message: 'chore: initialize ForgeFlow GitOps repository structure',
      files: [
        { path: 'README.md', content: readmeContent },
        { path: 'services/.gitkeep', content: '' },
      ],
    });
    console.log(`Committed initial files: ${commit.sha}`);
  } else {
    const head = await client.getHeadCommit(GITOPS_REPO, branch);
    console.log(`GitOps repository head on '${branch}': ${head.sha}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
