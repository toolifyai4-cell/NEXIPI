/**
 * Phase 12 Stage B — Git execution domain errors.
 *
 * Typed errors for Git inspection. Reuses EngineError from @nexipi/core,
 * which sanitizes error context and never serializes raw messages, causes,
 * stacks, or secrets.
 *
 * Error codes cover invalid requests, unavailable Git, non-repository
 * directories, operation failures, parse failures, output truncation,
 * unsupported operations, cancellation, timeout, and workspace violations.
 */

import { EngineError } from '@nexipi/core';

export enum GitErrorCode {
  GIT_INVALID_REQUEST = 'GIT_INVALID_REQUEST',
  GIT_NOT_A_REPOSITORY = 'GIT_NOT_A_REPOSITORY',
  GIT_UNAVAILABLE = 'GIT_UNAVAILABLE',
  GIT_OPERATION_FAILED = 'GIT_OPERATION_FAILED',
  GIT_PARSE_FAILED = 'GIT_PARSE_FAILED',
  GIT_OUTPUT_TRUNCATED = 'GIT_OUTPUT_TRUNCATED',
  GIT_UNSUPPORTED_OPERATION = 'GIT_UNSUPPORTED_OPERATION',
  GIT_CANCELLED = 'GIT_CANCELLED',
  GIT_TIMEOUT = 'GIT_TIMEOUT',
  GIT_WORKSPACE_VIOLATION = 'GIT_WORKSPACE_VIOLATION',
}

export interface GitErrorOptions {
  readonly requestId?: string | undefined;
  readonly operation?: string | undefined;
  readonly cause?: Error | undefined;
  readonly context?: Record<string, unknown> | undefined;
  readonly retryable?: boolean | undefined;
}

export class GitError extends EngineError<GitErrorCode> {
  public readonly requestId: string | undefined;
  public readonly operation: string | undefined;
  public readonly retryable: boolean;

  constructor(code: GitErrorCode, message: string, options: GitErrorOptions = {}) {
    super(code, message, {
      cause: options.cause,
      context: options.context,
    });
    Object.setPrototypeOf(this, GitError.prototype);
    this.name = 'GitError';
    this.requestId = options.requestId ?? undefined;
    this.operation = options.operation ?? undefined;
    this.retryable = options.retryable ?? false;
  }

  override toJSON(): Record<string, unknown> {
    return {
      name: 'GitError',
      code: this.code,
      requestId: this.requestId,
      operation: this.operation,
      retryable: this.retryable,
    };
  }
}

export function createGitError(
  code: GitErrorCode,
  message: string,
  options: GitErrorOptions = {}
): GitError {
  return new GitError(code, message, options);
}

export function isGitError(error: unknown): error is GitError {
  return error instanceof GitError;
}

export function isGitErrorCode(error: unknown, code: GitErrorCode): error is GitError {
  return isGitError(error) && error.code === code;
}
