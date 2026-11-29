import crypto from 'crypto';
import {
  GitHubError,
  type CommitChangesInput,
  type CreateCommitWithFilesInput,
  type CreateRepositoryInput,
  type GitHubClient,
  type GitHubCommitResult,
  type GitHubHeadCommit,
  type GitHubInstallationInfo,
  type GitHubRepository,
  type GitHubWorkflowJob,
  type GitHubWorkflowRun,
  type ListWorkflowRunsOptions,
} from '../../src/github/types.js';

export interface StoredRepo {
  repo: GitHubRepository;
  branches: Map<
    string,
    {
      headSha: string;
      treeSha: string;
      commits: Array<{
        sha: string;
        treeSha: string;
        message: string;
        files: Map<string, string>;
      }>;
    }
  >;
}

export interface FakeGitHubClientOptions {
  org?: string;
  installationId?: string;
  accountLogin?: string;
  repositorySelection?: string;
  permissions?: Record<string, string>;
}

export class FakeGitHubClient implements GitHubClient {
  readonly org: string;
  readonly installationId: string;
  readonly accountLogin: string;
  readonly repositorySelection: string;
  readonly permissions: Record<string, string>;

  readonly repos = new Map<string, StoredRepo>();
  readonly workflowRuns = new Map<string, GitHubWorkflowRun[]>();
  readonly workflowJobs = new Map<string, GitHubWorkflowJob[]>();
  callCount = 0;

  // Failure injection controls
  private failAfterCalls: number | null = null;
  private failWithError: Error | null = null;
  private throwAfterCreateError: Error | null = null;
  private failNextCreateCommitError: Error | null = null;
  private conflictsRemaining = 0;
  /** Every commitChanges call that reached the fake (including ones that conflicted). */
  readonly commitChangesCalls: CommitChangesInput[] = [];

  constructor(options: FakeGitHubClientOptions = {}) {
    this.org = options.org ?? 'forgeflow-test-org';
    this.installationId = options.installationId ?? '999999';
    this.accountLogin = options.accountLogin ?? this.org;
    this.repositorySelection = options.repositorySelection ?? 'all';
    this.permissions = options.permissions ?? {
      administration: 'write',
      contents: 'write',
      workflows: 'write',
      actions: 'read',
      metadata: 'read',
    };
  }

  /** Inject an error after N subsequent client calls. */
  setFailAfterNCalls(
    n: number,
    err: Error = new GitHubError('UPSTREAM_ERROR', 'Injected failure', 502)
  ): void {
    this.failAfterCalls = this.callCount + n;
    this.failWithError = err;
  }

  /** Inject an error thrown immediately AFTER createRepository stores the repo (simulates crash after create). */
  setThrowAfterCreate(err: Error = new Error('Simulated crash after repository creation')): void {
    this.throwAfterCreateError = err;
  }

  /** Inject a one-shot error on the next createCommitWithFiles call. */
  setFailNextCommit(err: Error): void {
    this.failNextCreateCommitError = err;
  }

  /**
   * Simulates someone else pushing to the branch right before our next `n` commitChanges
   * calls update the ref: the branch moves and commitChanges throws CONFLICT.
   */
  setConflictOnNextCommits(n: number): void {
    this.conflictsRemaining = n;
  }

  clearFailureInjection(): void {
    this.failAfterCalls = null;
    this.failWithError = null;
    this.throwAfterCreateError = null;
    this.failNextCreateCommitError = null;
    this.conflictsRemaining = 0;
  }

  private recordCall(): void {
    this.callCount++;
    if (this.failAfterCalls !== null && this.callCount > this.failAfterCalls) {
      throw this.failWithError ?? new GitHubError('UPSTREAM_ERROR', 'Injected call failure', 502);
    }
  }

  private nextSha(): string {
    return crypto.randomBytes(20).toString('hex');
  }

  async getInstallationInfo(): Promise<GitHubInstallationInfo> {
    this.recordCall();
    return {
      installationId: this.installationId,
      accountLogin: this.accountLogin,
      accountType: 'Organization',
      repositorySelection: this.repositorySelection,
      permissions: { ...this.permissions },
    };
  }

  async getRepository(name: string): Promise<GitHubRepository> {
    this.recordCall();
    const stored = this.repos.get(name);
    if (!stored) {
      throw new GitHubError('NOT_FOUND', `Repository ${this.org}/${name} not found`, 404);
    }
    return { ...stored.repo };
  }

  async createRepository(input: CreateRepositoryInput): Promise<GitHubRepository> {
    this.recordCall();
    if (this.repos.has(input.name)) {
      throw new GitHubError(
        'NAME_TAKEN',
        `Repository ${this.org}/${input.name} already exists`,
        409
      );
    }

    const defaultBranch = 'main';
    const initCommitSha = this.nextSha();
    const initTreeSha = this.nextSha();
    const repo: GitHubRepository = {
      id: this.repos.size + 1,
      name: input.name,
      fullName: `${this.org}/${input.name}`,
      url: `https://github.com/${this.org}/${input.name}`,
      description: input.description ?? null,
      private: input.private ?? true,
      defaultBranch,
    };

    const branches = new Map();
    branches.set(defaultBranch, {
      headSha: initCommitSha,
      treeSha: initTreeSha,
      commits: [
        {
          sha: initCommitSha,
          treeSha: initTreeSha,
          message: 'Initial commit',
          files: new Map<string, string>(),
        },
      ],
    });

    this.repos.set(input.name, { repo, branches });

    if (this.throwAfterCreateError) {
      const err = this.throwAfterCreateError;
      this.throwAfterCreateError = null;
      throw err;
    }

    return { ...repo };
  }

  async deleteRepository(name: string): Promise<void> {
    this.recordCall();
    if (!this.repos.has(name)) {
      throw new GitHubError('NOT_FOUND', `Repository ${this.org}/${name} not found`, 404);
    }
    this.repos.delete(name);
  }

  async getHeadCommit(repo: string, branch: string): Promise<GitHubHeadCommit> {
    this.recordCall();
    const stored = this.repos.get(repo);
    if (!stored) {
      throw new GitHubError('NOT_FOUND', `Repository ${this.org}/${repo} not found`, 404);
    }
    const branchState = stored.branches.get(branch);
    if (!branchState) {
      throw new GitHubError('NOT_FOUND', `Branch ${branch} not found`, 404);
    }
    const head = branchState.commits[branchState.commits.length - 1];
    return {
      sha: head.sha,
      treeSha: head.treeSha,
      message: head.message,
      url: `https://github.com/${this.org}/${repo}/commit/${head.sha}`,
    };
  }

  async createCommitWithFiles(input: CreateCommitWithFilesInput): Promise<GitHubCommitResult> {
    this.recordCall();
    if (this.failNextCreateCommitError) {
      const err = this.failNextCreateCommitError;
      this.failNextCreateCommitError = null;
      throw err;
    }

    const stored = this.repos.get(input.repo);
    if (!stored) {
      throw new GitHubError('NOT_FOUND', `Repository ${this.org}/${input.repo} not found`, 404);
    }
    const branchState = stored.branches.get(input.branch);
    if (!branchState) {
      throw new GitHubError('NOT_FOUND', `Branch ${input.branch} not found`, 404);
    }

    const prev = branchState.commits[branchState.commits.length - 1];
    const nextFiles = new Map(prev.files);
    for (const f of input.files) {
      nextFiles.set(f.path, f.content);
    }

    const newSha = this.nextSha();
    const newTreeSha = this.nextSha();
    branchState.headSha = newSha;
    branchState.treeSha = newTreeSha;
    branchState.commits.push({
      sha: newSha,
      treeSha: newTreeSha,
      message: input.message,
      files: nextFiles,
    });

    return {
      sha: newSha,
      url: `https://github.com/${this.org}/${input.repo}/commit/${newSha}`,
    };
  }

  private findCommit(repo: string, ref: string) {
    const stored = this.repos.get(repo);
    if (!stored) {
      throw new GitHubError('NOT_FOUND', `Repository ${this.org}/${repo} not found`, 404);
    }
    const branch = stored.branches.get(ref);
    if (branch) return branch.commits[branch.commits.length - 1];
    for (const b of stored.branches.values()) {
      const c = b.commits.find((x) => x.sha === ref);
      if (c) return c;
    }
    throw new GitHubError('NOT_FOUND', `Ref ${ref} not found in ${repo}`, 404);
  }

  async getFileContent(repo: string, ref: string, filePath: string): Promise<string | null> {
    this.recordCall();
    return this.findCommit(repo, ref).files.get(filePath) ?? null;
  }

  async listFiles(repo: string, commitSha: string, dirPath: string): Promise<string[]> {
    this.recordCall();
    const prefix = dirPath.replace(/\/+$/, '') + '/';
    return [...this.findCommit(repo, commitSha).files.keys()]
      .filter((p) => p.startsWith(prefix))
      .sort();
  }

  async getLatestCommitForPath(repo: string, ref: string, dirPath: string): Promise<string | null> {
    this.recordCall();
    const target = this.findCommit(repo, ref);
    const prefix = dirPath.replace(/\/+$/, '') + '/';
    const stored = this.repos.get(repo)!;
    let commits: Array<{ sha: string; files: Map<string, string> }> = [];
    for (const b of stored.branches.values()) {
      if (b.commits.some((c) => c.sha === target.sha)) commits = b.commits;
    }
    const idx = commits.findIndex((c) => c.sha === target.sha);
    const snapshot = (files: Map<string, string>) =>
      JSON.stringify([...files.entries()].filter(([p]) => p.startsWith(prefix)).sort());
    for (let i = idx; i >= 0; i--) {
      const prev = i > 0 ? snapshot(commits[i - 1].files) : '[]';
      if (snapshot(commits[i].files) !== prev) return commits[i].sha;
    }
    return null;
  }

  async commitChanges(input: CommitChangesInput): Promise<GitHubCommitResult> {
    this.recordCall();
    this.commitChangesCalls.push(input);
    const stored = this.repos.get(input.repo);
    if (!stored) {
      throw new GitHubError('NOT_FOUND', `Repository ${this.org}/${input.repo} not found`, 404);
    }
    const branchState = stored.branches.get(input.branch);
    if (!branchState) {
      throw new GitHubError('NOT_FOUND', `Branch ${input.branch} not found`, 404);
    }
    if (this.conflictsRemaining > 0) {
      this.conflictsRemaining--;
      // Someone else pushes an unrelated change first.
      const head = branchState.commits[branchState.commits.length - 1];
      const files = new Map(head.files);
      files.set(`unrelated/${this.nextSha().slice(0, 8)}.txt`, 'other change\n');
      const sha = this.nextSha();
      const treeSha = this.nextSha();
      branchState.commits.push({ sha, treeSha, message: 'unrelated push', files });
      branchState.headSha = sha;
      branchState.treeSha = treeSha;
    }
    const head = branchState.commits[branchState.commits.length - 1];
    if (head.sha !== input.base.sha) {
      throw new GitHubError(
        'CONFLICT',
        `Branch ${input.branch} moved since ${input.base.sha.slice(0, 7)} (not a fast-forward)`,
        409
      );
    }
    const files = new Map(head.files);
    for (const c of input.changes) {
      if (c.content === null) files.delete(c.path);
      else files.set(c.path, c.content);
    }
    const sha = this.nextSha();
    const treeSha = this.nextSha();
    branchState.commits.push({ sha, treeSha, message: input.message, files });
    branchState.headSha = sha;
    branchState.treeSha = treeSha;
    return { sha, url: `https://github.com/${this.org}/${input.repo}/commit/${sha}` };
  }

  /** Test helper: files at the head of a branch. */
  headFiles(repo: string, branch = 'main'): Map<string, string> {
    return new Map(this.findCommit(repo, branch).files);
  }

  /** Test helper: commits of a branch (oldest first). */
  branchCommits(repo: string, branch = 'main') {
    const stored = this.repos.get(repo);
    return [...(stored?.branches.get(branch)?.commits ?? [])];
  }

  /** Seed workflow runs for a repo in tests. */
  setWorkflowRuns(repo: string, runs: GitHubWorkflowRun[]): void {
    this.workflowRuns.set(repo, runs);
  }

  /** Seed workflow jobs for a repo + runId (and optional runAttempt) in tests. */
  setWorkflowJobs(repo: string, runId: number, jobs: GitHubWorkflowJob[], runAttempt = 1): void {
    this.workflowJobs.set(`${repo}:${runId}:${runAttempt}`, jobs);
  }

  async listWorkflowRuns(
    repo: string,
    options: ListWorkflowRunsOptions = {}
  ): Promise<GitHubWorkflowRun[]> {
    this.recordCall();
    if (!this.repos.has(repo)) {
      throw new GitHubError('NOT_FOUND', `Repository ${this.org}/${repo} not found`, 404);
    }
    let runs = [...(this.workflowRuns.get(repo) ?? [])];
    if (options.branch) {
      runs = runs.filter((r) => r.headBranch === options.branch);
    }
    if (options.headSha) {
      runs = runs.filter((r) => r.headSha === options.headSha);
    }
    return runs.slice(0, options.perPage ?? 20);
  }

  async listWorkflowJobs(
    repo: string,
    runId: number,
    runAttempt = 1
  ): Promise<GitHubWorkflowJob[]> {
    this.recordCall();
    if (!this.repos.has(repo)) {
      throw new GitHubError('NOT_FOUND', `Repository ${this.org}/${repo} not found`, 404);
    }
    return [...(this.workflowJobs.get(`${repo}:${runId}:${runAttempt}`) ?? [])];
  }
}
