/**
 * Phase 12 Stage C — Git inspection tool definition wiring tests.
 *
 * Covers registration/wiring of the Stage B `GitAdapter` into the production
 * tool architecture (`ToolRegistry` + `ToolExecutor`), security boundaries
 * (trusted executable never supplied by input, workspace boundary enforced,
 * permission denial, Stage B validation intact). The `GitAdapter` itself is
 * mocked; its execution controls are covered by the Stage B adapter tests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockExecute = vi.fn(async () => ({
  kind: 'git-result' as const,
  operation: 'status' as const,
  data: null,
}));
vi.mock('../git-adapter.js', () => ({
  GitAdapter: vi.fn().mockImplementation(() => ({ execute: mockExecute })),
}));

import { createGitInspectToolDefinition, type GitInspectToolDependencies } from '../git-tool-definition.js';
import { GitErrorCode } from '../git-errors.js';
import type { GitRequest } from '../git-contracts.js';
import type { WorkspaceBoundaryValidator } from '../command-validation.js';
import type { ToolExecutionContext } from '../../types.js';
import { GitPermissionPolicy } from '../git-permission-policy.js';
import type { Logger } from '@nexipi/core';
import type { GitAuthorizationBinding, GitAuthorizationCapability, TrustedGitAuthorizationVerifier } from '../git-authorization.js';
import { GitAdapter } from '../git-adapter.js';
import { computeGitContentHash } from '../git-authorization.js';

const trustedGitExecutable = '/usr/bin/git';
const mockBoundaryValidator: WorkspaceBoundaryValidator = {
  validate: vi.fn(async () => undefined),
};

const baseDeps: GitInspectToolDependencies = {
  trustedGitExecutable,
  workspaceBoundaryValidator: mockBoundaryValidator,
};

function makeRequest(overrides: Partial<GitRequest> = {}): GitRequest {
  return {
    kind: 'git-request',
    requestId: 'req-1',
    operation: 'status',
    workingDirectory: '/workspace/repo',
    workspaceId: 'ws-1',
    options: {},
    proposedAt: Date.now(),
    ...overrides,
  } as GitRequest;
}

const logger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const context: ToolExecutionContext = {
  signal: new AbortController().signal,
  workspaceId: 'ws-1',
  logger,
};

describe('createGitInspectToolDefinition registration shape', () => {
  it('produces a read-only ToolDefinition named git_inspect', () => {
    const def = createGitInspectToolDefinition(baseDeps);
    expect(def.name).toBe('git_inspect');
    expect(def.metadata.readOnly).toBe(true);
    expect(def.metadata.destructive).toBe(false);
    expect(def.metadata.capabilities).toEqual(['read']);
    expect(def.metadata.requiresWorkspace).toBe(true);
    expect(def.metadata.idempotent).toBe(true);
    expect(typeof def.execute).toBe('function');
    expect(def.inputSchema).toBeDefined();
  });

  it('input schema declares no executable or trusted configuration field', () => {
    const def = createGitInspectToolDefinition(baseDeps);
    const shape = (def.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    const keys = Object.keys(shape);
    expect(keys).not.toContain('gitExecutable');
    expect(keys).not.toContain('trustedGitExecutable');
    expect(keys).not.toContain('executable');
    expect(keys).not.toContain('workspaceBoundaryValidator');
  });

  it('input schema allowlists only read-only operations', () => {
    const def = createGitInspectToolDefinition(baseDeps);
    const valid = def.inputSchema.safeParse(
      makeRequest({ operation: 'status', options: { kind: 'status' } })
    );
    expect(valid.success).toBe(true);
    const mutating = def.inputSchema.safeParse(
      makeRequest({ operation: 'commit' as never })
    );
    expect(mutating.success).toBe(false);
  });

  it('input schema declares no trusted authorization field (host-controlled only)', () => {
    const def = createGitInspectToolDefinition(baseDeps);
    const shape = (def.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    const keys = Object.keys(shape);
    expect(keys).not.toContain('trustedGitAuthorization');
  });
});

describe('host-controlled trusted authorization flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBoundaryValidator.validate.mockReset();
    mockBoundaryValidator.validate.mockResolvedValue(undefined);
  });

  const binding: GitAuthorizationBinding = {
    operation: 'remote',
    options: { kind: 'remote', verbose: false },
    workingDirectory: '/workspace/repo',
    workspaceId: 'ws-1',
    trustedGitExecutable: '/usr/bin/git',
    contentHash: computeGitContentHash({
      operation: 'remote',
      options: { kind: 'remote', verbose: false },
      workingDirectory: '/workspace/repo',
      workspaceId: 'ws-1',
      trustedGitExecutable: '/usr/bin/git',
    }),
  };

  function makeAuthorizingDef(
    authorizeGit: (binding: GitAuthorizationBinding) => Promise<GitAuthorizationCapability | null>,
    verifier: { verify: ReturnType<typeof vi.fn> }
  ) {
    return createGitInspectToolDefinition({
      ...baseDeps,
      trustedGitAuthorizationVerifier: verifier as TrustedGitAuthorizationVerifier,
      authorizeGit,
    });
  }

  const request = makeRequest({ operation: 'remote', options: { kind: 'remote' } });

  it('denies when no authorizer is configured', async () => {
    const def = createGitInspectToolDefinition(baseDeps);
    await expect(def.execute(request, context)).rejects.toMatchObject({
      code: 'TOOL_PERMISSION_DENIED',
    });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('denies when authorizer returns null (rejection / dismissal / unavailable)', async () => {
    const def = makeAuthorizingDef(
      async () => null,
      { verify: vi.fn(async () => true) }
    );
    await expect(def.execute(request, context)).rejects.toMatchObject({
      code: 'TOOL_PERMISSION_DENIED',
    });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('denies when no verifier is configured even if authorizer returns a capability', async () => {
    const def = createGitInspectToolDefinition({
      ...baseDeps,
      authorizeGit: async () => ({
        kind: 'git-authorization-capability',
        capabilityId: 'cap-1',
        boundContentHash: binding.contentHash,
      }),
    });
    await expect(def.execute(request, context)).rejects.toMatchObject({
      code: 'TOOL_PERMISSION_DENIED',
    });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('denies when verifier rejects the capability', async () => {
    const def = makeAuthorizingDef(
      async () => ({
        kind: 'git-authorization-capability',
        capabilityId: 'cap-1',
        boundContentHash: binding.contentHash,
      }),
      { verify: vi.fn(async () => false) }
    );
    await expect(def.execute(request, context)).rejects.toMatchObject({
      code: 'TOOL_PERMISSION_DENIED',
    });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('passes the exact binding to the authorizer and verifier, then executes', async () => {
    const verify = vi.fn(async () => true);
    const authorizeGit = vi.fn(async (b: GitAuthorizationBinding) => ({
      kind: 'git-authorization-capability',
      capabilityId: 'cap-1',
      boundContentHash: b.contentHash,
    }));
    const def = makeAuthorizingDef(authorizeGit, { verify });

    const result = await def.execute(request, context);

    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ kind: 'git-result', operation: 'status', data: null });
    expect(authorizeGit).toHaveBeenCalledTimes(1);
    expect(authorizeGit.mock.calls[0]![0]).toMatchObject({
      operation: 'remote',
      workingDirectory: '/workspace/repo',
      workspaceId: 'ws-1',
      trustedGitExecutable: '/usr/bin/git',
      contentHash: binding.contentHash,
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0]![0].capabilityId).toBe('cap-1');
    expect(verify.mock.calls[0]![1]).toMatchObject(binding);
  });

  it('does not call the adapter when the authorizer rejects', async () => {
    const def = makeAuthorizingDef(
      async () => null,
      { verify: vi.fn(async () => true) }
    );
    await expect(def.execute(request, context)).rejects.toMatchObject({
      code: 'TOOL_PERMISSION_DENIED',
    });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('GitAdapter is constructed with host-controlled trusted executable and boundary validator', async () => {
    vi.clearAllMocks();
    const def = createGitInspectToolDefinition(baseDeps);
    await def.execute(makeRequest(), context);
    expect(GitAdapter).toHaveBeenCalledTimes(1);
    const callArgs = (GitAdapter as { mock: { calls: [Record<string, unknown>][] } }).mock.calls[0]![0];
    expect(callArgs).toMatchObject({
      trustedGitExecutable,
      workspaceBoundaryValidator: mockBoundaryValidator,
    });
    expect(callArgs).not.toHaveProperty('gitExecutable');
  });
});

describe('execute enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBoundaryValidator.validate.mockReset();
    mockBoundaryValidator.validate.mockResolvedValue(undefined);
  });

  it('executes a valid low-risk request through the adapter with the signal', async () => {
    const def = createGitInspectToolDefinition(baseDeps);
    const request = makeRequest({ operation: 'status', options: { kind: 'status' } });
    const result = await def.execute(request, context);

    expect(mockBoundaryValidator.validate).toHaveBeenCalledWith(
      '/workspace/repo',
      'ws-1'
    );
    expect(mockExecute).toHaveBeenCalledTimes(1);
    const [validated, signal] = mockExecute.mock.calls[0]!;
    expect((validated as { request: { operation: string } }).request.operation).toBe(
      'status'
    );
    expect(signal).toBe(context.signal);
    expect(result).toEqual({ kind: 'git-result', operation: 'status', data: null });
  });

  it('denies a medium-risk remote operation when allowedRisk is low', async () => {
    const def = createGitInspectToolDefinition({
      ...baseDeps,
      gitPermissionPolicy: new GitPermissionPolicy({ allowedRisk: 'low' }),
    });
    await expect(
      def.execute(makeRequest({ operation: 'remote', options: { kind: 'remote' } }), context)
    ).rejects.toMatchObject({
      code: 'TOOL_PERMISSION_DENIED',
    });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('permits remote when allowedRisk is medium', async () => {
    const def = createGitInspectToolDefinition({
      ...baseDeps,
      gitPermissionPolicy: new GitPermissionPolicy({ allowedRisk: 'medium' }),
    });
    const result = await def.execute(
      makeRequest({ operation: 'remote', options: { kind: 'remote' } }),
      context
    );
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('git-result');
  });

  it('rejects unsupported/mutating operations at Stage B validation', async () => {
    const def = createGitInspectToolDefinition(baseDeps);
    const error = await def.execute(
      makeRequest({ operation: 'commit' as never }),
      context
    ).then(
      () => { throw new Error('expected rejection'); },
      (e) => e
    );
    expect(error.code).toBe('TOOL_INVALID_ARGUMENTS');
    expect((error as { context?: { gitErrorCode?: string } }).context?.gitErrorCode).toBe(
      GitErrorCode.GIT_UNSUPPORTED_OPERATION
    );
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('enforces workspace boundary and does not reach the adapter on violation', async () => {
    mockBoundaryValidator.validate.mockRejectedValueOnce(new Error('outside workspace'));
    const def = createGitInspectToolDefinition(baseDeps);
    const error = await def.execute(makeRequest(), context).then(
      () => { throw new Error('expected rejection'); },
      (e) => e
    );
    expect(error.code).toBe('TOOL_PERMISSION_DENIED');
    expect((error as { context?: { gitErrorCode?: string } }).context?.gitErrorCode).toBe(
      GitErrorCode.GIT_WORKSPACE_VIOLATION
    );
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('trustedGitExecutable is constructor-only and supplied to the adapter', async () => {
    const def = createGitInspectToolDefinition(baseDeps);
    expect(GitAdapter).not.toHaveBeenCalled();
    await def.execute(makeRequest(), context);
    expect(GitAdapter).toHaveBeenCalledWith(
      expect.objectContaining({ trustedGitExecutable: '/usr/bin/git' })
    );
  });
});
