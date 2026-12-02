/**
 * Phase 12 Stage B — Git request validation.
 *
 * Pure, platform-independent structural validation of Git inspection requests.
 * No child_process, no VS Code, no shell spawning, no host filesystem access.
 *
 * Validation is structural and deterministic:
 *   - Operation must be an allowlisted read-only operation.
 *   - Workspace ID: non-empty string.
 *   - Working directory: absolute, normalized, within length, no null bytes,
 *     no path traversal components.
 *   - Workspace boundary: optional injected validator enforces lexical
 *     containment within the registered workspace folder.
 *   - Operation-specific options: bounded sizes, allowlisted values only.
 *   - No arbitrary subcommands, option injection, or model-controlled
 *     executable paths.
 *
 * With `shell: false` process spawning, shell metacharacters in individual
 * values are not shell syntax and are not rejected on that basis alone.
 * Instead, typed parameters and allowlisted operation construction ensure
 * values cannot become unintended Git options or commands.
 */

import type { GitRequest, GitValidationLimits, ValidatedGitRequest } from './git-contracts.js';
import { DEFAULT_GIT_VALIDATION_LIMITS } from './git-contracts.js';
import type { WorkspaceBoundaryValidator } from './command-validation.js';
import { GitErrorCode, createGitError, isGitError } from './git-errors.js';

const NULL_BYTE = '\0';

function isAbsolutePath(value: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)) {
    return true;
  }
  return value.startsWith('/');
}

/**
 * Normalizes a path by resolving `.` and `..` segments and collapsing
 * duplicate separators. This is a local implementation to avoid importing
 * from @nexipi/workspace (which is not a type-reference dependency of
 * @nexipi/models).
 */
function normalizePathLocal(value: string): string {
  const isAbsolute = value.startsWith('/');
  const cleaned = value.replace(/\\/g, '/').replace(/\/+/g, '/');
  const parts = cleaned.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      if (resolved.length > 0) {
        resolved.pop();
      }
      continue;
    }
    resolved.push(part);
  }
  let out = resolved.join('/');
  if (out.length === 0) {
    out = isAbsolute ? '/' : '';
  }
  return (isAbsolute ? '/' : '') + out.replace(/\/+$/, '');
}

function containsNullByte(value: string): boolean {
  return value.includes(NULL_BYTE);
}

function hasTraversalComponent(pathValue: string): boolean {
  const segments = pathValue.split(/[/\\]/);
  return segments.includes('..');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0
  );
}

function isValidOperation(operation: string): operation is GitRequest['operation'] {
  return (
    operation === 'root' ||
    operation === 'status' ||
    operation === 'branch' ||
    operation === 'diff' ||
    operation === 'log' ||
    operation === 'remote'
  );
}

function validatePathspecs(
  pathspecs: readonly string[] | undefined,
  limits: GitValidationLimits
): readonly string[] {
  if (pathspecs === undefined) {
    return [];
  }

  if (!Array.isArray(pathspecs)) {
    throw createGitError(
      GitErrorCode.GIT_INVALID_REQUEST,
      'Pathspecs must be an array when provided'
    );
  }

  if (pathspecs.length > limits.maxPathspecCount) {
    throw createGitError(
      GitErrorCode.GIT_INVALID_REQUEST,
      `Too many pathspecs (maximum ${limits.maxPathspecCount})`
    );
  }

  const validated: string[] = [];
  for (const pathspec of pathspecs) {
    if (typeof pathspec !== 'string' || pathspec.length === 0) {
      throw createGitError(
        GitErrorCode.GIT_INVALID_REQUEST,
        'Each pathspec must be a non-empty string'
      );
    }
    if (pathspec.trim().length === 0) {
      throw createGitError(
        GitErrorCode.GIT_INVALID_REQUEST,
        'Pathspec must not be whitespace only'
      );
    }
    if (pathspec.length > limits.maxPathspecLength) {
      throw createGitError(
        GitErrorCode.GIT_INVALID_REQUEST,
        `Pathspec exceeds ${limits.maxPathspecLength} characters`
      );
    }
    if (containsNullByte(pathspec)) {
      throw createGitError(
        GitErrorCode.GIT_INVALID_REQUEST,
        'Pathspecs must not contain null bytes'
      );
    }
    if (hasTraversalComponent(pathspec)) {
      throw createGitError(
        GitErrorCode.GIT_INVALID_REQUEST,
        'Pathspecs must not contain path traversal components'
      );
    }
    // A leading '-' would be interpreted as a Git option. Reject to prevent
    // option injection through pathspec values. The adapter separates pathspecs
    // with '--', but defense in depth rejects leading dashes here.
    if (pathspec.startsWith('-')) {
      throw createGitError(
        GitErrorCode.GIT_INVALID_REQUEST,
        `Pathspec must not start with '-': ${pathspec}`
      );
    }
    validated.push(pathspec);
  }

  return validated;
}

function validateLogMaxCount(maxCount: unknown, limits: GitValidationLimits): number {
  if (!isPositiveInteger(maxCount)) {
    throw createGitError(GitErrorCode.GIT_INVALID_REQUEST, 'maxCount must be a positive integer');
  }
  if (maxCount > limits.maxLogCount) {
    throw createGitError(
      GitErrorCode.GIT_INVALID_REQUEST,
      `maxCount exceeds ${limits.maxLogCount}`
    );
  }
  return maxCount;
}

function validateWorkingDirectory(workingDirectory: unknown, limits: GitValidationLimits): string {
  if (!isNonEmptyString(workingDirectory)) {
    throw createGitError(GitErrorCode.GIT_INVALID_REQUEST, 'Working directory is required');
  }
  if (workingDirectory.length > limits.maxWorkingDirectoryLength) {
    throw createGitError(
      GitErrorCode.GIT_INVALID_REQUEST,
      `Working directory exceeds ${limits.maxWorkingDirectoryLength} characters`
    );
  }
  if (containsNullByte(workingDirectory)) {
    throw createGitError(
      GitErrorCode.GIT_INVALID_REQUEST,
      'Working directory must not contain null bytes'
    );
  }
  if (!isAbsolutePath(workingDirectory)) {
    throw createGitError(
      GitErrorCode.GIT_INVALID_REQUEST,
      'Working directory must be an absolute path'
    );
  }
  if (hasTraversalComponent(workingDirectory)) {
    throw createGitError(
      GitErrorCode.GIT_INVALID_REQUEST,
      'Working directory must not contain path traversal components'
    );
  }
  return normalizePathLocal(workingDirectory);
}

function validateWorkspaceId(workspaceId: unknown): string {
  if (!isNonEmptyString(workspaceId)) {
    throw createGitError(GitErrorCode.GIT_INVALID_REQUEST, 'Workspace identity is required');
  }
  return workspaceId;
}

/**
 * Validates a Git request structurally and (optionally) against the workspace
 * boundary.
 *
 * @param input - The Git request to validate.
 * @param limits - Validation limits. Defaults to DEFAULT_GIT_VALIDATION_LIMITS.
 * @param boundaryValidator - Optional workspace boundary validator.
 * @returns The validated Git request wrapped in ValidatedGitRequest.
 * @throws GitError when the request is invalid.
 */
export async function validateGitRequest(
  input: GitRequest,
  limits: Partial<GitValidationLimits> = {},
  boundaryValidator?: WorkspaceBoundaryValidator
): Promise<ValidatedGitRequest> {
  const merged: GitValidationLimits = {
    ...DEFAULT_GIT_VALIDATION_LIMITS,
    ...limits,
  };

  if (input.kind !== 'git-request') {
    throw createGitError(GitErrorCode.GIT_INVALID_REQUEST, 'Request must be a git-request');
  }

  if (!isValidOperation(input.operation)) {
    throw createGitError(
      GitErrorCode.GIT_UNSUPPORTED_OPERATION,
      `Unsupported Git operation: ${String(input.operation)}`,
      { operation: input.operation }
    );
  }

  const workspaceId = validateWorkspaceId(input.workspaceId);
  const workingDirectory = validateWorkingDirectory(input.workingDirectory, merged);

  // Workspace boundary containment (optional, injected).
  if (boundaryValidator !== undefined) {
    try {
      await boundaryValidator.validate(workingDirectory, workspaceId);
    } catch (error) {
      if (isGitError(error)) {
        throw error;
      }
      throw createGitError(
        GitErrorCode.GIT_WORKSPACE_VIOLATION,
        `Working directory is not authorized: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { requestId: input.requestId }
      );
    }
  }

  // Operation-specific validation.
  let options: GitRequest['options'];
  switch (input.operation) {
    case 'status': {
      options = {
        kind: 'status',
        pathspec: validatePathspecs(
          (input.options as { readonly pathspec?: readonly string[] })?.pathspec,
          merged
        ),
      };
      break;
    }
    case 'diff': {
      const raw = input.options as {
        readonly staged?: boolean;
        readonly pathspec?: readonly string[];
      };
      options = {
        kind: 'diff',
        staged: raw.staged === true,
        pathspec: validatePathspecs(raw.pathspec, merged),
      };
      break;
    }
    case 'log': {
      const raw = input.options as {
        readonly maxCount: unknown;
        readonly pathspec?: readonly string[];
      };
      options = {
        kind: 'log',
        maxCount: validateLogMaxCount(raw.maxCount, merged),
        pathspec: validatePathspecs(raw.pathspec, merged),
      };
      break;
    }
    case 'branch': {
      options = {
        kind: 'branch',
        verbose: (input.options as { readonly verbose?: boolean }).verbose === true,
      };
      break;
    }
    case 'remote': {
      options = {
        kind: 'remote',
        verbose: (input.options as { readonly verbose?: boolean }).verbose === true,
      };
      break;
    }
    case 'root': {
      options = { kind: 'root' };
      break;
    }
  }

  return {
    kind: 'validated-git-request',
    request: {
      kind: 'git-request',
      requestId: input.requestId,
      operation: input.operation,
      workingDirectory,
      workspaceId,
      options,
      proposedAt: input.proposedAt,
    },
  };
}
