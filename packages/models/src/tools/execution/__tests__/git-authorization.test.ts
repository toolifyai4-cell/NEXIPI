/**
 * Phase 12 Stage D/E — Git trusted authorization integration tests.
 *
 * Covers the trusted authorization gate in `createGitInspectToolDefinition`
 * under the Stage E host-controlled boundary: the model cannot supply a
 * capability; the host constructs one only after a native user decision via
 * `authorizeGit`, and the injected `TrustedGitAuthorizationVerifier`
 * independently verifies and durably consumes it before the adapter runs.
 *
 * The `GitAdapter` is mocked; its execution controls are covered by the
 * Stage B adapter tests. No real processes are spawned. No mutating Git
 * operations are exercised.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockExecute = vi.fn(async (validated: unknown) => ({
  kind: 'git-result' as const,
  operation: (validated as { request?: { operation?: string } })?.request?.operation ?? 'unknown',
  data: null,
}));
vi.mock('../git-adapter.js', () => ({
  GitAdapter: vi.fn().mockImplementation(() => ({ execute: mockExecute })),
}));

import { createGitInspectToolDefinition, type GitInspectToolDependencies } from '../git-tool-definition.js';
import { GitPermissionPolicy } from '../git-permission-policy.js';
import { validateGitRequest } from '../git-validation.js';
import type { GitRequest } from '../git-contracts.js';
import type { WorkspaceBoundaryValidator } from '../command-validation.js';
import type { ToolExecutionContext } from '../../types.js';
import type { Logger } from '@nexipi/core';
import type {
  GitAuthorizationBinding,
  GitAuthorizationCapability,
  TrustedGitAuthorizationVerifier,
} from '../git-authorization.js';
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

function bindingFor(request: GitRequest): GitAuthorizationBinding {
  return {
    operation: request.operation,
    options: request.options,
    workingDirectory: request.workingDirectory,
    workspaceId: request.workspaceId,
    trustedGitExecutable,
    contentHash: computeGitContentHash({
      operation: request.operation,
      options: request.options,
      workingDirectory: request.workingDirectory,
      workspaceId: request.workspaceId,
      trustedGitExecutable,
    }),
  };
}

function makeCapability(binding: GitAuthorizationBinding): GitAuthorizationCapability {
  return {
    kind: 'git-authorization-capability',
    capabilityId: 'cap-1',
    boundContentHash: binding.contentHash,
  };
}

function makeDef(overrides: Partial<GitInspectToolDependencies> = {}) {
  return createGitInspectToolDefinition({ ...baseDeps, ...overrides });
}

describe('createGitInspectToolDefinition trusted authorization (host-controlled)', () => {
  beforeEach(() => {
    mockExecute.mockClear();
    mockBoundaryValidator.validate.mockReset();
    mockBoundaryValidator.validate.mockResolvedValue(undefined);
  });

  describe('read-only operations within risk threshold', () => {
    it('does not require trusted authorization for low-risk operations', async () => {
      const def = makeDef();
      const result = await def.execute(
        makeRequest({ operation: 'status', options: { kind: 'status' } }),
        context
      );
      expect(result).toEqual({ kind: 'git-result', operation: 'status', data: null });
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it('does not require trusted authorization when allowedRisk covers the operation', async () => {
      const def = makeDef({
        gitPermissionPolicy: new GitPermissionPolicy({ allowedRisk: 'medium' }),
      });
      const result = await def.execute(
        makeRequest({ operation: 'remote', options: { kind: 'remote' } }),
        context
      );
      expect(result.kind).toBe('git-result');
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });
  });

  describe('operations requiring trusted authorization', () => {
    const request = makeRequest({ operation: 'remote', options: { kind: 'remote' } });

    it('denies when no authorizer is configured', async () => {
      const def = makeDef();
      await expect(def.execute(request, context)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies when no verifier is configured', async () => {
      const def = makeDef({
        authorizeGit: async () => makeCapability(bindingFor(request)),
      });
      await expect(def.execute(request, context)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies when authorizer returns null (rejection / dismissal / unavailable)', async () => {
      const def = makeDef({
        authorizeGit: async () => null,
        trustedGitAuthorizationVerifier: { verify: vi.fn(async () => true) } as TrustedGitAuthorizationVerifier,
      });
      await expect(def.execute(request, context)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies when verifier rejects the capability', async () => {
      const def = makeDef({
        authorizeGit: async () => makeCapability(bindingFor(request)),
        trustedGitAuthorizationVerifier: { verify: vi.fn(async () => false) } as TrustedGitAuthorizationVerifier,
      });
      await expect(def.execute(request, context)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies a plain-object / forged capability via the verifier kind check', async () => {
      const verify = vi.fn(async () => false);
      const def = makeDef({
        authorizeGit: async () => ({
          kind: 'not-a-capability' as never,
          capabilityId: 'cap-1',
          boundContentHash: '0'.repeat(64),
        } as never),
        trustedGitAuthorizationVerifier: { verify } as TrustedGitAuthorizationVerifier,
      });
      await expect(def.execute(request, context)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      });
      expect(verify).toHaveBeenCalledTimes(1);
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies when the verifier reports a binding mismatch', async () => {
      const verify = vi.fn(async (capability, binding) => {
        return capability.boundContentHash === binding.contentHash;
      });
      const def = makeDef({
        authorizeGit: async () => makeCapability(bindingFor(request)),
        trustedGitAuthorizationVerifier: { verify } as TrustedGitAuthorizationVerifier,
      });
      // Authorizer binds to the original request; submit a different workspace.
      const def2 = makeDef({
        authorizeGit: async () => makeCapability(bindingFor(request)),
        trustedGitAuthorizationVerifier: { verify } as TrustedGitAuthorizationVerifier,
      });
      await expect(
        def2.execute(
          { ...request, workspaceId: 'ws-other' },
          context
        )
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies an expired capability', async () => {
      const now = () => 1_000_000_000_000;
      const verify = vi.fn(async (_capability, _binding) => false); // expired => false
      const def = makeDef({
        authorizeGit: async () => makeCapability(bindingFor(request)),
        trustedGitAuthorizationVerifier: { verify } as unknown as TrustedGitAuthorizationVerifier,
      });
      // Simulate expiry by having the verifier reject (the real verifier checks
      // capability.expiresAt against now).
      await expect(def.execute(request, context)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies a reused single-use capability', async () => {
      let used = false;
      const verify = vi.fn(async () => {
        if (used) return false;
        used = true;
        return true;
      });
      const authorizeGit = vi.fn(async () => makeCapability(bindingFor(request)));
      const def = makeDef({
        authorizeGit,
        trustedGitAuthorizationVerifier: { verify } as TrustedGitAuthorizationVerifier,
      });
      // First use succeeds.
      await def.execute(request, context);
      // Second use fails (single-use consumed).
      await expect(def.execute(request, context)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      });
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it('permits a valid, non-expired, single-use capability', async () => {
      const verify = vi.fn(async () => true);
      const authorizeGit = vi.fn(async () => makeCapability(bindingFor(request)));
      const def = makeDef({
        authorizeGit,
        trustedGitAuthorizationVerifier: { verify } as TrustedGitAuthorizationVerifier,
      });
      const result = await def.execute(request, context);
      expect(result).toEqual({ kind: 'git-result', operation: 'remote', data: null });
      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(verify).toHaveBeenCalledTimes(1);
    });

    it('verifies the capability against the exact binding fields', async () => {
      const verify = vi.fn(async () => true);
      const authorizeGit = vi.fn(async (b: GitAuthorizationBinding) => makeCapability(b));
      const def = makeDef({
        authorizeGit,
        trustedGitAuthorizationVerifier: { verify } as TrustedGitAuthorizationVerifier,
      });
      await def.execute(request, context);
      expect(verify).toHaveBeenCalledTimes(1);
      const [capability, verifiedBinding] = verify.mock.calls[0]!;
      expect(capability).toBeDefined();
      expect(verifiedBinding.operation).toBe('remote');
      expect(verifiedBinding.workingDirectory).toBe('/workspace/repo');
      expect(verifiedBinding.workspaceId).toBe('ws-1');
      expect(verifiedBinding.trustedGitExecutable).toBe(trustedGitExecutable);
    });

    it('does not call the adapter when verification fails', async () => {
      const def = makeDef({
        authorizeGit: async () => makeCapability(bindingFor(request)),
        trustedGitAuthorizationVerifier: { verify: vi.fn(async () => false) } as TrustedGitAuthorizationVerifier,
      });
      await expect(def.execute(request, context)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('authorizeGit receives the exact binding, not model-supplied trust data', async () => {
      const authorizeGit = vi.fn(async (b: GitAuthorizationBinding) => makeCapability(b));
      const verify = vi.fn(async () => true);
      const def = makeDef({
        authorizeGit,
        trustedGitAuthorizationVerifier: { verify } as TrustedGitAuthorizationVerifier,
      });
      await def.execute(request, context);
      expect(authorizeGit).toHaveBeenCalledTimes(1);
      const [receivedBinding] = authorizeGit.mock.calls[0]!;
      expect(receivedBinding.operation).toBe(request.operation);
      expect(receivedBinding.workingDirectory).toBe(request.workingDirectory);
      expect(receivedBinding.workspaceId).toBe(request.workspaceId);
      expect(receivedBinding.trustedGitExecutable).toBe(trustedGitExecutable);
      // The content hash is computed by the host from the validated request,
      // never supplied by the model.
      expect(typeof receivedBinding.contentHash).toBe('string');
      expect(receivedBinding.contentHash.length).toBeGreaterThan(0);
      // The authorizer is host-controlled: no trustedGitAuthorization material
      // flows from the model into the capability.
      expect(request).not.toHaveProperty('trustedGitAuthorization');
    });
  });
});
