/**
 * Phase 12 Stage C — Git inspection tool definition factory.
 *
 * Wires the Stage B `GitAdapter` into NexiPi's production tool architecture
 * (`ToolRegistry` + `ToolExecutor`) by producing a `ToolDefinition` whose
 * execution path enforces Stage B validation, the Git permission policy, and
 * the Stage B execution controls.
 *
 * `trustedGitExecutable` and `workspaceBoundaryValidator` are constructor
 * dependencies supplied by the host. Neither is present in the tool's input
 * schema, so neither can be supplied by the model or by user request data.
 */

import { z } from 'zod';
import { ToolErrorCode, createToolError, type ToolError } from '../errors.js';
import type { ToolDefinition, ToolExecutionContext } from '../types.js';
import type { Logger } from '@nexipi/core';
import type {
  GitAdapterOptions,
  GitExecutionLimits,
  GitRequest,
  ValidatedGitRequest,
} from './git-contracts.js';
import type { WorkspaceBoundaryValidator } from './command-validation.js';
import { validateGitRequest } from './git-validation.js';
import { GitAdapter } from './git-adapter.js';
import { GitPermissionPolicy } from './git-permission-policy.js';
import { GitErrorCode, isGitError, type GitError } from './git-errors.js';

export interface GitInspectToolDependencies {
  /** Independently trusted Git executable path. Host-controlled configuration only. */
  readonly trustedGitExecutable: string;
  /** Git executable name to resolve (default 'git'). Host-controlled. */
  readonly gitExecutable?: string;
  /** Required workspace boundary validator from the host/workspace security layer. */
  readonly workspaceBoundaryValidator: WorkspaceBoundaryValidator;
  readonly limits?: Partial<GitExecutionLimits>;
  readonly logger?: Logger;
  readonly gitPermissionPolicy?: GitPermissionPolicy;
  readonly spawnFn?: GitAdapterOptions['spawnFn'];
  readonly resolveExecutableFn?: GitAdapterOptions['resolveExecutableFn'];
  readonly platform?: GitAdapterOptions['platform'];
}

/**
 * Zod input schema for the `git_inspect` tool. Mirrors `GitRequest` but
 * contains no executable path or any other trusted configuration: all trusted
 * values are constructor-injected above and are never model-supplied.
 */
const GitRequestInputSchema = z.object({
  kind: z.literal('git-request'),
  requestId: z.string().min(1, 'requestId is required'),
  operation: z.enum(['root', 'status', 'branch', 'diff', 'log', 'remote']),
  workingDirectory: z.string().min(1, 'workingDirectory is required'),
  workspaceId: z.string().min(1, 'workspaceId is required'),
  options: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('root') }),
      z.object({ kind: z.literal('status'), pathspec: z.array(z.string()).optional() }),
      z.object({ kind: z.literal('branch'), verbose: z.boolean().optional() }),
      z.object({
        kind: z.literal('diff'),
        staged: z.boolean().optional(),
        pathspec: z.array(z.string()).optional(),
      }),
      z.object({
        kind: z.literal('log'),
        maxCount: z.number().int().positive(),
        pathspec: z.array(z.string()).optional(),
      }),
      z.object({ kind: z.literal('remote'), verbose: z.boolean().optional() }),
    ])
    .optional(),
  proposedAt: z.number().int().nonnegative().optional(),
});

function gitErrorToToolError(error: GitError): ToolError {
  let code: ToolErrorCode;
  switch (error.code) {
    case GitErrorCode.GIT_INVALID_REQUEST:
    case GitErrorCode.GIT_UNSUPPORTED_OPERATION:
      code = ToolErrorCode.TOOL_INVALID_ARGUMENTS;
      break;
    case GitErrorCode.GIT_WORKSPACE_VIOLATION:
      code = ToolErrorCode.TOOL_PERMISSION_DENIED;
      break;
    default:
      code = ToolErrorCode.TOOL_EXECUTION_FAILED;
      break;
  }
  return createToolError(code, error.message, {
    toolName: 'git_inspect',
    cause: error,
    context: {
      requestId: error.requestId,
      operation: error.operation,
      gitErrorCode: error.code,
    },
    retryable: error.retryable,
  });
}

export function createGitInspectToolDefinition(
  deps: GitInspectToolDependencies
): ToolDefinition {
  const policy = deps.gitPermissionPolicy ?? new GitPermissionPolicy();

  return {
    name: 'git_inspect',
    description:
      'Read-only Git inspection (root, status, branch, diff, log, remote). ' +
      'Executes only against a host-trusted Git executable and within the workspace boundary. ' +
      'No mutating Git operations are supported.',
    inputSchema: GitRequestInputSchema,
    metadata: {
      capabilities: ['read'] as const,
      readOnly: true,
      destructive: false,
      requiresWorkspace: true,
      idempotent: true,
      version: '1.0.0',
    },
    execute: async (input: unknown, context: ToolExecutionContext): Promise<unknown> => {
      const request = input as GitRequest;

      // Stage B validation (structural + workspace boundary + option bounds).
      // This runs before any permission or adapter logic and cannot be bypassed
      // by model input. Validation limits use their defaults here; execution
      // limits are supplied to the adapter below.
      let validated: ValidatedGitRequest;
      try {
        validated = await validateGitRequest(
          request,
          {},
          deps.workspaceBoundaryValidator
        );
      } catch (error) {
        if (isGitError(error)) {
          throw gitErrorToToolError(error);
        }
        throw createToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, 'Git request validation failed', {
          toolName: 'git_inspect',
          cause: error instanceof Error ? error : undefined,
        });
      }

      const operation = validated.request.operation;

      // Per-operation risk gate enforced by the Git permission policy. This is
      // in addition to Stage B's operation allowlist and cannot be influenced
      // by model input.
      if (!policy.isOperationPermitted(operation)) {
        throw createToolError(
          ToolErrorCode.TOOL_PERMISSION_DENIED,
          `Git operation '${operation}' is not permitted: its risk (${policy.classify(operation)}) exceeds the allowed threshold (${policy.allowedRisk}).`,
          {
            toolName: 'git_inspect',
            context: {
              operation,
              risk: policy.classify(operation),
              allowedRisk: policy.allowedRisk,
            },
          }
        );
      }

      // Stage B adapter: shell: false, trusted executable, workspace boundary,
      // timeout, cancellation, bounded output, credential redaction.
      // Optional dependencies are only forwarded when defined so that
      // `exactOptionalPropertyTypes` stays satisfied and undefined values are
      // never written to optional properties.
      const adapter = new GitAdapter({
        trustedGitExecutable: deps.trustedGitExecutable,
        workspaceBoundaryValidator: deps.workspaceBoundaryValidator,
        ...(deps.gitExecutable !== undefined ? { gitExecutable: deps.gitExecutable } : {}),
        ...(deps.limits !== undefined ? { limits: deps.limits } : {}),
        ...(deps.spawnFn !== undefined ? { spawnFn: deps.spawnFn } : {}),
        ...(deps.resolveExecutableFn !== undefined
          ? { resolveExecutableFn: deps.resolveExecutableFn }
          : {}),
        ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
        ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
      });

      try {
        return await adapter.execute(validated, context.signal);
      } catch (error) {
        if (isGitError(error)) {
          throw gitErrorToToolError(error);
        }
        throw createToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, 'Git inspection failed', {
          toolName: 'git_inspect',
          cause: error instanceof Error ? error : undefined,
        });
      }
    },
  };
}
