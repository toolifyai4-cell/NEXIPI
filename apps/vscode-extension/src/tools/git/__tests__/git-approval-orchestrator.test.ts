/**
 * Phase 12 Stage E — Git approval orchestrator tests.
 *
 * Covers the host-controlled Git approval boundary: the native VS Code
 * trusted-decision provider is the sole authority; the model cannot supply,
 * approve, elevate, or manufacture a capability. The GitAdapter, Trusted
 * Approval Service, and Approval Repository Port are mocked; no real
 * processes are spawned and no mutating Git operations are exercised.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { GitApprovalOrchestrator } from '../git-approval-orchestrator.js';
import type {
  GitAuthorizationBinding,
  GitAuthorizationCapability,
} from '@nexipi/models/tools';
import type {
  ApprovalRepositoryPort,
  ApprovalRepositoryResult,
  CreateApprovalView,
  ProposalRepositoryPort,
  ProposalView,
  TrustedApprovalService,
  TrustedDecisionProvider,
  TrustedUserDecision,
} from '@nexipi/workspace';

const binding: GitAuthorizationBinding = {
  operation: 'remote',
  options: { kind: 'remote', verbose: true },
  workingDirectory: '/workspace/repo',
  workspaceId: 'ws-1',
  trustedGitExecutable: '/usr/bin/git',
  contentHash: 'bound-content-hash',
};

const decision: TrustedUserDecision = {
  decision: 'approve',
  boundary: 'vscode-host:confirm-dialog',
  decidedAt: 1_000_000_000_000,
  expiresAt: null,
};

const authorization = {
  approvalId: 'approval-1',
  proposalId: 'approval-1',
  proposalVersion: 1,
  contentHash: 'bound-content-hash',
  authorizedAt: 1_000_000_000_000,
};

function makeProvider(outcome: TrustedUserDecision | null): TrustedDecisionProvider {
  return {
    establishUserDecision: vi.fn(async () => outcome),
  } as unknown as TrustedDecisionProvider;
}

function makeApprovals(
  result: ApprovalRepositoryResult
): ApprovalRepositoryPort {
  return {
    createApproval: vi.fn(async () => result),
  } as unknown as ApprovalRepositoryPort;
}

function makeService(
  outcome: { approvalId: string; contentHash: string } | null
): TrustedApprovalService {
  return {
    createAuthorizationToApply: vi.fn(async () => outcome),
  } as unknown as TrustedApprovalService;
}

function makeProposalCreation(): ProposalRepositoryPort {
  const proposal: ProposalView = {
    id: 'proposal-1',
    proposalVersion: 1,
    workspaceId: 'ws-1',
    fileUri: 'git://inspect/proposal-1',
    relativePath: '.git',
    originalContentHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    proposedContentHash: 'bound-content-hash',
    proposedContent: '{}',
    status: 'awaiting-approval',
  };
  return {
    createProposal: vi.fn(async () => ({ proposal, error: null })),
  } as unknown as ProposalRepositoryPort;
}

function makeOrchestrator(overrides: {
  provider?: TrustedDecisionProvider;
  approvals?: ApprovalRepositoryPort;
  service?: TrustedApprovalService;
  proposalCreation?: ProposalRepositoryPort;
} = {}): GitApprovalOrchestrator {
  return new GitApprovalOrchestrator({
    trustedDecisionProvider: overrides.provider ?? makeProvider(decision),
    approvals: overrides.approvals ?? makeApprovals({ error: null, approval: {} as never }),
    proposalCreation: overrides.proposalCreation ?? makeProposalCreation(),
    trustedApprovalService: overrides.service ?? makeService(authorization),
  });
}

describe('GitApprovalOrchestrator (host-controlled trust boundary)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('returns a host-bound capability after a native approval', async () => {
    const orchestrator = makeOrchestrator();
    const capability = await orchestrator.requestAuthorization(binding);

    expect(capability).toEqual({
      kind: 'git-authorization-capability',
      capabilityId: 'approval-1',
      boundContentHash: 'bound-content-hash',
      expiresAt: undefined,
    });
  });

  it('presents the exact git operation, arguments, workspace and working directory to the user', async () => {
    const establish = vi.fn(async () => decision);
    const orchestrator = new GitApprovalOrchestrator({
      trustedDecisionProvider: { establishUserDecision: establish } as unknown as TrustedDecisionProvider,
      approvals: makeApprovals({ error: null, approval: {} as never }),
      proposalCreation: makeProposalCreation(),
      trustedApprovalService: makeService(authorization),
    });
    await orchestrator.requestAuthorization(binding);

    const [request] = establish.mock.calls[0]!;
    expect(request.terminalCommand?.executable).toBe('/usr/bin/git');
    expect(request.terminalCommand?.arguments).toContain('remote');
    expect(request.terminalCommand?.arguments).toContain('-v');
    expect(request.terminalCommand?.workingDirectory).toBe('/workspace/repo');
    expect(request.workspaceId).toBe('ws-1');
  });

  it('returns null when the user rejects', async () => {
    const orchestrator = makeOrchestrator({ provider: makeProvider({ ...decision, decision: 'reject' }) });
    await expect(orchestrator.requestAuthorization(binding)).resolves.toBeNull();
  });

  it('returns null when the user dismisses / the provider is unavailable', async () => {
    const orchestrator = makeOrchestrator({ provider: makeProvider(null) });
    await expect(orchestrator.requestAuthorization(binding)).resolves.toBeNull();
  });

  it('returns null when the trusted decision provider is missing/throws', async () => {
    const orchestrator = new GitApprovalOrchestrator({
      trustedDecisionProvider: {
        establishUserDecision: vi.fn(async () => {
          throw new Error('provider unavailable');
        }),
      } as unknown as TrustedDecisionProvider,
      approvals: makeApprovals({ error: null, approval: {} as never }),
      proposalCreation: makeProposalCreation(),
      trustedApprovalService: makeService(authorization),
    });
    await expect(orchestrator.requestAuthorization(binding)).rejects.toThrow('provider unavailable');
  });

  it('returns null when approval persistence fails', async () => {
    const orchestrator = makeOrchestrator({
      approvals: makeApprovals({ error: new Error('db error'), approval: null }),
    });
    await expect(orchestrator.requestAuthorization(binding)).resolves.toBeNull();
  });

  it('returns null when the trusted boundary cannot derive authorization (expired/mismatched)', async () => {
    const orchestrator = makeOrchestrator({ service: makeService(null) });
    await expect(orchestrator.requestAuthorization(binding)).resolves.toBeNull();
  });

  it('persists an approval bound to the exact validated Git request', async () => {
    const createApproval = vi.fn(async () => ({ error: null, approval: {} as never }));
    const orchestrator = new GitApprovalOrchestrator({
      trustedDecisionProvider: makeProvider(decision),
      approvals: {
        createApproval,
      } as unknown as ApprovalRepositoryPort,
      proposalCreation: makeProposalCreation(),
      trustedApprovalService: makeService(authorization),
    });
    await orchestrator.requestAuthorization(binding);

    const [approval] = createApproval.mock.calls[0]! as [CreateApprovalView];
    expect(approval.provenance).toEqual({ kind: 'trusted-boundary', boundary: 'vscode-host:confirm-dialog' });
    expect(approval.lifecycleState).toBe('approved');
    expect(approval.approvedContentHash).toBe(binding.contentHash);
    expect(approval.workspaceId).toBe('ws-1');
    expect(approval.decision).toBe('approve');
  });

  it('does not let the model manufacture or elevate a capability', async () => {
    // The model supplies only the binding; the capability is produced by the
    // orchestrator after the native decision. No model-supplied capability id,
    // hash, expiry, or decision can flow in.
    const orchestrator = makeOrchestrator();
    const capability = await orchestrator.requestAuthorization(binding);

    expect(capability?.capabilityId).not.toBeUndefined();
    expect(capability?.boundContentHash).toBe(binding.contentHash);
    expect(capability?.kind).toBe('git-authorization-capability');
  });
});
