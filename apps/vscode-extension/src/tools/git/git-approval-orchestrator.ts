/**
 * Phase 12 Stage E — Host-controlled Git approval orchestrator.
 *
 * Wires Git trusted authorization to the existing Phase 10 trusted-approval
 * architecture and the Phase 11 native VS Code trusted-decision flow. The
 * orchestrator is the host-side half of the Git approval boundary: it presents
 * the Git operation to the user through the native VS Code confirmation dialog
 * (the sole approval authority), persists an approval record through the
 * Phase 10 ApprovalRepositoryPort with trusted-boundary provenance, and derives
 * the authorization capability via TrustedApprovalService.
 *
 * The model never supplies or influences this flow. `requestAuthorization`
 * returns a capability only after a genuine native user approval; it returns
 * `null` on rejection, dismissal, provider unavailability, or persistence
 * failure, causing Git execution to fail closed.
 *
 * This reuses the existing TrustedApprovalService, ApprovalRepositoryPort and
 * VSCodeTrustedDecisionProvider. It introduces no parallel approval framework.
 */

import type {
  GitAuthorizationBinding,
  GitAuthorizationCapability,
  GitOperation,
  GitOperationOptions,
} from '@nexipi/models/tools';
import {
  defaultCreateApprovalId,
  defaultNow,
  sha256,
} from '@nexipi/workspace';
import type {
  ApprovalRepositoryPort,
  CreateApprovalView,
  CreateProposalInput,
  ProposalRepositoryPort,
  TrustedApprovalService,
  TrustedDecisionProvider,
  TrustedUserDecision,
  TrustedUserDecisionRequest,
} from '@nexipi/workspace';
import { createNoopLogger } from '@nexipi/core';
import type { Logger } from '@nexipi/core';

/**
 * Time-to-live for a newly created Git proposal version awaiting approval.
 * After this elapses the proposal can no longer be approved.
 */
const GIT_PROPOSAL_TTL_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Builds the Git command-line argument array shown to the user in the native
 * trusted decision dialog. These are display-only; the GitAdapter constructs
 * its own arguments from the validated request.
 */
function gitDisplayArgs(
  operation: GitOperation,
  options: GitOperationOptions
): readonly string[] {
  switch (operation) {
    case 'root':
      return ['rev-parse', '--show-toplevel'];
    case 'status':
      return [
        'status',
        '--porcelain=v2',
        ...((options as { readonly pathspec?: readonly string[] }).pathspec ?? []),
      ];
    case 'branch':
      return [
        'branch',
        ...(((options as { readonly verbose?: boolean }).verbose ?? false) ? ['-v'] : []),
      ];
    case 'diff': {
      const diffOpts = options as {
        readonly staged?: boolean;
        readonly pathspec?: readonly string[];
      };
      return [
        'diff',
        '--numstat',
        ...(diffOpts.staged ? ['--cached'] : []),
        ...(diffOpts.pathspec ?? []),
      ];
    }
    case 'log': {
      const logOpts = options as {
        readonly maxCount: number;
        readonly pathspec?: readonly string[];
      };
      return ['log', '-n', String(logOpts.maxCount), ...(logOpts.pathspec ?? [])];
    }
    case 'remote':
      return [
        'remote',
        ...(((options as { readonly verbose?: boolean }).verbose ?? false) ? ['-v'] : []),
      ];
  }
}

export interface GitApprovalOrchestratorOptions {
  trustedApprovalService: TrustedApprovalService;
  approvals: ApprovalRepositoryPort;
  proposalCreation: ProposalRepositoryPort;
  trustedDecisionProvider: TrustedDecisionProvider;
  now?: () => number;
  createApprovalId?: typeof defaultCreateApprovalId;
  logger?: Logger;
}

/**
 * Host-controlled Git approval flow.
 *
 * Presents the Git operation to the user through the native trusted decision
 * provider and, on approval, constructs a host-bound authorization capability
 * derived from TrustedApprovalService. Returns null when the user rejects,
 * dismisses, the provider is unavailable, or the approval cannot be persisted.
 *
 * Before an approval can be persisted a proposal version record must exist
 * (the approval repository binds every approval to a proposal version whose
 * `proposedContentHash` matches the approved content hash). This orchestrator
 * creates that proposal version for the exact Git binding *after* the native
 * decision is established, then persists the approval directly through
 * `ApprovalRepositoryPort` -- mirroring the terminal orchestrator -- so the
 * native dialog is shown exactly once and never duplicated.
 */
export class GitApprovalOrchestrator {
  private readonly service: TrustedApprovalService;
  private readonly approvals: ApprovalRepositoryPort;
  private readonly proposalCreation: ProposalRepositoryPort;
  private readonly provider: TrustedDecisionProvider;
  private readonly now: () => number;
  private readonly createApprovalId: () => string;
  private readonly logger: Logger;

  constructor(options: GitApprovalOrchestratorOptions) {
    this.service = options.trustedApprovalService;
    this.approvals = options.approvals;
    this.proposalCreation = options.proposalCreation;
    this.provider = options.trustedDecisionProvider;
    this.now = options.now ?? defaultNow;
    this.createApprovalId = options.createApprovalId ?? defaultCreateApprovalId;
    this.logger = options.logger ?? createNoopLogger();
  }

  /**
   * Request a trusted user decision for a Git inspection operation.
   *
   * The native VS Code dialog is the sole authority. On approval, an approval
   * record is persisted with trusted-boundary provenance and an authorization
   * capability is derived through TrustedApprovalService. Returns null when
   * no genuine approval is established.
   */
  async requestAuthorization(
    binding: GitAuthorizationBinding
  ): Promise<GitAuthorizationCapability | null> {
    const now = this.now();
    const approvalId = this.createApprovalId();

    const decisionRequest: TrustedUserDecisionRequest = {
      proposalId: approvalId,
      proposalVersion: 1,
      decision: 'approve',
      workspaceId: binding.workspaceId,
      fileUri: `git://inspect/${approvalId}`,
      expiresAt: null,
      terminalCommand: {
        executable: binding.trustedGitExecutable,
        arguments: gitDisplayArgs(binding.operation, binding.options),
        workingDirectory: binding.workingDirectory,
      },
    };

    // The native dialog is the sole authority. null means cancelled, dismissed,
    // or provider unavailable -> fail closed, never reaches the adapter.
    const confirmed: TrustedUserDecision | null =
      await this.provider.establishUserDecision(decisionRequest);
    if (confirmed === null) {
      this.logger.debug('Git authorization not established: no native decision', {
        operation: binding.operation,
        workspaceId: binding.workspaceId,
      });
      return null;
    }
    if (confirmed.decision === 'reject') {
      this.logger.debug('Git authorization rejected by user', {
        operation: binding.operation,
        workspaceId: binding.workspaceId,
      });
      return null;
    }

    // Persist a proposal version for the exact Git binding *before* the
    // approval. The approval repository binds every approval to a proposal
    // version whose `proposedContentHash` matches the approved content hash,
    // so no proposal version means no approval can be persisted. The proposal
    // records the Git inspection request itself (not a file edit), keyed by
    // the same canonical content hash that the verifier later checks.
    const proposalId = this.createApprovalId();
    const proposedContent = JSON.stringify({
      operation: binding.operation,
      options: binding.options,
      workingDirectory: binding.workingDirectory,
      workspaceId: binding.workspaceId,
      trustedGitExecutable: binding.trustedGitExecutable,
    });
    // proposedContentHash equals binding.contentHash by construction:
    // binding.contentHash is SHA-256 of the same canonical payload.
    const proposedContentHash = binding.contentHash;
    const createdAt = now;
    const expiresAt = now + GIT_PROPOSAL_TTL_MS;

    const proposalResult = await this.proposalCreation.createProposal({
      id: proposalId,
      proposalVersion: 1,
      workspaceId: binding.workspaceId,
      workspaceFolderUri: `file:///${binding.workingDirectory}`,
      fileUri: `git://inspect/${proposalId}`,
      relativePath: '.git',
      originalContentHash: sha256(''),
      originalSize: 0,
      originalMtime: now,
      operations: [
        {
          kind: 'git-inspect',
          operation: binding.operation,
          options: binding.options,
          workingDirectory: binding.workingDirectory,
        },
      ],
      proposedContent,
      proposedContentHash,
      proposedSize: Buffer.byteLength(proposedContent, 'utf8'),
      status: 'awaiting-approval',
      createdAt,
      expiresAt,
    });
    if (proposalResult.error !== null || proposalResult.proposal === null) {
      this.logger.error('Failed to persist Git proposal version', {
        proposalId,
        operation: binding.operation,
        workspaceId: binding.workspaceId,
        error: proposalResult.error?.message ?? 'unknown error',
      });
      return null;
    }

    // Persist the approval decision bound to the real proposal version with
    // trusted-boundary provenance, durably bound to the exact Git request.
    const approval: CreateApprovalView = {
      id: approvalId,
      proposalId: proposalResult.proposal.id,
      proposalVersion: proposalResult.proposal.proposalVersion,
      decision: 'approve',
      approvedContentHash: proposalResult.proposal.proposedContentHash,
      decidedAt: confirmed.decidedAt ?? now,
      provenance: { kind: 'trusted-boundary', boundary: confirmed.boundary },
      lifecycleState: 'approved',
      expiresAt: confirmed.expiresAt ?? null,
      workspaceId: binding.workspaceId,
      fileUri: decisionRequest.fileUri,
      createdAt: now,
    };

    const createResult = await this.approvals.createApproval(approval);
    if (createResult.error !== null || createResult.approval === null) {
      this.logger.error('Failed to persist Git approval decision', {
        approvalId,
        proposalId,
        error: createResult.error?.message ?? 'unknown error',
      });
      return null;
    }

    // Derive the authorization capability through the trusted Phase 10
    // boundary. Returns non-null only when the approval is currently valid
    // (approved state, trusted provenance, content hash match, not expired).
    const authorization = await this.service.createAuthorizationToApply(approvalId, now);
    if (authorization === null) {
      this.logger.warn('Trusted boundary could not derive Git authorization', {
        approvalId,
      });
      return null;
    }

    return {
      kind: 'git-authorization-capability',
      capabilityId: authorization.approvalId,
      boundContentHash: authorization.contentHash,
      expiresAt: approval.expiresAt ?? undefined,
    };
  }
}
