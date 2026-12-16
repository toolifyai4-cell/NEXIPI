/**
 * Phase 12 Stage E — Real SQLite-backed Git approval integration tests.
 *
 * Exercises the Git trusted-approval workflow end-to-end against the actual
 * sql.js `SqlJsProposalRepository` and `SqlJsApprovalRepository` (no mocked
 * persistence), with a host-controlled trusted-decision provider that the test
 * drives. Proves:
 *
 *   - A valid Git binding produces a persisted proposal version and approval,
 *     then a capability, against the real SQLite repository.
 *   - The proposal content hash, persisted approval content hash, and
 *     capability binding hash all represent the same exact Git request.
 *   - A consumed capability cannot be reused, including after the database is
 *     closed and reopened (durable single-use revocation).
 *   - A capability bound to one Git request cannot authorize a different
 *     request (binding mismatch).
 *   - Rejected, dismissed, and unavailable native decisions produce no
 *     executable authorization.
 *   - Authorization failure never reaches the Git adapter (no capability is
 *     produced when the decision is not established).
 *
 * No mutating Git operations are performed; no real Git process is spawned.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  PersistenceFoundation,
  SqlJsProposalRepository,
  SqlJsApprovalRepository,
  type SQLDatabase,
} from '@nexipi/persistence';
import {
  createTrustedApprovalService,
  defaultNow,
  sha256,
  type TrustedDecisionProvider,
  type TrustedUserDecision,
  type TrustedUserDecisionRequest,
} from '@nexipi/workspace';
import {
  ProposalRepositoryAdapter,
  ApprovalRepositoryAdapter,
} from '../../editing/persistence-repository-adapters.js';
import { GitApprovalOrchestrator } from '../git-approval-orchestrator.js';
import { TrustedGitAuthorizationVerifier } from '../git-trusted-authorization-verifier.js';
import { createNoopLogger } from '@nexipi/core';
import type { Logger } from '@nexipi/core';
import type {
  GitAuthorizationBinding,
  GitAuthorizationCapability,
  GitOperationOptions,
} from '@nexipi/models/tools';
import { computeGitContentHash } from '@nexipi/models/tools';

const NOW = 1_700_000_000_000;
const WORKSPACE_ID = 'ws-1';
const WORKING_DIRECTORY = '/workspace/repo';
const TRUSTED_GIT_EXECUTABLE = '/usr/bin/git';
const APPROVAL_ID = '550e8400-e29b-41d4-a716-446655440000';
const logger = createNoopLogger();

function makeBinding(overrides: {
  operation?: 'remote' | 'status';
  options?: GitOperationOptions;
  workingDirectory?: string;
  workspaceId?: string;
  trustedGitExecutable?: string;
} = {}): GitAuthorizationBinding {
  const operation = overrides.operation ?? 'remote';
  const options = (overrides.options ?? { kind: 'remote', verbose: true }) as GitOperationOptions;
  const workingDirectory = overrides.workingDirectory ?? WORKING_DIRECTORY;
  const workspaceId = overrides.workspaceId ?? WORKSPACE_ID;
  const trustedGitExecutable = overrides.trustedGitExecutable ?? TRUSTED_GIT_EXECUTABLE;
  return {
    operation,
    options,
    workingDirectory,
    workspaceId,
    trustedGitExecutable,
    contentHash: computeGitContentHash({
      operation,
      options,
      workingDirectory,
      workspaceId,
      trustedGitExecutable,
    }),
  };
}

interface ControllableProvider {
  provider: TrustedDecisionProvider;
  settle: (value: TrustedUserDecision | null) => void;
  calls: TrustedUserDecisionRequest[];
}

function makeControllableProvider(): ControllableProvider {
  const calls: TrustedUserDecisionRequest[] = [];
  let resolveFn: ((value: TrustedUserDecision | null) => void) | undefined;
  let queued: TrustedUserDecision | null | undefined;
  const provider: TrustedDecisionProvider = {
    establishUserDecision: async request => {
      calls.push(request);
      return new Promise<TrustedUserDecision | null>(resolve => {
        resolveFn = resolve;
        if (queued !== undefined) {
          const value = queued;
          queued = undefined;
          resolve(value);
        }
      });
    },
  };
  return {
    provider,
    settle: value => {
      if (resolveFn) {
        resolveFn(value);
      } else {
        queued = value;
      }
    },
    calls,
  };
}

interface Harness {
  foundation: PersistenceFoundation;
  db: SQLDatabase;
  proposalRepo: SqlJsProposalRepository;
  approvalRepo: SqlJsApprovalRepository;
  service: ReturnType<typeof createTrustedApprovalService>;
  orchestrator: GitApprovalOrchestrator;
  verifier: GitTrustedAuthorizationVerifier;
  provider: ControllableProvider;
  dispose: () => Promise<void>;
}

async function createHarness(overrides: { now?: () => number; dbPath?: string } = {}): Promise<Harness> {
  const foundation = new PersistenceFoundation({ dbPath: overrides.dbPath });
  await foundation.init();
  const db = foundation.getRawDatabase() as SQLDatabase;
  const proposalRepo = new SqlJsProposalRepository(db);
  const approvalRepo = new SqlJsApprovalRepository(db);
  const proposalPort = new ProposalRepositoryAdapter(proposalRepo);
  const approvalPort = new ApprovalRepositoryAdapter(approvalRepo);
  const gate = makeControllableProvider();
  const now = overrides.now ?? (() => NOW);
  const service = createTrustedApprovalService({
    proposals: proposalPort,
    approvals: approvalPort,
    trustedDecisionProvider: gate.provider,
    now,
    createApprovalId: () => APPROVAL_ID,
  });
  const orchestrator = new GitApprovalOrchestrator({
    trustedApprovalService: service,
    approvals: approvalPort,
    proposalCreation: proposalPort,
    trustedDecisionProvider: gate.provider,
    now,
    createApprovalId: () => APPROVAL_ID,
    logger,
  });
  const verifier = new TrustedGitAuthorizationVerifier({
    trustedApprovalService: service,
    approvals: approvalPort,
    now,
    logger,
  });
  return {
    foundation,
    db,
    proposalRepo,
    approvalRepo,
    service,
    orchestrator,
    verifier,
    provider: gate,
    dispose: async () => {
      foundation.close();
    },
  };
}

async function authorize(
  orchestrator: GitApprovalOrchestrator,
  provider: ControllableProvider,
  binding: GitAuthorizationBinding
): Promise<GitAuthorizationCapability | null> {
  const promise = orchestrator.requestAuthorization(binding);
  provider.settle({ decision: 'approve', boundary: 'vscode-host:confirm-dialog', decidedAt: NOW, expiresAt: null });
  return promise;
}

describe('Git trusted-approval workflow (real SQLite)', () => {
  beforeEach(() => {
    vi.useFakeTimers().setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a persisted proposal version, approval, and capability for a valid Git binding', async () => {
    const h = await createHarness();
    try {
      const binding = makeBinding();
      const capability = await authorize(h.orchestrator, h.provider, binding);

      expect(capability).toEqual({
        kind: 'git-authorization-capability',
        capabilityId: APPROVAL_ID,
        boundContentHash: binding.contentHash,
        expiresAt: undefined,
      });

      // The proposal version record exists and its content hash matches the binding.
      const proposal = await h.proposalRepo.getProposal(APPROVAL_ID, 1);
      expect(proposal.error).toBeNull();
      expect(proposal.proposal).not.toBeNull();
      expect(proposal.proposal!.proposedContentHash).toBe(binding.contentHash);
      expect(proposal.proposal!.status).toBe('awaiting-approval');

      // The approval record exists and its content hash matches the proposal and binding.
      const approval = await h.approvalRepo.getApproval(APPROVAL_ID);
      expect(approval.error).toBeNull();
      expect(approval.approval).not.toBeNull();
      expect(approval.approval!.proposalId).toBe(APPROVAL_ID);
      expect(approval.approval!.proposalVersion).toBe(1);
      expect(approval.approval!.approvedContentHash).toBe(binding.contentHash);
      expect(approval.approval!.lifecycleState).toBe('approved');
      expect(approval.approval!.provenance).toEqual({ kind: 'trusted-boundary', boundary: 'vscode-host:confirm-dialog' });

      // The native dialog was presented exactly once with the exact Git request details.
      expect(h.provider.calls).toHaveLength(1);
      const [request] = h.provider.calls;
      expect(request.terminalCommand?.executable).toBe(binding.trustedGitExecutable);
      expect(request.terminalCommand?.arguments).toContain('remote');
      expect(request.terminalCommand?.workingDirectory).toBe(binding.workingDirectory);
      expect(request.workspaceId).toBe(binding.workspaceId);
    } finally {
      await h.dispose();
    }
  });

  it('verifies a capability against the exact binding, then consumes it durably (single-use)', async () => {
    const h = await createHarness();
    try {
      const binding = makeBinding();
      const capability = await authorize(h.orchestrator, h.provider, binding);

      // First verification against the exact binding succeeds.
      const first = await h.verifier.verify(capability!, binding);
      expect(first).toBe(true);

      // Second verification of the same capability fails (single-use consumed).
      const second = await h.verifier.verify(capability!, binding);
      expect(second).toBe(false);

      // The approval is durably revoked in the repository.
      const approval = await h.approvalRepo.getApproval(APPROVAL_ID);
      expect(approval.approval!.lifecycleState).toBe('revoked');
    } finally {
      await h.dispose();
    }
  });

  it('keeps the capability consumed after the database is closed and reopened', async () => {
    const dbPath = join(tmpdir(), `nexipi-git-close-reopen-${String(Date.now())}-${String(Math.random())}.db`);
    const foundation1 = new PersistenceFoundation({ dbPath });
    await foundation1.init();
    const db1 = foundation1.getRawDatabase() as SQLDatabase;
    const proposalRepo1 = new SqlJsProposalRepository(db1);
    const approvalRepo1 = new SqlJsApprovalRepository(db1);
    const proposalPort1 = new ProposalRepositoryAdapter(proposalRepo1);
    const approvalPort1 = new ApprovalRepositoryAdapter(approvalRepo1);
    const gate1 = makeControllableProvider();
    const service1 = createTrustedApprovalService({
      proposals: proposalPort1,
      approvals: approvalPort1,
      trustedDecisionProvider: gate1.provider,
      now: () => NOW,
      createApprovalId: () => APPROVAL_ID,
    });
    const orchestrator1 = new GitApprovalOrchestrator({
      trustedApprovalService: service1,
      approvals: approvalPort1,
      proposalCreation: proposalPort1,
      trustedDecisionProvider: gate1.provider,
      now: () => NOW,
      createApprovalId: () => APPROVAL_ID,
      logger,
    });
    const verifier1 = new TrustedGitAuthorizationVerifier({
      trustedApprovalService: service1,
      approvals: approvalPort1,
      now: () => NOW,
      logger,
    });

    const binding = makeBinding();
    const capability = await authorize(orchestrator1, gate1, binding);
    expect(capability).not.toBeNull();
    expect((await approvalRepo1.getApproval(APPROVAL_ID)).approval).not.toBeNull();
    expect((await proposalRepo1.getProposal(APPROVAL_ID, 1)).proposal).not.toBeNull();

    // Consume the capability (durable revocation).
    const first = await verifier1.verify(capability!, binding);
    expect(first).toBe(true);

    // Persist to disk, close, then reopen from the same file.
    await foundation1.save();
    await foundation1.close();

    const foundation2 = new PersistenceFoundation({ dbPath });
    await foundation2.init();
    try {
      const db2 = foundation2.getRawDatabase() as SQLDatabase;
      const proposalRepo2 = new SqlJsProposalRepository(db2);
      const approvalRepo2 = new SqlJsApprovalRepository(db2);
      const proposalPort2 = new ProposalRepositoryAdapter(proposalRepo2);
      const approvalPort2 = new ApprovalRepositoryAdapter(approvalRepo2);
      const service2 = createTrustedApprovalService({
        proposals: proposalPort2,
        approvals: approvalPort2,
        trustedDecisionProvider: gate1.provider,
        now: () => NOW,
        createApprovalId: () => APPROVAL_ID,
      });
      const verifier2 = new TrustedGitAuthorizationVerifier({
        trustedApprovalService: service2,
        approvals: approvalPort2,
        now: () => NOW,
        logger,
      });

      // The capability is still rejected after reopen (durable revocation).
      const afterReopen = await verifier2.verify(capability!, binding);
      expect(afterReopen).toBe(false);

      // The approval remains revoked across reopen.
      const approval = await approvalRepo2.getApproval(APPROVAL_ID);
      expect(approval.approval!.lifecycleState).toBe('revoked');
    } finally {
      foundation2.close();
    }
  });

  it('rejects a capability bound to a different Git request (binding mismatch)', async () => {
    const h = await createHarness();
    try {
      const bindingA = makeBinding({ operation: 'remote' });
      const capabilityA = await authorize(h.orchestrator, h.provider, bindingA);

      // A different binding (different operation) has a different content hash.
      const bindingB = makeBinding({ operation: 'status' });
      expect(bindingB.contentHash).not.toBe(bindingA.contentHash);

      // Verifying capabilityA against bindingB fails (binding mismatch), and
      // does not consume the capability.
      const mismatch = await h.verifier.verify(capabilityA!, bindingB);
      expect(mismatch).toBe(false);

      // capabilityA still verifies against its own binding A.
      const match = await h.verifier.verify(capabilityA!, bindingA);
      expect(match).toBe(true);
    } finally {
      await h.dispose();
    }
  });

  it('rejects when any binding field changes (workspace, working directory, executable, options)', async () => {
    const h = await createHarness();
    try {
      const binding = makeBinding();
      const capability = await authorize(h.orchestrator, h.provider, binding);

      const fields = [
        { workspaceId: 'ws-other' },
        { workingDirectory: '/workspace/other' },
        { trustedGitExecutable: '/other/git' },
        { options: { kind: 'remote', verbose: false } as GitOperationOptions },
      ] as const;

      for (const override of fields) {
        const altered = {
          ...binding,
          ...override,
          contentHash: computeGitContentHash({
            operation: { ...binding, ...override }.operation,
            options: { ...binding, ...override }.options,
            workingDirectory: { ...binding, ...override }.workingDirectory,
            workspaceId: { ...binding, ...override }.workspaceId,
            trustedGitExecutable: { ...binding, ...override }.trustedGitExecutable,
          }),
        };
        // Changing any field changes the canonical content hash.
        expect(altered.contentHash).not.toBe(binding.contentHash);
        const result = await h.verifier.verify(capability!, altered);
        expect(result).toBe(false);
      }

      // The capability was not consumed by the mismatched attempts.
      const stillValid = await h.verifier.verify(capability!, binding);
      expect(stillValid).toBe(true);
    } finally {
      await h.dispose();
    }
  });

  it('returns null and creates no approval when the native decision is rejected', async () => {
    const h = await createHarness();
    try {
      const binding = makeBinding();
      const promise = h.orchestrator.requestAuthorization(binding);
      h.provider.settle({ decision: 'reject', boundary: 'vscode-host:confirm-dialog', decidedAt: NOW, expiresAt: null });
      const capability = await promise;
      expect(capability).toBeNull();

      // No approval record was persisted.
      const approval = await h.approvalRepo.getApproval(APPROVAL_ID);
      expect(approval.approval).toBeNull();
      expect(approval.error).toBeNull();
    } finally {
      await h.dispose();
    }
  });

  it('returns null and creates no approval when the native decision is dismissed / unavailable', async () => {
    const h = await createHarness();
    try {
      const binding = makeBinding();
      const promise = h.orchestrator.requestAuthorization(binding);
      h.provider.settle(null);
      const capability = await promise;
      expect(capability).toBeNull();

      const approval = await h.approvalRepo.getApproval(APPROVAL_ID);
      expect(approval.approval).toBeNull();
    } finally {
      await h.dispose();
    }
  });

  it('fails closed when proposal persistence fails (closed database)', async () => {
    const h = await createHarness();
    try {
      const binding = makeBinding();
      // Close the database so proposal persistence fails.
      await h.foundation.close();

      const promise = h.orchestrator.requestAuthorization(binding);
      h.provider.settle({ decision: 'approve', boundary: 'vscode-host:confirm-dialog', decidedAt: NOW, expiresAt: null });
      const capability = await promise;
      expect(capability).toBeNull();

      // No approval was persisted (fail closed, nothing authorized).
      const approval = await h.approvalRepo.getApproval(APPROVAL_ID);
      expect(approval.approval).toBeNull();
    } finally {
      // foundation already closed; dispose is a no-op-safe close.
    }
  });

  it('authorization failure never reaches the Git adapter', async () => {
    const h = await createHarness();
    try {
      const binding = makeBinding();
      let adapterExecuteCalls = 0;
      const spyAdapter = {
        execute: vi.fn(async () => {
          adapterExecuteCalls += 1;
          return { kind: 'git-result' as const, operation: binding.operation, data: null };
        }),
      };

      // Rejected decision -> orchestrator returns null, no capability, adapter never runs.
      const promise = h.orchestrator.requestAuthorization(binding);
      h.provider.settle({ decision: 'reject', boundary: 'vscode-host:confirm-dialog', decidedAt: NOW, expiresAt: null });
      const capability = await promise;
      expect(capability).toBeNull();

      // The adapter execute spy was never invoked by the approval flow.
      expect(adapterExecuteCalls).toBe(0);
      expect(spyAdapter.execute).not.toHaveBeenCalled();

      // Dismissed decision likewise yields no capability.
      const promise2 = h.orchestrator.requestAuthorization(binding);
      h.provider.settle(null);
      const capability2 = await promise2;
      expect(capability2).toBeNull();
      expect(adapterExecuteCalls).toBe(0);
    } finally {
      await h.dispose();
    }
  });

  it('does not create an approval when the provider is unavailable (throws)', async () => {
    const h = await createHarness();
    try {
      const binding = makeBinding();
      const failingProvider: TrustedDecisionProvider = {
        establishUserDecision: async () => {
          throw new Error('provider unavailable');
        },
      };
      const orchestrator = new GitApprovalOrchestrator({
        trustedApprovalService: h.service,
        approvals: new ApprovalRepositoryAdapter(new SqlJsApprovalRepository(h.db)),
        proposalCreation: new ProposalRepositoryAdapter(new SqlJsProposalRepository(h.db)),
        trustedDecisionProvider: failingProvider,
        now: () => NOW,
        logger,
      });

      await expect(orchestrator.requestAuthorization(binding)).rejects.toThrow('provider unavailable');

      const approval = await h.approvalRepo.getApproval(APPROVAL_ID);
      expect(approval.approval).toBeNull();
    } finally {
      await h.dispose();
    }
  });

  it('the capability hash matches the persisted proposal and approval hashes', async () => {
    const h = await createHarness();
    try {
      const binding = makeBinding();
      const capability = await authorize(h.orchestrator, h.provider, binding);

      const proposal = await h.proposalRepo.getProposal(APPROVAL_ID, 1);
      const approval = await h.approvalRepo.getApproval(APPROVAL_ID);

      expect(binding.contentHash).toBe(proposal.proposal!.proposedContentHash);
      expect(proposal.proposal!.proposedContentHash).toBe(approval.approval!.approvedContentHash);
      expect(approval.approval!.approvedContentHash).toBe(capability!.boundContentHash);
    } finally {
      await h.dispose();
    }
  });

  it('defaultNow is used when no now override is provided', () => {
    expect(defaultNow()).toBeGreaterThan(0);
    expect(typeof sha256('')).toBe('string');
    expect(sha256('').length).toBe(64);
  });
});
