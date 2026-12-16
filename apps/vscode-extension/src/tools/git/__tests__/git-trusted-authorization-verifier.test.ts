/**
 * Phase 12 Stage D — TrustedGitAuthorizationVerifier tests.
 *
 * Covers valid authorization, missing/forged/expired/revoked capabilities,
 * binding mismatch (operation, options, working directory, workspace,
 * trustedGitExecutable), single-use reuse, concurrent attempts, durable
 * revocation, verifier exceptions, and fail-closed behavior.
 *
 * Uses in-memory repository doubles, modeled on
 * packages/workspace/src/editing/__tests__/trusted-approval-service.test.ts.
 * No real Git processes are spawned. No mutating Git operations are exercised.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  createTrustedApprovalService,
  defaultNow,
  sha256,
  type ApprovalRepositoryPort,
  type ProposalRepositoryPort,
  type ProposalView,
  type ApprovalRecordView,
  type ApprovalProvenance,
  type CreateProposalInput,
} from '@nexipi/workspace';
import {
  TrustedGitAuthorizationVerifier,
  type TrustedGitAuthorizationVerifierOptions,
} from '../git-trusted-authorization-verifier.js';
import type {
  GitAuthorizationCapability,
  GitAuthorizationBinding,
} from '@nexipi/models/tools';
import { computeGitContentHash } from '@nexipi/models/tools';

const NOW = 1_700_000_000_000;
const WORKSPACE_ID = 'ws_a';
const TRUSTED_GIT_EXECUTABLE = '/usr/bin/git';

const PROPOSAL_ID = '550e8400-e29b-41d4-a716-446655440000';
const PROPOSED_CONTENT = 'const x = 1;';
const PROPOSED_HASH = sha256(PROPOSED_CONTENT);

interface GitAuthHarness {
  proposalRepo: InMemoryProposalRepository;
  approvalRepo: InMemoryApprovalRepository;
  service: ReturnType<typeof createTrustedApprovalService>;
  verifier: TrustedGitAuthorizationVerifier;
}

function makeLogger(): { debug: () => {}; info: () => {}; warn: () => {}; error: () => {} } {
  return { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
}

function createGitAuthHarness(): GitAuthHarness {
  const proposalRepo = new InMemoryProposalRepository();
  const approvalRepo = new InMemoryApprovalRepository();
  const service = createTrustedApprovalService({
    proposals: proposalRepo,
    approvals: approvalRepo,
    trustedDecisionProvider: {
      establishUserDecision: async () => null,
    },
    now: defaultNow,
    createApprovalId: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  });

  const options: TrustedGitAuthorizationVerifierOptions = {
    trustedApprovalService: service,
    approvals: approvalRepo,
    now: defaultNow,
    logger: makeLogger(),
  };
  const verifier = new TrustedGitAuthorizationVerifier(options);

  return {
    proposalRepo,
    approvalRepo,
    service,
    verifier,
  };
}

function makeBinding(
  operation: 'root' | 'status' | 'branch' | 'diff' | 'log' | 'remote' = 'remote',
  options: unknown = { kind: 'remote' },
  workingDirectory = '/workspace/repo',
  workspaceId = WORKSPACE_ID,
  trustedGitExecutable = TRUSTED_GIT_EXECUTABLE
): GitAuthorizationBinding {
  const fields = {
    operation,
    options,
    workingDirectory,
    workspaceId,
    trustedGitExecutable,
  };
  return {
    ...fields,
    contentHash: computeGitContentHash(fields),
  };
}

function makeCapability(
  binding: GitAuthorizationBinding,
  opts: {
    capabilityId?: string;
    expiresAt?: number;
  } = {}
): GitAuthorizationCapability {
  return {
    kind: 'git-authorization-capability',
    capabilityId: opts.capabilityId ?? 'cap-1',
    boundContentHash: binding.contentHash,
    expiresAt: opts.expiresAt ?? undefined,
  };
}

async function createApprovedCapability(
  h: GitAuthHarness,
  binding: GitAuthorizationBinding,
  opts: { capabilityId?: string; expiresAt?: number } = {}
): Promise<GitAuthorizationCapability> {
  const approvalId = opts.capabilityId ?? 'c5a5b6d2-7e5c-4a12-9e8b-3f2a1d0f9b8e';

  // Insert a proposal so the approval repository validates proposal existence
  h.proposalRepo.insert({
    id: PROPOSAL_ID,
    proposalVersion: 1,
    workspaceId: binding.workspaceId,
    fileUri: `git://command/${binding.operation}`,
    originalContentHash: PROPOSED_HASH,
    proposedContentHash: PROPOSED_HASH,
    proposedContent: PROPOSED_CONTENT,
    status: 'approved',
  });

  // Create an approved approval directly via the repo port
  const createResult = await h.approvalRepo.createApproval({
    id: approvalId,
    proposalId: PROPOSAL_ID,
    proposalVersion: 1,
    decision: 'approve',
    approvedContentHash: binding.contentHash,
    decidedAt: NOW,
    provenance: { kind: 'trusted-boundary', boundary: 'test-boundary' },
    lifecycleState: 'approved',
    expiresAt: null,
    workspaceId: binding.workspaceId,
    fileUri: `git://command/${binding.operation}`,
    createdAt: NOW,
  });
  if (createResult.error !== null || createResult.approval === null) {
    throw new Error(`Failed to create approval: ${createResult.error?.message ?? 'unknown'}`);
  }

  const authorization = await h.service.createAuthorizationToApply(approvalId, NOW);
  if (authorization === null) {
    throw new Error('Failed to create authorization');
  }

  return {
    kind: 'git-authorization-capability',
    capabilityId: authorization.approvalId,
    boundContentHash: authorization.contentHash,
    expiresAt: undefined,
  };
}

class InMemoryProposalRepository implements ProposalRepositoryPort {
  private readonly store = new Map<string, Map<number, ProposalView>>();

  insert(proposal: ProposalView): void {
    let byVersion = this.store.get(proposal.id);
    if (!byVersion) {
      byVersion = new Map();
      this.store.set(proposal.id, byVersion);
    }
    byVersion.set(proposal.proposalVersion, proposal);
  }

  async getProposal(
    proposalId: string,
    proposalVersion: number
  ): Promise<{ proposal: ProposalView | null; error: Error | null }> {
    const byVersion = this.store.get(proposalId);
    if (!byVersion) {
      return { proposal: null, error: null };
    }
    return { proposal: byVersion.get(proposalVersion) ?? null, error: null };
  }

  async createProposal(
    input: CreateProposalInput
  ): Promise<{ proposal: ProposalView | null; error: Error | null }> {
    const view: ProposalView = {
      id: input.id,
      proposalVersion: input.proposalVersion,
      workspaceId: input.workspaceId,
      fileUri: input.fileUri,
      relativePath: input.relativePath,
      originalContentHash: input.originalContentHash,
      proposedContentHash: input.proposedContentHash,
      proposedContent: input.proposedContent,
      status: input.status,
    };
    this.insert(view);
    return { proposal: view, error: null };
  }
}

class InMemoryApprovalRepository implements ApprovalRepositoryPort {
  private readonly store = new Map<string, ApprovalRecordView>();

  async createApproval(input: {
    id: string;
    proposalId: string;
    proposalVersion: number;
    decision: 'approve' | 'reject' | null;
    approvedContentHash: string;
    decidedAt: number | null;
    provenance: ApprovalProvenance;
    lifecycleState: 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';
    expiresAt: number | null;
    workspaceId: string;
    fileUri: string;
    createdAt: number;
  }): Promise<{ approval: ApprovalRecordView | null; error: Error | null }> {
    if (this.store.has(input.id)) {
      return { approval: null, error: new Error('duplicate approval id') };
    }
    const record: ApprovalRecordView = {
      id: input.id,
      proposalId: input.proposalId,
      proposalVersion: input.proposalVersion,
      decision: input.decision,
      approvedContentHash: input.approvedContentHash,
      decidedAt: input.decidedAt,
      provenance: input.provenance,
      lifecycleState: input.lifecycleState,
      expiresAt: input.expiresAt,
      workspaceId: input.workspaceId,
      fileUri: input.fileUri,
      createdAt: input.createdAt,
    };
    this.store.set(input.id, record);
    return { approval: record, error: null };
  }

  async getApproval(
    approvalId: string
  ): Promise<{ approval: ApprovalRecordView | null; error: Error | null }> {
    return { approval: this.store.get(approvalId) ?? null, error: null };
  }

  async getApprovalForVersion(
    proposalId: string,
    proposalVersion: number
  ): Promise<{ approval: ApprovalRecordView | null; error: Error | null }> {
    const matches = [...this.store.values()].filter(
      a => a.proposalId === proposalId && a.proposalVersion === proposalVersion
    );
    matches.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    return { approval: matches[0] ?? null, error: null };
  }

  async getApprovalsByProposal(
    proposalId: string,
    proposalVersion?: number
  ): Promise<{ approvals: ApprovalRecordView[]; error: Error | null }> {
    const matches = [...this.store.values()].filter(
      a =>
        a.proposalId === proposalId &&
        (proposalVersion === undefined || a.proposalVersion === proposalVersion)
    );
    return { approvals: matches, error: null };
  }

  async recordRevocation(
    approvalId: string
  ): Promise<{ approval: ApprovalRecordView | null; error: Error | null }> {
    const existing = this.store.get(approvalId);
    if (!existing) {
      return { approval: null, error: new Error('approval not found') };
    }
    if (existing.lifecycleState !== 'approved') {
      return {
        approval: null,
        error: new Error(
          `Only an approved approval can be revoked; current state is '${existing.lifecycleState}'`
        ),
      };
    }
    const updated: ApprovalRecordView = { ...existing, lifecycleState: 'revoked' };
    this.store.set(approvalId, updated);
    return { approval: updated, error: null };
  }

  async recordExpiration(
    approvalId: string
  ): Promise<{ approval: ApprovalRecordView | null; error: Error | null }> {
    const existing = this.store.get(approvalId);
    if (!existing) {
      return { approval: null, error: new Error('approval not found') };
    }
    if (
      existing.lifecycleState === 'expired' ||
      existing.lifecycleState === 'rejected' ||
      existing.lifecycleState === 'revoked'
    ) {
      return { approval: existing, error: null };
    }
    const updated: ApprovalRecordView = { ...existing, lifecycleState: 'expired' };
    this.store.set(approvalId, updated);
    return { approval: updated, error: null };
  }
}

describe('TrustedGitAuthorizationVerifier', () => {
  let h: GitAuthHarness;

  beforeEach(() => {
    h = createGitAuthHarness();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('valid authorization', () => {
    it('verifies a valid capability created through the trusted boundary', async () => {
      const binding = makeBinding();
      const capability = await createApprovedCapability(h, binding);

      const result = await h.verifier.verify(capability, binding);

      expect(result).toBe(true);
      expect(h.verifier.usedCapabilityIdsSnapshot).toContain(capability.capabilityId);
    });

    it('allows verification with capability that has no expiry', async () => {
      const binding = makeBinding();
      const capability = await createApprovedCapability(h, binding);

      const result = await h.verifier.verify(capability, binding);

      expect(result).toBe(true);
    });
  });

  describe('missing capability', () => {
    it('rejects undefined capability', async () => {
      const binding = makeBinding();

      const result = await h.verifier.verify(undefined, binding);

      expect(result).toBe(false);
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(0);
    });

    it('rejects null capability', async () => {
      const binding = makeBinding();

      const result = await h.verifier.verify(
        null as unknown as GitAuthorizationCapability,
        binding
      );

      expect(result).toBe(false);
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(0);
    });
  });

  describe('forged / invalid capabilities', () => {
    it('rejects plain object that is not a boundary-created capability', async () => {
      const binding = makeBinding();
      const plainObject = {
        kind: 'not-a-capability',
        decision: 'approved',
      } as unknown as GitAuthorizationCapability;

      const result = await h.verifier.verify(plainObject, binding);

      expect(result).toBe(false);
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(0);
    });

    it('rejects capability with wrong kind', async () => {
      const binding = makeBinding();
      const wrongKindCapability = {
        kind: 'terminal-authorization-capability',
        capabilityId: 'cap-1',
        boundContentHash: binding.contentHash,
      } as unknown as GitAuthorizationCapability;

      const result = await h.verifier.verify(wrongKindCapability, binding);

      expect(result).toBe(false);
    });

    it('rejects forged capability id not in approval repository', async () => {
      const binding = makeBinding();
      const fakeCapability: GitAuthorizationCapability = {
        kind: 'git-authorization-capability',
        capabilityId: 'nonexistent-cap-id',
        boundContentHash: binding.contentHash,
        expiresAt: undefined,
      };

      const result = await h.verifier.verify(fakeCapability, binding);

      expect(result).toBe(false);
    });
  });

  describe('expired capability', () => {
    it('rejects expired capability', async () => {
      const binding = makeBinding();
      const capability = await createApprovedCapability(h, binding);

      const expiredCapability = {
        ...capability,
        expiresAt: NOW - 1000,
      };

      const result = await h.verifier.verify(expiredCapability, binding);

      expect(result).toBe(false);
    });

    it('rejects capability whose approval has expired', async () => {
      const binding = makeBinding();
      const approvalId = 'c5a5b6d2-7e5c-4a12-9e8b-3f2a1d0f9b8e';

      h.proposalRepo.insert({
        id: PROPOSAL_ID,
        proposalVersion: 1,
        workspaceId: binding.workspaceId,
        fileUri: `git://command/${binding.operation}`,
        originalContentHash: PROPOSED_HASH,
        proposedContentHash: PROPOSED_HASH,
        proposedContent: PROPOSED_CONTENT,
        status: 'approved',
      });

      const createResult = await h.approvalRepo.createApproval({
        id: approvalId,
        proposalId: PROPOSAL_ID,
        proposalVersion: 1,
        decision: 'approve',
        approvedContentHash: binding.contentHash,
        decidedAt: NOW,
        provenance: { kind: 'trusted-boundary', boundary: 'test-boundary' },
        lifecycleState: 'approved',
        expiresAt: NOW - 1000,
        workspaceId: binding.workspaceId,
        fileUri: `git://command/${binding.operation}`,
        createdAt: NOW,
      });
      if (createResult.error !== null || createResult.approval === null) {
        throw new Error(`Failed to create approval: ${createResult.error?.message ?? 'unknown'}`);
      }

      const capability: GitAuthorizationCapability = {
        kind: 'git-authorization-capability',
        capabilityId: approvalId,
        boundContentHash: binding.contentHash,
        expiresAt: undefined,
      };

      const result = await h.verifier.verify(capability, binding);
      expect(result).toBe(false);
    });
  });

  describe('revoked capability', () => {
    it('rejects capability when approval is revoked', async () => {
      const binding = makeBinding();
      const approvalId = 'c5a5b6d2-7e5c-4a12-9e8b-3f2a1d0f9b8e';

      h.proposalRepo.insert({
        id: PROPOSAL_ID,
        proposalVersion: 1,
        workspaceId: binding.workspaceId,
        fileUri: `git://command/${binding.operation}`,
        originalContentHash: PROPOSED_HASH,
        proposedContentHash: PROPOSED_HASH,
        proposedContent: PROPOSED_CONTENT,
        status: 'approved',
      });

      const createResult = await h.approvalRepo.createApproval({
        id: approvalId,
        proposalId: PROPOSAL_ID,
        proposalVersion: 1,
        decision: 'approve',
        approvedContentHash: binding.contentHash,
        decidedAt: NOW,
        provenance: { kind: 'trusted-boundary', boundary: 'test-boundary' },
        lifecycleState: 'approved',
        expiresAt: null,
        workspaceId: binding.workspaceId,
        fileUri: `git://command/${binding.operation}`,
        createdAt: NOW,
      });
      if (createResult.error !== null || createResult.approval === null) {
        throw new Error(`Failed to create approval: ${createResult.error?.message ?? 'unknown'}`);
      }

      // Revoke the approval
      const revokeResult = await h.approvalRepo.recordRevocation(approvalId);
      if (revokeResult.error !== null) {
        throw new Error(`Failed to revoke: ${revokeResult.error.message}`);
      }

      const capability: GitAuthorizationCapability = {
        kind: 'git-authorization-capability',
        capabilityId: approvalId,
        boundContentHash: binding.contentHash,
        expiresAt: undefined,
      };

      const result = await h.verifier.verify(capability, binding);
      expect(result).toBe(false);
    });
  });

  describe('binding mismatch', () => {
    it('rejects capability when operation differs', async () => {
      const binding1 = makeBinding('remote', { kind: 'remote' });
      const capability = await createApprovedCapability(h, binding1);

      const binding2 = makeBinding('status', { kind: 'status' });

      const result = await h.verifier.verify(capability, binding2);

      expect(result).toBe(false);
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(0);
    });

    it('rejects capability when options differ', async () => {
      const binding1 = makeBinding('remote', { kind: 'remote' });
      const capability = await createApprovedCapability(h, binding1);

      const binding2 = makeBinding('remote', { kind: 'remote', verbose: true });

      const result = await h.verifier.verify(capability, binding2);

      expect(result).toBe(false);
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(0);
    });

    it('rejects capability when working directory differs', async () => {
      const binding1 = makeBinding('remote', { kind: 'remote' }, '/workspace/repo');
      const capability = await createApprovedCapability(h, binding1);

      const binding2 = makeBinding('remote', { kind: 'remote' }, '/workspace/other');

      const result = await h.verifier.verify(capability, binding2);

      expect(result).toBe(false);
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(0);
    });

    it('rejects capability when workspace id differs', async () => {
      const binding1 = makeBinding('remote', { kind: 'remote' }, '/workspace/repo', 'ws-a');
      const capability = await createApprovedCapability(h, binding1);

      const binding2 = makeBinding('remote', { kind: 'remote' }, '/workspace/repo', 'ws-b');

      const result = await h.verifier.verify(capability, binding2);

      expect(result).toBe(false);
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(0);
    });

    it('rejects capability when trustedGitExecutable differs', async () => {
      const binding1 = makeBinding(
        'remote',
        { kind: 'remote' },
        '/workspace/repo',
        WORKSPACE_ID,
        '/usr/bin/git'
      );
      const capability = await createApprovedCapability(h, binding1);

      const binding2 = makeBinding(
        'remote',
        { kind: 'remote' },
        '/workspace/repo',
        WORKSPACE_ID,
        '/usr/bin/other-git'
      );

      const result = await h.verifier.verify(capability, binding2);

      expect(result).toBe(false);
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(0);
    });
  });

  describe('single-use enforcement', () => {
    it('rejects reuse of single-use capability', async () => {
      const binding = makeBinding();
      const capability = await createApprovedCapability(h, binding);

      // First use succeeds
      const result1 = await h.verifier.verify(capability, binding);
      expect(result1).toBe(true);

      // Second use fails (single-use enforcement)
      const result2 = await h.verifier.verify(capability, binding);
      expect(result2).toBe(false);
    });

    it('concurrent double-use fails closed (atomic CAS)', async () => {
      const binding = makeBinding();
      const capability = await createApprovedCapability(h, binding);

      const [result1, result2] = await Promise.all([
        h.verifier.verify(capability, binding),
        h.verifier.verify(capability, binding),
      ]);

      const successCount = [result1, result2].filter(r => r).length;
      expect(successCount).toBe(1);
    });

    it('durable single-use: new verifier instance cannot replay consumed capability', async () => {
      const binding = makeBinding();
      const capability = await createApprovedCapability(h, binding);

      // First verifier consumes the capability
      const result1 = await h.verifier.verify(capability, binding);
      expect(result1).toBe(true);

      // Create a new verifier instance with the same repositories (simulating restart)
      const options2: TrustedGitAuthorizationVerifierOptions = {
        trustedApprovalService: h.service,
        approvals: h.approvalRepo,
        now: defaultNow,
        logger: makeLogger(),
      };
      const verifier2 = new TrustedGitAuthorizationVerifier(options2);

      // Second verifier cannot replay - approval was atomically revoked
      const result2 = await verifier2.verify(capability, binding);
      expect(result2).toBe(false);
    });
  });

  describe('verifier exceptions', () => {
    it('propagates error when createAuthorizationToApply throws', async () => {
      const binding = makeBinding();
      const capability = await createApprovedCapability(h, binding);

      vi.spyOn(h.service, 'createAuthorizationToApply').mockRejectedValueOnce(
        new Error('trusted boundary unavailable')
      );

      await expect(h.verifier.verify(capability, binding)).rejects.toThrow(
        'trusted boundary unavailable'
      );
    });

    it('propagates error when recordRevocation throws', async () => {
      const binding = makeBinding();
      const capability = await createApprovedCapability(h, binding);

      // First verification consumes the capability successfully
      await h.verifier.verify(capability, binding);

      // Now make recordRevocation throw on a second capability
      const capability2 = await createApprovedCapability(h, binding, {
        capabilityId: 'cap-2',
      });

      vi.spyOn(h.approvalRepo, 'recordRevocation').mockRejectedValueOnce(
        new Error('persistence failure')
      );

      await expect(h.verifier.verify(capability2, binding)).rejects.toThrow(
        'persistence failure'
      );
    });
  });
});
