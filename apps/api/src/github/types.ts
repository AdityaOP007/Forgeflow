export type GitHubErrorCode =
  'NOT_FOUND' | 'PERMISSION_DENIED' | 'NAME_TAKEN' | 'RATE_LIMITED' | 'UPSTREAM_ERROR' | 'CONFLICT';

export class GitHubError extends Error {
  readonly code: GitHubErrorCode;
  readonly statusCode: number;

  constructor(code: GitHubErrorCode, message: string, statusCode = 502) {
    super(message);
    this.name = 'GitHubError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface GitHubInstallationInfo {
  installationId: string;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  permissions: Record<string, string>;
}

export interface GitHubRepository {
  id: number;
  name: string;
  fullName: string;
  url: string;
  description: string | null;
  private: boolean;
  defaultBranch: string;
}

export interface CreateRepositoryInput {
  name: string;
  description?: string;
  private?: boolean;
}

export interface GitHubHeadCommit {
  sha: string;
  treeSha: string;
  message: string;
  url: string;
}

export interface GitHubCommitFile {
  path: string;
  content: string;
}

export interface CreateCommitWithFilesInput {
  repo: string;
  branch: string;
  files: GitHubCommitFile[];
  message: string;
}

/** A file change: `content: null` deletes the path. */
export interface GitHubFileChange {
  path: string;
  content: string | null;
}

export interface CommitChangesInput {
  repo: string;
  branch: string;
  /** Parent commit; the branch is moved to the new commit only as a fast-forward of this. */
  base: GitHubHeadCommit;
  changes: GitHubFileChange[];
  message: string;
}

export interface GitHubCommitResult {
  sha: string;
  url: string;
}

export interface GitHubWorkflowRun {
  id: number;
  runAttempt: number;
  headSha: string;
  headBranch: string | null;
  event: string;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  runStartedAt: string | null;
  updatedAt: string | null;
}

export interface GitHubWorkflowJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  htmlUrl: string | null;
}

export interface ListWorkflowRunsOptions {
  branch?: string;
  headSha?: string;
  perPage?: number;
}

export interface GitHubClient {
  getInstallationInfo(): Promise<GitHubInstallationInfo>;
  getRepository(name: string): Promise<GitHubRepository>;
  createRepository(input: CreateRepositoryInput): Promise<GitHubRepository>;
  deleteRepository(name: string): Promise<void>;
  getHeadCommit(repo: string, branch: string): Promise<GitHubHeadCommit>;
  createCommitWithFiles(input: CreateCommitWithFilesInput): Promise<GitHubCommitResult>;
  /** Returns the file's UTF-8 content at `ref`, or null if it does not exist. */
  getFileContent(repo: string, ref: string, filePath: string): Promise<string | null>;
  /** Lists blob paths under `dirPath` (recursive) at the given commit. */
  listFiles(repo: string, commitSha: string, dirPath: string): Promise<string[]>;
  /**
   * Creates one commit on top of `base` and fast-forwards the branch (never force).
   * Throws GitHubError CONFLICT when the branch moved since `base`.
   */
  commitChanges(input: CommitChangesInput): Promise<GitHubCommitResult>;
  /** The most recent commit reachable from `ref` that touched `dirPath`, or null. */
  getLatestCommitForPath(repo: string, ref: string, dirPath: string): Promise<string | null>;
  listWorkflowRuns(repo: string, options?: ListWorkflowRunsOptions): Promise<GitHubWorkflowRun[]>;
  listWorkflowJobs(repo: string, runId: number, runAttempt?: number): Promise<GitHubWorkflowJob[]>;
}
