import { GitHubError, type GitHubClient } from '../github/types.js';

export const MAX_COMMIT_RETRIES = 3;

export interface WriteResult {
  /** The gitops commit that holds the desired content for this path. */
  sha: string;
  committed: boolean;
  attempts: number;
}

type Log = (message: string) => Promise<void>;

/**
 * Writes `files` (path -> content) in one non-force commit. Idempotent: when the branch
 * already holds exactly this content, no commit is made and the last commit that touched
 * `dir` is reused. On a conflicting ref update the head is refetched and the write retried
 * up to MAX_COMMIT_RETRIES times.
 */
export async function writeGitopsFiles(opts: {
  gh: GitHubClient;
  repo: string;
  branch: string;
  dir: string;
  files: Record<string, string>;
  message: string;
  log?: Log;
}): Promise<WriteResult> {
  const { gh, repo, branch, dir, files, message, log } = opts;
  for (let attempt = 1; attempt <= MAX_COMMIT_RETRIES + 1; attempt++) {
    const head = await gh.getHeadCommit(repo, branch);
    const current = await Promise.all(
      Object.keys(files).map(async (p) => [p, await gh.getFileContent(repo, head.sha, p)] as const)
    );
    const existing = await gh.listFiles(repo, head.sha, dir);
    const extra = existing.filter((p) => !(p in files));
    const unchanged = current.every(([p, c]) => c === files[p]) && extra.length === 0;
    if (unchanged) {
      const pathHead = (await gh.getLatestCommitForPath(repo, head.sha, dir)) ?? head.sha;
      return { sha: pathHead, committed: false, attempts: attempt };
    }
    try {
      const res = await gh.commitChanges({
        repo,
        branch,
        base: head,
        message,
        changes: [
          ...Object.entries(files).map(([path, content]) => ({ path, content })),
          ...extra.map((path) => ({ path, content: null })),
        ],
      });
      return { sha: res.sha, committed: true, attempts: attempt };
    } catch (err) {
      if (err instanceof GitHubError && err.code === 'CONFLICT' && attempt <= MAX_COMMIT_RETRIES) {
        await log?.(
          `GitOps branch moved during commit (attempt ${attempt}); refetching and retrying`
        );
        continue;
      }
      throw err;
    }
  }
  throw new Error('unreachable');
}

/**
 * Deletes every file under `dir` in one non-force commit (retrying on conflict).
 * Returns committed=false when the directory is already absent.
 */
export async function removeGitopsDir(opts: {
  gh: GitHubClient;
  repo: string;
  branch: string;
  dir: string;
  message: string;
  log?: Log;
}): Promise<{ sha: string | null; committed: boolean; removedFiles: string[] }> {
  const { gh, repo, branch, dir, message, log } = opts;
  for (let attempt = 1; attempt <= MAX_COMMIT_RETRIES + 1; attempt++) {
    const head = await gh.getHeadCommit(repo, branch);
    const existing = await gh.listFiles(repo, head.sha, dir);
    if (existing.length === 0) return { sha: null, committed: false, removedFiles: [] };
    try {
      const res = await gh.commitChanges({
        repo,
        branch,
        base: head,
        message,
        changes: existing.map((path) => ({ path, content: null })),
      });
      return { sha: res.sha, committed: true, removedFiles: existing };
    } catch (err) {
      if (err instanceof GitHubError && err.code === 'CONFLICT' && attempt <= MAX_COMMIT_RETRIES) {
        await log?.(
          `GitOps branch moved during commit (attempt ${attempt}); refetching and retrying`
        );
        continue;
      }
      throw err;
    }
  }
  throw new Error('unreachable');
}

/**
 * Resolves "is Argo's revision our commit for this path". Argo reports the repository HEAD,
 * which moves with commits to other services, so compare the last commit touching `dir`.
 * Results are cached per revision.
 */
export function createRevisionMatcher(gh: GitHubClient | null, repo: string, dir: string) {
  const cache = new Map<string, string | null>();
  return async (revision: string | null, expected: string | null): Promise<boolean> => {
    if (!revision || !expected) return false;
    if (revision === expected) return true;
    if (!gh) return false;
    if (!cache.has(revision)) {
      cache.set(revision, await gh.getLatestCommitForPath(repo, revision, dir));
    }
    return cache.get(revision) === expected;
  };
}

// (commit sha, dir) -> latest commit touching dir at that sha. Immutable, so safe to share.
const pathHeadCache = new Map<string, string | null>();
const PATH_HEAD_CACHE_MAX = 2000;

/** Latest commit that touched `dir` as of `revision` (cached; immutable per revision). */
export async function resolvePathHead(
  gh: GitHubClient,
  repo: string,
  revision: string,
  dir: string
): Promise<string | null> {
  const key = `${repo}@${revision}:${dir}`;
  if (!pathHeadCache.has(key)) {
    if (pathHeadCache.size >= PATH_HEAD_CACHE_MAX) pathHeadCache.clear();
    pathHeadCache.set(key, await gh.getLatestCommitForPath(repo, revision, dir));
  }
  return pathHeadCache.get(key) ?? null;
}

/**
 * True when the revision Argo CD compared against already contains the current gitops head
 * for `dir` (the newest commit touching that directory, by anyone). Used for drift: an
 * OutOfSync Application at a current revision means the live state was changed, not Git.
 */
export async function isRevisionCurrentForPath(
  gh: GitHubClient,
  repo: string,
  argoRevision: string | null,
  repoHeadSha: string,
  dir: string
): Promise<boolean> {
  if (!argoRevision) return false;
  const [current, seen] = await Promise.all([
    resolvePathHead(gh, repo, repoHeadSha, dir),
    argoRevision === repoHeadSha
      ? resolvePathHead(gh, repo, repoHeadSha, dir)
      : resolvePathHead(gh, repo, argoRevision, dir),
  ]);
  return current !== null && current === seen;
}
