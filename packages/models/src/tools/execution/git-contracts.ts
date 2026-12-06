/**
 * Phase 12 Stage B — Git execution domain contracts.
 *
 * Pure, platform-independent type definitions for controlled Git inspection.
 * No VS Code imports, no child_process imports, no filesystem access, no I/O.
 *
 * Three concepts are deliberately distinct:
 *   1. GitRequest — the validated inspection request (typed, allowlisted operation).
 *   2. GitResult — the observed outcome of execution, including parsed data.
 *   3. GitData — parsed output specific to each operation.
 *
 * Only read-only inspection operations are supported. No mutating operations
 * (add, commit, push, pull, fetch, checkout, switch, merge, rebase, reset,
 * restore, clean, stash, branch mutation) are represented here.
 *
 * Environment secrets are never stored in these contracts. Remote URLs are
 * stored with credentials redacted.
 */

import type { WorkspaceBoundaryValidator } from './command-validation.js';
import type { SpawnFunction, KillProcessTreeFunction } from './process-adapter.js';
import type { resolveExecutable } from './executable-resolution.js';
import type { Logger } from '@nexipi/core';

/**
 * Allowlisted read-only Git inspection operations. Every other Git operation
 * is unsupported by this domain and must be rejected.
 */
export type GitOperation = 'root' | 'status' | 'branch' | 'diff' | 'log' | 'remote';

/**
 * Options for `git rev-parse --show-toplevel` (repository root discovery).
 */
export interface GitRootOptions {
  readonly kind: 'root';
}

/**
 * Options for `git status --porcelain=v2`.
 */
export interface GitStatusOptions {
  readonly kind: 'status';
  /** Optional pathspecs to limit the status scan. Validated and bounded. */
  readonly pathspec?: readonly string[];
}

/**
 * Options for branch listing and current branch detection.
 */
export interface GitBranchOptions {
  readonly kind: 'branch';
  /** Include verbose info (commit hash + subject) for each branch. */
  readonly verbose?: boolean;
}

/**
 * Options for `git diff --numstat`.
 */
export interface GitDiffOptions {
  readonly kind: 'diff';
  /** When true, inspect staged changes (`--cached`) instead of working tree. */
  readonly staged?: boolean;
  /** Optional pathspecs to limit the diff. */
  readonly pathspec?: readonly string[];
}

/**
 * Options for `git log` with bounded commit count.
 */
export interface GitLogOptions {
  readonly kind: 'log';
  /** Maximum number of commits to return (validated upper bound). */
  readonly maxCount: number;
  /** Optional pathspecs to limit history. */
  readonly pathspec?: readonly string[];
}

/**
 * Options for `git remote` listing.
 */
export interface GitRemoteOptions {
  readonly kind: 'remote';
  /** When true, include URLs (`git remote -v`); otherwise names only. */
  readonly verbose?: boolean;
}

export type GitOperationOptions =
  | GitRootOptions
  | GitStatusOptions
  | GitBranchOptions
  | GitDiffOptions
  | GitLogOptions
  | GitRemoteOptions;

/**
 * A validated Git inspection request. All fields are derived from trusted
 * application code or validated input; the model never supplies raw arguments.
 */
export interface GitRequest {
  readonly kind: 'git-request';
  readonly requestId: string;
  readonly operation: GitOperation;
  readonly workingDirectory: string;
  readonly workspaceId: string;
  readonly options: GitOperationOptions;
  readonly proposedAt: number;
}

/**
 * Result of Git request validation.
 */
export interface ValidatedGitRequest {
  readonly kind: 'validated-git-request';
  readonly request: GitRequest;
}

/**
 * Limits for Git request validation.
 */
export interface GitValidationLimits {
  readonly maxWorkingDirectoryLength: number;
  readonly maxPathspecLength: number;
  readonly maxPathspecCount: number;
  readonly maxLogCount: number;
}

export const DEFAULT_GIT_VALIDATION_LIMITS: GitValidationLimits = {
  maxWorkingDirectoryLength: 4096,
  maxPathspecLength: 1024,
  maxPathspecCount: 10,
  maxLogCount: 100,
};

/**
 * Execution limits for the Git adapter.
 */
export interface GitExecutionLimits {
  readonly maxOutputBytes: number;
  readonly maxExecutionMs: number;
}

export const DEFAULT_GIT_EXECUTION_LIMITS: GitExecutionLimits = {
  maxOutputBytes: 1024 * 1024, // 1 MiB
  maxExecutionMs: 30_000,
};

/**
 * A single status entry parsed from `git status --porcelain=v2`.
 */
export interface GitStatusEntry {
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly path: string;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
  readonly renamed: boolean;
  readonly copied: boolean;
  readonly unmerged: boolean;
}

export interface GitStatusData {
  readonly entries: readonly GitStatusEntry[];
  readonly truncated: boolean;
}

export interface GitBranchData {
  readonly currentBranch: string | null;
  readonly isDetached: boolean;
  readonly branches: readonly string[];
  readonly truncated: boolean;
}

export interface GitDiffStatEntry {
  readonly added: number;
  readonly deleted: number;
  readonly path: string;
}

export interface GitDiffData {
  readonly entries: readonly GitDiffStatEntry[];
  readonly totalAdded: number;
  readonly totalDeleted: number;
  readonly truncated: boolean;
}

export interface GitCommitEntry {
  readonly hash: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly date: string;
  readonly subject: string;
}

export interface GitLogData {
  readonly commits: readonly GitCommitEntry[];
  readonly truncated: boolean;
}

export interface GitRemote {
  readonly name: string;
  readonly url: string;
  readonly urlRedacted: string;
  readonly fetch: boolean;
  readonly push: boolean;
}

export interface GitRemoteData {
  readonly remotes: readonly GitRemote[];
  readonly truncated: boolean;
}

export interface GitRootData {
  readonly repositoryRoot: string;
}

export type GitData =
  GitRootData | GitStatusData | GitBranchData | GitDiffData | GitLogData | GitRemoteData;

/**
 * The observed outcome of a Git inspection execution.
 */
export interface GitResult {
  readonly kind: 'git-result';
  readonly requestId: string;
  readonly operation: GitOperation;
  readonly workingDirectory: string;
  readonly workspaceId: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly outputSizeBytes: number;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly executionMs: number | null;
  readonly cancelled: boolean;
  readonly timedOut: boolean;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly data: GitData | null;
}

/**
 * Options for constructing a GitAdapter.
 */
export interface GitAdapterOptions {
  /** The Git executable to use. Configured, never model-supplied. Defaults to 'git'. */
  readonly gitExecutable?: string;
  /** Independently trusted Git executable path. Resolved executable must match this path exactly. */
  readonly trustedGitExecutable?: string;
  /** Workspace boundary validator for cwd containment checks. Required to ensure requests cannot bypass workspace containment. */
  readonly workspaceBoundaryValidator: WorkspaceBoundaryValidator;
  readonly limits?: Partial<GitExecutionLimits>;
  /** Injected spawn function for testability. Defaults to child_process.spawn. */
  readonly spawnFn?: SpawnFunction;
  /** Injected executable resolution function for testability. Defaults to resolveExecutable. */
  readonly resolveExecutableFn?: typeof resolveExecutable;
  readonly platform?: 'win32' | 'posix';
  readonly logger?: Logger;
  /** Optional process-tree termination function for testability. Defaults to defaultKillProcessTree. */
  readonly killTree?: KillProcessTreeFunction;
  /** Grace period in milliseconds for graceful termination before forced termination. Defaults to 5000ms. */
  readonly terminationGraceMs?: number;
}

/**
 * Type guard for a validated Git request.
 */
export function isValidatedGitRequest(value: unknown): value is ValidatedGitRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as ValidatedGitRequest).kind === 'validated-git-request'
  );
}

/**
 * Type guard for a Git result.
 */
export function isGitResult(value: unknown): value is GitResult {
  return typeof value === 'object' && value !== null && (value as GitResult).kind === 'git-result';
}

/**
 * Sensitive URL query parameter names (matched case-insensitively).
 * These values are redacted to prevent credential leakage through URLs.
 */
const SENSITIVE_QUERY_PARAMS = new Set([
  'token',
  'access_token',
  'password',
  'passwd',
  'secret',
  'auth',
  'apikey',
  'api_key',
  'client_secret',
  'refresh_token',
  'session',
  'sessionid',
  'session_id',
  'credential',
]);

/**
 * Redacts credentials (username:password or token) and sensitive query
 * parameters from a remote URL. Operates on URLs embedded anywhere in a
 * string (e.g. Git stderr output) as well as standalone URLs.
 *
 * Examples:
 *   https://user:pass@github.com/owner/repo.git -> https://[REDACTED]@github.com/owner/repo.git
 *   https://token@github.com/owner/repo.git -> https://[REDACTED]@github.com/owner/repo.git
 *   https://github.com/owner/repo.git?token=ghp_secret -> https://github.com/owner/repo.git?token=[REDACTED]
 *   git@github.com:owner/repo.git -> git@github.com:owner/repo.git (no credentials embedded)
 *   https://github.com/owner/repo.git -> https://github.com/owner/repo.git (no change)
 */
export function redactRemoteUrl(url: string): string {
  // Match scheme://userinfo@host/... where userinfo may contain :password.
  // No ^ anchor so URLs embedded in error messages are also redacted.
  let redacted = url.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*):\/\/[^@/]+@/g,
    (match, scheme: string) => `${scheme}://[REDACTED]@`
  );

  // Redact sensitive query parameter values (case-insensitive name match).
  redacted = redacted.replace(
    /([?&])([a-zA-Z_][a-zA-Z0-9_]*)=([^&#]*)/gi,
    (_match: string, prefix: string, paramName: string, _value: string) => {
      if (SENSITIVE_QUERY_PARAMS.has(paramName.toLowerCase())) {
        return `${prefix}${paramName}=[REDACTED]`;
      }
      return `${prefix}${paramName}=${_value}`;
    }
  );

  return redacted;
}
