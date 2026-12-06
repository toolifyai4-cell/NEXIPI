/**
 * Phase 12 Stage B — Controlled Git executable adapter.
 *
 * Wraps `spawnControlledProcess` (Phase 11 Stage D) to execute Git inspection
 * commands safely. The Git executable is configured, never model-supplied.
 * Arguments are constructed from typed, allowlisted read-only operations —
 * there is no generic `git <args>` passthrough.
 *
 * Security controls:
 *   - `shell: false`; executable and arguments passed separately.
 *   - `--no-pager` + `GIT_PAGER=cat` disable pager interaction.
 *   - `GIT_TERMINAL_PROMPT=0` disables interactive prompts.
 *   - Sanitized environment (no inherited secrets; `GIT_EXTERNAL_DIFF` absent).
 *   - `--` separator before pathspecs to prevent option injection.
 *   - Output is bounded and truncation is explicitly flagged.
 *   - AbortSignal cancellation with process-tree termination.
 *
 * No VS Code imports. Platform differences are handled explicitly.
 */

import { spawn } from 'node:child_process';
import { spawnControlledProcess, buildSanitizedEnvironment } from './process-adapter.js';
import type { SpawnFunction, KillProcessTreeFunction, ProcessExecutionResult } from './process-adapter.js';
import { resolveExecutable } from './executable-resolution.js';
import type { ExecutableResolutionResult, ResolvedExecutable } from './executable-policy.js';
import {
  DefaultExecutablePolicy,
  checkExecutablePermission,
  type ExecutableResolver,
} from './executable-policy.js';
import type { Logger } from '@nexipi/core';
import type { WorkspaceBoundaryValidator } from './command-validation.js';
import {
  type GitAdapterOptions,
  type GitExecutionLimits,
  type GitRequest,
  type GitResult,
  type ValidatedGitRequest,
  type GitData,
  DEFAULT_GIT_EXECUTION_LIMITS,
} from './git-contracts.js';
import { GitErrorCode, createGitError, isGitError } from './git-errors.js';
import {
  buildBranchData,
  isGitUnavailableError,
  isNotARepositoryError,
  parseGitOutput,
} from './git-parsing.js';
import { redactRemoteUrl } from './git-contracts.js';

/**
 * Builds the Git argument array for a validated request. Arguments are
 * constructed exclusively from typed operation options — no raw model input
 * is ever passed as a Git argument.
 *
 * @param request - The validated Git request.
 * @returns The argument array to pass to `git` (after `--no-pager`).
 */
function buildGitArgs(request: ValidatedGitRequest): readonly string[] {
  const { operation, options } = request.request;

  switch (operation) {
    case 'root':
      return ['rev-parse', '--show-toplevel'];

    case 'status': {
      const args: string[] = ['status', '--porcelain=v2'];
      const pathspec = (options as { readonly pathspec?: readonly string[] }).pathspec;
      if (pathspec && pathspec.length > 0) {
        args.push('--', ...pathspec);
      }
      return args;
    }

    case 'diff': {
      const opts = options as {
        readonly staged?: boolean;
        readonly pathspec?: readonly string[];
      };
      const args: string[] = ['diff'];
      if (opts.staged === true) {
        args.push('--cached');
      }
      args.push('--numstat');
      if (opts.pathspec && opts.pathspec.length > 0) {
        args.push('--', ...opts.pathspec);
      }
      return args;
    }

    case 'log': {
      const opts = options as {
        readonly maxCount: number;
        readonly pathspec?: readonly string[];
      };
      const args: string[] = [
        'log',
        '--format=%H%x09%an%x09%ae%x09%ad%x09%s',
        '--date=short',
        '-n',
        String(opts.maxCount),
      ];
      if (opts.pathspec && opts.pathspec.length > 0) {
        args.push('--', ...opts.pathspec);
      }
      return args;
    }

    case 'remote': {
      const opts = options as { readonly verbose?: boolean };
      const args: string[] = ['remote'];
      if (opts.verbose === true) {
        args.push('-v');
      }
      return args;
    }

    case 'branch': {
      // Branch listing: `git branch --list --format=%(refname:short)`
      // Current branch is obtained via a separate `symbolic-ref` call.
      return ['branch', '--list', '--format=%(refname:short)'];
    }

    default:
      throw createGitError(
        GitErrorCode.GIT_UNSUPPORTED_OPERATION,
        `Unsupported Git operation: ${String(operation)}`,
        { operation, requestId: request.request.requestId }
      );
  }
}

/**
 * Builds a sanitized environment for Git execution. Starts with the minimal
 * base from buildSanitizedEnvironment, then overlays Git-specific safety
 * variables. Credentials and `GIT_EXTERNAL_DIFF` are never included.
 */
function buildGitEnvironment(platform: 'win32' | 'posix'): Record<string, string> {
  const env = buildSanitizedEnvironment({}, platform);
  env['GIT_PAGER'] = 'cat';
  env['GIT_TERMINAL_PROMPT'] = '0';
  return env;
}

/**
 * Maps a ProcessExecutionResult into a GitResult.
 */
function buildGitResult(
  request: ValidatedGitRequest,
  processResult: ProcessExecutionResult
): GitResult {
  const { requestId, operation, workingDirectory, workspaceId } = request.request;

  const exitCode = processResult.exitCode;
  let error: { readonly code: string; readonly message: string } | null = null;
  let data: GitData | null = null;

  // Check for "not a repository" errors.
  if (exitCode === 128 && isNotARepositoryError(exitCode, processResult.stderr)) {
    error = {
      code: GitErrorCode.GIT_NOT_A_REPOSITORY,
      message:
        'Not a Git repository: no .git directory found in the working directory or any parent',
    };
  }

  // Parse output only when there was no error.
  // Empty stdout is valid for porcelain formats (e.g. clean status = no changes).
  if (error === null) {
    try {
      data = parseGitOutput(
        operation,
        processResult.stdout,
        processResult.stdoutTruncated,
        processResult.stderr
      );
    } catch (parseErr) {
      error = {
        code: GitErrorCode.GIT_PARSE_FAILED,
        message:
          parseErr instanceof Error
            ? `Failed to parse Git output: ${parseErr.message}`
            : 'Failed to parse Git output',
      };
      data = null;
    }
  }

  return {
    kind: 'git-result',
    requestId,
    operation,
    workingDirectory,
    workspaceId,
    exitCode,
    stdout: processResult.stdout,
    stderr: redactRemoteUrl(processResult.stderr),
    stdoutTruncated: processResult.stdoutTruncated,
    stderrTruncated: processResult.stderrTruncated,
    outputSizeBytes: processResult.outputSizeBytes,
    startedAt: processResult.startedAt,
    completedAt: processResult.completedAt,
    executionMs: processResult.executionMs,
    cancelled: processResult.killed,
    timedOut: processResult.timedOut,
    error,
    data,
  };
}

/**
 * Controlled Git executable adapter for read-only inspection operations.
 *
 * Executes Git with `shell: false`, a controlled working directory, a
 * sanitized environment, AbortSignal cancellation, bounded output, and
 * structured exit results. Only allowlisted read-only operations are
 * supported; mutating operations are not represented.
 */
export class GitAdapter {
  private readonly gitExecutable: string;
  private readonly trustedGitExecutable: string | undefined;
  private readonly resolveExecutableFn: typeof resolveExecutable;
  private readonly workspaceBoundaryValidator: WorkspaceBoundaryValidator;
  private readonly limits: GitExecutionLimits;
  private readonly spawnFn: SpawnFunction;
  private readonly platform: 'win32' | 'posix';
  private readonly logger: Logger;
  private readonly killTree: KillProcessTreeFunction | undefined;
  private readonly terminationGraceMs: number;

  constructor(options: GitAdapterOptions) {
    this.gitExecutable = options.gitExecutable ?? 'git';
    this.trustedGitExecutable = options.trustedGitExecutable;
    this.resolveExecutableFn = options.resolveExecutableFn ?? resolveExecutable;
    this.workspaceBoundaryValidator = options.workspaceBoundaryValidator;
    this.limits = {
      maxOutputBytes: DEFAULT_GIT_EXECUTION_LIMITS.maxOutputBytes,
      maxExecutionMs: DEFAULT_GIT_EXECUTION_LIMITS.maxExecutionMs,
      ...options.limits,
    };
    this.spawnFn = options.spawnFn ?? spawn;
    this.platform =
      options.platform ??
      (typeof process !== 'undefined' && process.platform === 'win32' ? 'win32' : 'posix');
    this.logger = options.logger ?? (console as unknown as Logger);
    this.killTree = options.killTree;
    this.terminationGraceMs = options.terminationGraceMs ?? 5_000;
  }

  /**
   * Resolves and validates the Git executable before spawning.
   *
   * Re-resolves on every call (no caching), using the existing
   * `resolveExecutable` infrastructure which performs filesystem-based
   * PATH/PATHEXT resolution. Bare names are searched through PATH; on
   * Windows only `.exe`/`.com` are tried by default (`.cmd`/`.bat` are
   * excluded to remain compatible with `shell: false`).
   *
   * @param workingDirectory - The working directory for resolving relative
   *        executable paths.
   * @returns The resolved absolute executable path.
   * @throws GitError with code GIT_UNAVAILABLE when resolution fails.
   */
  private async resolveGitExecutable(workingDirectory: string): Promise<string> {
    // Fail closed when no independently trusted Git executable is configured.
    if (!this.trustedGitExecutable) {
      throw createGitError(
        GitErrorCode.GIT_UNAVAILABLE,
        'No trusted Git executable configured'
      );
    }

    let result: ExecutableResolutionResult | undefined;
    try {
      result = await this.resolveExecutableFn(this.gitExecutable, {
        platform: this.platform,
        cwd: workingDirectory,
      });
    } catch (error) {
      throw createGitError(
        GitErrorCode.GIT_UNAVAILABLE,
        `Git executable resolution failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    if (result === undefined || result.kind === 'rejected' || !result.executable) {
      throw createGitError(
        GitErrorCode.GIT_UNAVAILABLE,
        `Git executable is not available or could not be resolved: ${result?.reason ?? 'unknown reason'}`
      );
    }

    const identity = result.executable;

    // Verify the resolved executable matches the independently trusted path.
    // The policy is never seeded from the resolution result — that would be
    // self-authorizing. Trust comes only from the constructor-supplied path.
    if (identity.resolvedPath !== this.trustedGitExecutable) {
      throw createGitError(
        GitErrorCode.GIT_UNAVAILABLE,
        `Resolved Git executable does not match trusted path: ${identity.resolvedPath}`
      );
    }

    // TOCTOU protection: re-resolve immediately before spawn and verify the
    // re-resolved path still matches the trusted identity. If PATH changed
    // between the two resolutions, the executable is rejected.
    const trustedIdentity: ResolvedExecutable = {
      resolvedPath: this.trustedGitExecutable,
      displayName: this.gitExecutable,
      platform: this.platform,
    };
    const policy = new DefaultExecutablePolicy(this.platform, [trustedIdentity]);
    const resolver: ExecutableResolver = {
      resolve: (executable: string, cwd: string) =>
        this.resolveExecutableFn(executable, { platform: this.platform, cwd }),
    };
    const check = await checkExecutablePermission(
      resolver,
      policy,
      this.gitExecutable,
      workingDirectory
    );

    if (!check.permitted) {
      throw createGitError(
        GitErrorCode.GIT_UNAVAILABLE,
        `Git executable failed policy check: ${check.reason ?? 'unknown reason'}`
      );
    }

    return identity.resolvedPath;
  }

  /**
   * Executes a validated Git inspection request and returns a structured
   * GitResult. The request must have been validated by validateGitRequest;
   * this adapter does not re-validate (validation is a separate concern).
   *
   * @param validatedRequest - A validated Git request.
   * @param signal - AbortSignal for cancellation.
   * @returns A GitResult with parsed data (or error details on failure).
   */
  async execute(validatedRequest: ValidatedGitRequest, signal: AbortSignal): Promise<GitResult> {
    const request = validatedRequest.request;

    // Enforce workspace boundary containment as defense-in-depth. The
    // validator is required at construction so it cannot be omitted.
    try {
      await this.workspaceBoundaryValidator.validate(
        request.workingDirectory,
        request.workspaceId
      );
    } catch (error) {
      if (isGitError(error)) {
        return this.gitErrorResult(request, error.code, error.message);
      }
      return this.gitErrorResult(
        request,
        GitErrorCode.GIT_WORKSPACE_VIOLATION,
        `Working directory is not authorized: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    // Resolve and validate the Git executable before spawning. Fail closed
    // with GIT_UNAVAILABLE if the executable cannot be resolved.
    let resolvedExecutable: string;
    try {
      resolvedExecutable = await this.resolveGitExecutable(request.workingDirectory);
    } catch (error) {
      return this.gitUnavailableResult(
        request,
        error instanceof Error ? error.message : String(error)
      );
    }

    const args = buildGitArgs(validatedRequest);
    const fullArgs = ['--no-pager', ...args];
    const env = buildGitEnvironment(this.platform);

    this.logger.debug('Executing Git inspection', {
      operation: request.operation,
      workingDirectory: request.workingDirectory,
      workspaceId: request.workspaceId,
    });

    try {
      const { result } = await spawnControlledProcess(
        resolvedExecutable,
        fullArgs,
        {
          cwd: request.workingDirectory,
          env,
          signal,
          maxOutputBytes: this.limits.maxOutputBytes,
          maxExecutionMs: this.limits.maxExecutionMs,
          terminationGraceMs: this.terminationGraceMs,
          ...(this.killTree !== undefined ? { killTree: this.killTree } : {}),
          windowsHide: true,
        },
        this.spawnFn
      );

      return buildGitResult(validatedRequest, result);
    } catch (error) {
      // Spawn-level failures (e.g. ENOENT for missing Git executable).
      const spawnError = error as Error;
      const redactedMessage = redactRemoteUrl(spawnError.message);

      if (isGitUnavailableError(spawnError)) {
        return {
          kind: 'git-result',
          requestId: request.requestId,
          operation: request.operation,
          workingDirectory: request.workingDirectory,
          workspaceId: request.workspaceId,
          exitCode: null,
          stdout: '',
          stderr: redactedMessage,
          stdoutTruncated: false,
          stderrTruncated: false,
          outputSizeBytes: 0,
          startedAt: null,
          completedAt: null,
          executionMs: null,
          cancelled: false,
          timedOut: false,
          error: {
            code: GitErrorCode.GIT_UNAVAILABLE,
            message: 'Git executable is not available or could not be spawned',
          },
          data: null,
        };
      }

      return {
        kind: 'git-result',
        requestId: request.requestId,
        operation: request.operation,
        workingDirectory: request.workingDirectory,
        workspaceId: request.workspaceId,
        exitCode: null,
        stdout: '',
        stderr: redactedMessage,
        stdoutTruncated: false,
        stderrTruncated: false,
        outputSizeBytes: 0,
        startedAt: null,
        completedAt: null,
        executionMs: null,
        cancelled: false,
        timedOut: false,
        error: {
          code: GitErrorCode.GIT_OPERATION_FAILED,
          message: redactedMessage,
        },
        data: null,
      };
    }
  }

  /**
   * Executes a branch inspection, which requires two Git calls:
   *   1. `git symbolic-ref --quiet --short HEAD` — current branch (may fail on detached HEAD)
   *   2. `git branch --list --format=%(refname:short)` — all branch names
   *
   * Results are combined into a single GitBranchData.
   */
  async executeBranch(
    validatedRequest: ValidatedGitRequest,
    signal: AbortSignal
  ): Promise<GitResult> {
    const request = validatedRequest.request;
    if (request.operation !== 'branch') {
      throw createGitError(
        GitErrorCode.GIT_INVALID_REQUEST,
        'executeBranch requires a branch operation',
        { operation: request.operation, requestId: request.requestId }
      );
    }

    // Enforce workspace boundary containment before any Git spawn.
    try {
      await this.workspaceBoundaryValidator.validate(
        request.workingDirectory,
        request.workspaceId
      );
    } catch (error) {
      if (isGitError(error)) {
        return this.gitErrorResult(request, error.code, error.message);
      }
      return this.gitErrorResult(
        request,
        GitErrorCode.GIT_WORKSPACE_VIOLATION,
        `Working directory is not authorized: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    // Resolve and validate the Git executable before spawning. Fail closed
    // with GIT_UNAVAILABLE if the executable cannot be resolved.
    let resolvedExecutable: string;
    try {
      resolvedExecutable = await this.resolveGitExecutable(request.workingDirectory);
    } catch (error) {
      return this.gitUnavailableResult(
        request,
        error instanceof Error ? error.message : String(error)
      );
    }

    const env = buildGitEnvironment(this.platform);

    // Call 1: current branch via symbolic-ref.
    let currentBranchOutput = '';
    let currentBranchExitCode: number | null = null;
    let currentBranchError: Error | null = null;

    try {
      const { result } = await spawnControlledProcess(
        resolvedExecutable,
        ['--no-pager', 'symbolic-ref', '--quiet', '--short', 'HEAD'],
        {
          cwd: request.workingDirectory,
          env,
          signal,
          maxOutputBytes: this.limits.maxOutputBytes,
          maxExecutionMs: this.limits.maxExecutionMs,
          terminationGraceMs: this.terminationGraceMs,
          ...(this.killTree !== undefined ? { killTree: this.killTree } : {}),
          windowsHide: true,
        },
        this.spawnFn
      );
      currentBranchOutput = result.stdout;
      currentBranchExitCode = result.exitCode;
    } catch (error) {
      currentBranchError = error as Error;
      // symbolic-ref failing is expected on detached HEAD; not an adapter error.
    }

    // Call 2: branch listing.
    let branchListOutput = '';
    let branchListError: Error | null = null;

    try {
      const { result } = await spawnControlledProcess(
        resolvedExecutable,
        ['--no-pager', 'branch', '--list', '--format=%(refname:short)'],
        {
          cwd: request.workingDirectory,
          env,
          signal,
          maxOutputBytes: this.limits.maxOutputBytes,
          maxExecutionMs: this.limits.maxExecutionMs,
          terminationGraceMs: this.terminationGraceMs,
          ...(this.killTree !== undefined ? { killTree: this.killTree } : {}),
          windowsHide: true,
        },
        this.spawnFn
      );
      branchListOutput = result.stdout;
    } catch (error) {
      branchListError = error as Error;
    }

    // If either call failed due to Git being unavailable, report that.
    if (currentBranchError !== null && isGitUnavailableError(currentBranchError)) {
      return this.gitUnavailableResult(request, currentBranchError.message);
    }
    if (branchListError !== null && isGitUnavailableError(branchListError)) {
      return this.gitUnavailableResult(request, branchListError.message);
    }

    // If not a repository, report that.
    if (
      currentBranchExitCode === 128 &&
      isNotARepositoryError(currentBranchExitCode, currentBranchError?.message ?? '')
    ) {
      return this.notARepositoryResult(request);
    }

    const data = buildBranchData(
      currentBranchOutput,
      currentBranchExitCode,
      branchListOutput,
      false
    );

    return {
      kind: 'git-result',
      requestId: request.requestId,
      operation: request.operation,
      workingDirectory: request.workingDirectory,
      workspaceId: request.workspaceId,
      exitCode: 0,
      stdout: branchListOutput,
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      outputSizeBytes: Buffer.byteLength(branchListOutput, 'utf8'),
      startedAt: null,
      completedAt: null,
      executionMs: null,
      cancelled: false,
      timedOut: false,
      error: null,
      data,
    };
  }

  private gitUnavailableResult(request: GitRequest, message: string): GitResult {
    return {
      kind: 'git-result',
      requestId: request.requestId,
      operation: request.operation,
      workingDirectory: request.workingDirectory,
      workspaceId: request.workspaceId,
      exitCode: null,
      stdout: '',
      stderr: redactRemoteUrl(message),
      stdoutTruncated: false,
      stderrTruncated: false,
      outputSizeBytes: 0,
      startedAt: null,
      completedAt: null,
      executionMs: null,
      cancelled: false,
      timedOut: false,
      error: {
        code: GitErrorCode.GIT_UNAVAILABLE,
        message: redactRemoteUrl(message),
      },
      data: null,
    };
  }

  private gitErrorResult(
    request: GitRequest,
    code: GitErrorCode,
    message: string
  ): GitResult {
    return {
      kind: 'git-result',
      requestId: request.requestId,
      operation: request.operation,
      workingDirectory: request.workingDirectory,
      workspaceId: request.workspaceId,
      exitCode: null,
      stdout: '',
      stderr: message,
      stdoutTruncated: false,
      stderrTruncated: false,
      outputSizeBytes: 0,
      startedAt: null,
      completedAt: null,
      executionMs: null,
      cancelled: false,
      timedOut: false,
      error: {
        code,
        message,
      },
      data: null,
    };
  }

  private notARepositoryResult(request: GitRequest): GitResult {
    return {
      kind: 'git-result',
      requestId: request.requestId,
      operation: request.operation,
      workingDirectory: request.workingDirectory,
      workspaceId: request.workspaceId,
      exitCode: 128,
      stdout: '',
      stderr: 'Not a Git repository',
      stdoutTruncated: false,
      stderrTruncated: false,
      outputSizeBytes: 0,
      startedAt: null,
      completedAt: null,
      executionMs: null,
      cancelled: false,
      timedOut: false,
      error: {
        code: GitErrorCode.GIT_NOT_A_REPOSITORY,
        message:
          'Not a Git repository: no .git directory found in the working directory or any parent',
      },
      data: null,
    };
  }
}
