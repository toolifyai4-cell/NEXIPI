/**
 * Phase 12 Stage D — Git trusted authorization integration tests.
 *
 * Covers the trusted authorization gate in `createGitInspectToolDefinition`:
 * missing, invalid, expired, mismatched, reused, and valid authorization.
 * The `GitAdapter` is mocked; its execution controls are covered by the
 * Stage B adapter tests. No real processes are spawned. No mutating Git
 * operations are exercised.
 *
 * Tests where authorization passes assert that `TOOL_PERMISSION_DENIED` is
 * NOT thrown, meaning execution proceeded past the trust boundary. Denial
 * tests assert `TOOL_PERMISSION_DENIED` IS thrown and the adapter is never
 * reached.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockExecute = vi.fn(async () => ({
  kind: 'git-result' as const,
  operation: 'remote' as const,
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
import {
  computeGitContentHash,
  type GitAuthorizationBinding,
  type GitAuthorizationCapability,
  type TrustedGitAuthorizationVerifier,
} from '../git-authorization.js';
import { GitAdapter } from '../git-adapter.js';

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

// --- Trusted authorization verifier test double (models the Stage E boundary) ---

interface AuthorizationFixture {
  verifier: TrustedGitAuthorizationVerifier & { verify: ReturnType<typeof vi.fn> };
  createCapability: (
    binding: GitAuthorizationBinding,
    opts?: { expiresAt?: number; singleUse?: boolean; capabilityId?: string }
  ) => GitAuthorizationCapability;
  verifyCalls: Array<{
    capability: GitAuthorizationCapability | undefined;
    binding: GitAuthorizationBinding;
  }>;
}

function makeAuthorizationFixture(now: () => number = Date.now): AuthorizationFixture {
  const store = new Map<
    string,
    { binding: GitAuthorizationBinding; singleUse: boolean; used: boolean }
  >();

  const verify = vi.fn(
    async (capability: GitAuthorizationCapability | undefined, binding: GitAuthorizationBinding) => {
      if (!capability || capability.kind !== 'git-authorization-capability') {
        return false; // plain object or missing: not a boundary-created capability
      }
      const record = store.get(capability.capabilityId);
      if (!record) {
        return false; // forged / unknown capability id
      }
      if (capability.boundContentHash !== binding.contentHash) {
        return false; // bound to a different execution
      }
      if (capability.expiresAt !== undefined && now() > capability.expiresAt) {
        return false; // expired
      }
      if (record.singleUse && record.used) {
        return false; // single-use already consumed
      }
      if (record.singleUse) {
        record.used = true;
      }
      return true;
    }
  );

  const verifier: TrustedGitAuthorizationVerifier & { verify: ReturnType<typeof vi.fn> } = {
    verify,
  };

  function createCapability(
    binding: GitAuthorizationBinding,
    opts: { expiresAt?: number; singleUse?: boolean; capabilityId?: string } = {}
  ): GitAuthorizationCapability {
    const capability: GitAuthorizationCapability = {
      kind: 'git-authorization-capability',
      capabilityId: opts.capabilityId ?? `cap-${store.size + 1}`,
      boundContentHash: binding.contentHash,
      expiresAt: opts.expiresAt ?? undefined,
    };
    store.set(capability.capabilityId, { binding, singleUse: opts.singleUse ?? true, used: false });
    return capability;
  }

  return { verifier, createCapability };
}

/**
 * Validates a request and builds the authorization binding from the
 * validated request, so the content hash matches what the tool definition
 * computes internally.
 */
async function validatedBinding(
  request: GitRequest,
  trustedGitExecutable: string
): Promise<{ validated: Awaited<ReturnType<typeof validateGitRequest>>; binding: GitAuthorizationBinding }> {
  const validated = await validateGitRequest(request, {}, mockBoundaryValidator);
  const fields = {
    operation: validated.request.operation,
    options: validated.request.options,
    workingDirectory: validated.request.workingDirectory,
    workspaceId: validated.request.workspaceId,
    trustedGitExecutable,
  };
  const binding: GitAuthorizationBinding = {
    ...fields,
    contentHash: computeGitContentHash(fields),
  };
  return { validated, binding };
}

/** Asserts that authorization passed: TOOL_PERMISSION_DENIED is NOT thrown. */
async function assertAuthorizationPassed(promise: Promise<unknown>): Promise<void> {
  let threwPermissionDenied = false;
  try {
    await promise;
  } catch (error) {
    threwPermissionDenied = (error as { code?: string })?.code === 'TOOL_PERMISSION_DENIED';
  }
  expect(threwPermissionDenied).toBe(false);
}

describe('createGitInspectToolDefinition trusted authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBoundaryValidator.validate.mockReset();
    mockBoundaryValidator.validate.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('read-only operations within risk threshold', () => {
    it('does not require trusted authorization for low-risk operations', async () => {
      const def = createGitInspectToolDefinition(baseDeps);
      await assertAuthorizationPassed(
        def.execute(makeRequest({ operation: 'status', options: { kind: 'status' } }), context)
      );
    });

    it('does not require trusted authorization when allowedRisk covers the operation', async () => {
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        gitPermissionPolicy: new GitPermissionPolicy({ allowedRisk: 'medium' }),
      });
      await assertAuthorizationPassed(
        def.execute(makeRequest({ operation: 'remote', options: { kind: 'remote' } }), context)
      );
    });
  });

  describe('operations requiring trusted authorization', () => {
    it('denies when no verifier is configured', async () => {
      const def = createGitInspectToolDefinition(baseDeps);
      await expect(
        def.execute(makeRequest({ operation: 'remote', options: { kind: 'remote' } }), context)
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies when no capability is provided', async () => {
      const { verifier } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      await expect(
        def.execute(makeRequest({ operation: 'remote', options: { kind: 'remote' } }), context)
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies a plain object capability (not boundary-created)', async () => {
      const { verifier } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      await expect(
        def.execute(
          {
            ...makeRequest({ operation: 'remote', options: { kind: 'remote' } }),
            trustedGitAuthorization: { kind: 'not-a-capability' as never },
          },
          context
        )
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies a forged capability id', async () => {
      const { verifier } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      await expect(
        def.execute(
          {
            ...makeRequest({ operation: 'remote', options: { kind: 'remote' } }),
            trustedGitAuthorization: {
              kind: 'git-authorization-capability',
              capabilityId: 'forged-id',
              boundContentHash: '0000000000000000000000000000000000000000000000000000000000000000',
            },
          },
          context
        )
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies an expired capability', async () => {
      const now = () => 1_000_000_000_000;
      const { verifier, createCapability } = makeAuthorizationFixture(now);
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      const request = makeRequest({ operation: 'remote', options: { kind: 'remote' } });
      const { binding } = await validatedBinding(request, trustedGitExecutable);
      const capability = createCapability(binding, { expiresAt: now() - 1000 });
      await expect(
        def.execute(
          { ...request, trustedGitAuthorization: capability },
          context
        )
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies a mismatched binding (different options)', async () => {
      const { verifier, createCapability } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      const request = makeRequest({ operation: 'remote', options: { kind: 'remote' } });
      const { binding } = await validatedBinding(request, trustedGitExecutable);
      const capability = createCapability(binding);
      // Submit the same operation but with verbose=true (different options hash)
      await expect(
        def.execute(
          {
            ...makeRequest({ operation: 'remote', options: { kind: 'remote', verbose: true } }),
            trustedGitAuthorization: capability,
          },
          context
        )
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies a mismatched binding (different working directory)', async () => {
      const { verifier, createCapability } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      const request = makeRequest({ operation: 'remote', options: { kind: 'remote' } });
      const { binding } = await validatedBinding(request, trustedGitExecutable);
      const capability = createCapability(binding);
      await expect(
        def.execute(
          {
            ...makeRequest({
              operation: 'remote',
              options: { kind: 'remote' },
              workingDirectory: '/workspace/other',
            }),
            trustedGitAuthorization: capability,
          },
          context
        )
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies a mismatched binding (different workspace)', async () => {
      const { verifier, createCapability } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      const request = makeRequest({ operation: 'remote', options: { kind: 'remote' } });
      const { binding } = await validatedBinding(request, trustedGitExecutable);
      const capability = createCapability(binding);
      await expect(
        def.execute(
          {
            ...makeRequest({
              operation: 'remote',
              options: { kind: 'remote' },
              workspaceId: 'ws-other',
            }),
            trustedGitAuthorization: capability,
          },
          context
        )
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies a reused single-use capability', async () => {
      const { verifier, createCapability } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      const request = makeRequest({ operation: 'remote', options: { kind: 'remote' } });
      const { binding } = await validatedBinding(request, trustedGitExecutable);
      const capability = createCapability(binding, { singleUse: true });

      // First use succeeds (authorization passes)
      await assertAuthorizationPassed(
        def.execute({ ...request, trustedGitAuthorization: capability }, context)
      );

      // Second use fails (single-use consumed) - rejected at the gate,
      // adapter never reached
      await expect(
        def.execute({ ...request, trustedGitAuthorization: capability }, context)
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('permits a valid, non-expired, single-use capability', async () => {
      const { verifier, createCapability } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      const request = makeRequest({ operation: 'remote', options: { kind: 'remote' } });
      const { binding } = await validatedBinding(request, trustedGitExecutable);
      const capability = createCapability(binding, { singleUse: true });

      // Authorization passes (no TOOL_PERMISSION_DENIED)
      await assertAuthorizationPassed(
        def.execute({ ...request, trustedGitAuthorization: capability }, context)
      );

      expect(verifier.verify).toHaveBeenCalledTimes(1);
    });

    it('verifies the capability against the exact binding fields', async () => {
      const { verifier, createCapability } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      const request = makeRequest({ operation: 'remote', options: { kind: 'remote' } });
      const { binding } = await validatedBinding(request, trustedGitExecutable);
      const capability = createCapability(binding);

      // Authorization passes
      await assertAuthorizationPassed(
        def.execute({ ...request, trustedGitAuthorization: capability }, context)
      );

      expect(verifier.verify).toHaveBeenCalledTimes(1);
      const [verifiedCapability, verifiedBinding] = verifier.verify.mock.calls[0]!;
      expect(verifiedCapability).toBe(capability);
      expect(verifiedBinding.operation).toBe('remote');
      expect(verifiedBinding.workingDirectory).toBe('/workspace/repo');
      expect(verifiedBinding.workspaceId).toBe('ws-1');
      expect(verifiedBinding.trustedGitExecutable).toBe(trustedGitExecutable);
      expect(verifiedBinding.contentHash).toBe(binding.contentHash);
    });

    it('does not call the adapter when verification fails', async () => {
      const { verifier } = makeAuthorizationFixture();
      const def = createGitInspectToolDefinition({
        ...baseDeps,
        trustedGitAuthorizationVerifier: verifier,
      });
      await expect(
        def.execute(
          {
            ...makeRequest({ operation: 'remote', options: { kind: 'remote' } }),
            trustedGitAuthorization: undefined,
          },
          context
        )
      ).rejects.toMatchObject({ code: 'TOOL_PERMISSION_DENIED' });
      expect(mockExecute).not.toHaveBeenCalled();
    });
  });
});
