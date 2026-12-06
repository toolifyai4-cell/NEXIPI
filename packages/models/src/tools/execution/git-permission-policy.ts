/**
 * Phase 12 Stage C — Git permission policy.
 *
 * Typed, host-controlled policy that classifies each supported Git inspection
 * operation by risk and states the permission requirements that must be met
 * before the operation may execute. The policy is enforced through the
 * existing tool architecture: `GitPermissionPolicy` implements
 * `ToolPermissionPolicy` (consulted by `ToolExecutor`), and the git tool
 * definition consults per-operation risk inside its execute path, after
 * Stage B validation (`validateGitRequest`) and before the `GitAdapter` runs.
 *
 * No mutating Git operations are represented. All operations require a
 * host-supplied trusted Git executable and workspace boundary validation;
 * neither may be supplied by the model or by user request data.
 */

import type { GitOperation } from './git-contracts.js';
import type {
  ToolDefinition,
  ToolExecutionContext,
  ToolPermissionDecision,
  ToolPermissionPolicy,
} from '../types.js';

/**
 * Risk classification of a Git inspection operation.
 *
 *   - `low`: read-only local inspection that reveals no remote structure and
 *     is bounded by validation (root, status, branch, diff, log).
 *   - `medium`: read-only but reveals remote repository structure (remote).
 *     Remote URLs are redacted by the adapter, but remote names and the fact
 *     that remotes exist are disclosed.
 *   - `high`: reserved for mutating or destructive operations; none are
 *     supported in this stage and any such request is denied.
 */
export type GitOperationRisk = 'low' | 'medium' | 'high';

/**
 * Permission requirements that must hold for a Git operation to execute.
 * Each requirement maps to a control already enforced by the Stage B adapter
 * or validation layer. Listing them here makes the policy auditable rather
 * than merely decorative metadata.
 */
export type GitPermissionRequirement =
  | 'trustedExecutable'
  | 'workspaceContainment'
  | 'noModelSuppliedExecutable'
  | 'boundedOutput'
  | 'cancellationEnforced'
  | 'credentialRedaction';

export interface GitOperationPolicyEntry {
  readonly operation: GitOperation;
  readonly risk: GitOperationRisk;
  readonly requirements: readonly GitPermissionRequirement[];
  readonly description: string;
}

const RISK_RANK: Readonly<Record<GitOperationRisk, number>> = {
  low: 0,
  medium: 1,
  high: 2,
};

const COMMON_REQUIREMENTS: readonly GitPermissionRequirement[] = [
  'trustedExecutable',
  'workspaceContainment',
  'noModelSuppliedExecutable',
  'boundedOutput',
  'cancellationEnforced',
  'credentialRedaction',
];

/**
 * Default per-operation policy. Every supported operation is read-only
 * inspection; only `remote` is elevated to `medium` because it discloses
 * remote repository structure. No mutating operation appears here; any
 * requested mutating operation is rejected by Stage B validation as
 * `GIT_UNSUPPORTED_OPERATION` and by this policy as unknown (`high`).
 */
export const DEFAULT_GIT_OPERATION_POLICIES: ReadonlyMap<GitOperation, GitOperationPolicyEntry> =
  new Map<GitOperation, GitOperationPolicyEntry>([
    [
      'root',
      {
        operation: 'root',
        risk: 'low',
        requirements: COMMON_REQUIREMENTS,
        description: 'Discover the repository root. Read-only local inspection.',
      },
    ],
    [
      'status',
      {
        operation: 'status',
        risk: 'low',
        requirements: COMMON_REQUIREMENTS,
        description: 'Report working tree and index status. Read-only local inspection.',
      },
    ],
    [
      'branch',
      {
        operation: 'branch',
        risk: 'low',
        requirements: COMMON_REQUIREMENTS,
        description: 'List branches and report the current branch. Read-only local inspection.',
      },
    ],
    [
      'diff',
      {
        operation: 'diff',
        risk: 'low',
        requirements: COMMON_REQUIREMENTS,
        description:
          'Report diff statistics. Read-only local inspection; `--cached` is optional and validation-bounded.',
      },
    ],
    [
      'log',
      {
        operation: 'log',
        risk: 'low',
        requirements: COMMON_REQUIREMENTS,
        description:
          'Report commit history with a bounded commit count. Read-only local inspection.',
      },
    ],
    [
      'remote',
      {
        operation: 'remote',
        risk: 'medium',
        requirements: COMMON_REQUIREMENTS,
        description:
          'List remotes. Remote URLs are redacted, but remote names and their existence are disclosed.',
      },
    ],
  ]);

export interface GitPermissionPolicyConfig {
  readonly name?: string;
  /**
   * Maximum operation risk permitted. Operations whose risk exceeds this
   * threshold are denied. Defaults to `low`, which permits only low-risk
   * inspection and denies `remote` until the host explicitly raises the
   * threshold. Changing this is a host-controlled security decision.
   */
  readonly allowedRisk?: GitOperationRisk;
}

/**
 * Git permission policy.
 *
 * Classifies operations by risk and requirement, and implements
 * `ToolPermissionPolicy` so it can be injected into `ToolExecutor` to gate
 * git inspection tools at the tool level. Per-operation risk is additionally
 * enforced inside the git tool's execute path (after Stage B validation).
 */
export class GitPermissionPolicy implements ToolPermissionPolicy {
  public readonly name: string;
  public readonly allowedRisk: GitOperationRisk;

  constructor(config: GitPermissionPolicyConfig = {}) {
    this.name = config.name ?? 'git-permission-policy';
    this.allowedRisk = config.allowedRisk ?? 'low';
  }

  /**
   * Returns the risk classification for a Git operation. Unknown operations
   * (including any mutating operation) classify as `high` and are denied.
   */
  classify(operation: GitOperation): GitOperationRisk {
    const entry = DEFAULT_GIT_OPERATION_POLICIES.get(operation);
    return entry?.risk ?? 'high';
  }

  /**
   * Returns the permission requirements for a Git operation.
   */
  operationRequirements(operation: GitOperation): readonly GitPermissionRequirement[] {
    const entry = DEFAULT_GIT_OPERATION_POLICIES.get(operation);
    return entry?.requirements ?? COMMON_REQUIREMENTS;
  }

  /**
   * Returns true when the operation's risk does not exceed the allowed risk
   * threshold. Unknown operations are denied.
   */
  isOperationPermitted(operation: GitOperation): boolean {
    return RISK_RANK[this.classify(operation)] <= RISK_RANK[this.allowedRisk];
  }

  /**
   * Returns true when the operation's risk exceeds the allowed risk threshold.
   * Such operations are denied by default but may be elevated through trusted
   * authorization (Stage D/E). Read-only operations within the threshold do
   * not require trusted approval.
   */
  requiresTrustedApproval(operation: GitOperation): boolean {
    return RISK_RANK[this.classify(operation)] > RISK_RANK[this.allowedRisk];
  }

  /**
   * ToolPermissionPolicy: permits read-only, non-destructive inspection tools
   * and denies write/execute/external or destructive tools. Requires a
   * workspace identity when the tool declares `requiresWorkspace`.
   */
  evaluate(
    definition: Readonly<ToolDefinition>,
    context: ToolExecutionContext
  ): ToolPermissionDecision | Promise<ToolPermissionDecision> {
    const metadata = definition.metadata;

    if (metadata.readOnly !== true) {
      return {
        allowed: false,
        reason: `Tool '${definition.name}' is not read-only; the git permission policy permits read-only inspection only.`,
      };
    }

    if (metadata.destructive === true) {
      return {
        allowed: false,
        reason: `Tool '${definition.name}' is destructive; destructive tools are denied by the git permission policy.`,
      };
    }

    const capabilities = metadata.capabilities ?? [];
    for (const capability of capabilities) {
      if (capability === 'write' || capability === 'execute' || capability === 'external') {
        return {
          allowed: false,
          reason: `Tool '${definition.name}' declares the '${capability}' capability; denied by the git permission policy.`,
        };
      }
    }

    if (!capabilities.includes('read')) {
      return {
        allowed: false,
        reason: `Tool '${definition.name}' does not declare the 'read' capability; denied by the git permission policy.`,
      };
    }

    if (metadata.requiresWorkspace === true && !context.workspaceId) {
      return {
        allowed: false,
        reason: `Tool '${definition.name}' requires a workspace but no workspace identity was provided.`,
      };
    }

    return { allowed: true };
  }
}

export function createGitPermissionPolicy(
  config: GitPermissionPolicyConfig = {}
): GitPermissionPolicy {
  return new GitPermissionPolicy(config);
}
