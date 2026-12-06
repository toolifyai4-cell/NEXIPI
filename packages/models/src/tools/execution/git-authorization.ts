/**
 * Phase 12 Stage D — Git trusted authorization contracts.
 *
 * Defines the representation of trusted authorization for Git operations
 * whose risk exceeds the Git permission policy's allowed threshold. Reuses
 * the Phase 10 trusted approval architecture (TrustedApprovalService,
 * approval lifecycle) through a TrustedGitAuthorizationVerifier seam,
 * modeled on the existing TerminalAuthorizationCapability /
 * TrustedAuthorizationVerifier contracts in the terminal execution domain
 * (packages/models/src/tools/execution/contracts.ts).
 *
 * No mutating Git operations are represented here. The contracts are the
 * safe authorization surface that Stage E will wire to TrustedApprovalService
 * (createAuthorizationToApply) and Stage F will expose through the host UI.
 *
 * The capability is bound to the exact operation, its validated options, the
 * working directory, the workspace identity, and the host-trusted Git
 * executable via a SHA-256 content hash. Any change to these fields produces
 * a different hash and invalidates the capability.
 */

import { createHash } from 'node:crypto';
import type { GitOperation, GitOperationOptions } from './git-contracts.js';

/**
 * An opaque authorization capability produced exclusively by the trusted
 * approval boundary (Stage E via TrustedApprovalService).
 *
 * This is NOT a plain decision object. A caller cannot forge a valid
 * capability by constructing { kind: 'git-authorization-capability' }.
 * Only the injected TrustedGitAuthorizationVerifier can validate it.
 */
export interface GitAuthorizationCapability {
  readonly kind: 'git-authorization-capability';
  readonly capabilityId: string;
  readonly boundContentHash: string;
  readonly expiresAt?: number | undefined;
}

/**
 * Fields that contribute to the Git authorization binding content hash. All
 * are execution-relevant: changing any one of them invalidates the binding.
 */
export interface GitAuthorizationBindingFields {
  readonly operation: GitOperation;
  readonly options: GitOperationOptions;
  readonly workingDirectory: string;
  readonly workspaceId: string;
  readonly trustedGitExecutable: string;
}

/**
 * The execution binding that a Git authorization capability must match.
 *
 * Bound to the exact operation, its validated options, the working
 * directory, the workspace identity, and the host-trusted Git executable.
 */
export interface GitAuthorizationBinding {
  readonly operation: GitOperation;
  readonly options: GitOperationOptions;
  readonly workingDirectory: string;
  readonly workspaceId: string;
  readonly trustedGitExecutable: string;
  readonly contentHash: string;
}

/**
 * Signature of a content-hash function for Git authorization bindings.
 */
export type GitContentHashFunction = (fields: GitAuthorizationBindingFields) => string;

/**
 * Default content hash: lowercase hexadecimal SHA-256 over a deterministic,
 * key-ordered JSON serialization of the binding fields.
 */
export const defaultGitContentHash: GitContentHashFunction = fields => {
  const canonical = JSON.stringify({
    operation: fields.operation,
    options: fields.options,
    workingDirectory: fields.workingDirectory,
    workspaceId: fields.workspaceId,
    trustedGitExecutable: fields.trustedGitExecutable,
  });
  const buffer = Buffer.from(canonical, 'utf8');
  return createHash('sha256').update(buffer).digest('hex');
};

/**
 * Computes the content hash for a set of Git binding fields using the default
 * SHA-256 function.
 */
export function computeGitContentHash(fields: GitAuthorizationBindingFields): string {
  return defaultGitContentHash(fields);
}

/**
 * Verifies that a Git operation binding matches an existing authorization
 * binding by recomputing the content hash and comparing it to the stored
 * hash. Returns true only when every execution-relevant field matches.
 */
export function gitAuthorizationBindingMatches(
  binding: GitAuthorizationBinding,
  fields: GitAuthorizationBindingFields,
  contentHashFunction: GitContentHashFunction = defaultGitContentHash
): boolean {
  return contentHashFunction(fields) === binding.contentHash;
}

/**
 * Trusted Git authorization verifier seam.
 *
 * Stage D defines this interface; Stage E implements it using the existing
 * Phase 10 TrustedApprovalService (createAuthorizationToApply). The verifier
 * is the sole authority on whether a capability was created through the
 * trusted approval boundary. Stage D never creates capabilities and never
 * trusts a caller-supplied object.
 */
export interface TrustedGitAuthorizationVerifier {
  /**
   * Verifies that an authorization capability is valid for the given Git
   * execution binding.
   *
   * @returns true only when the capability was created exclusively by the
   *          trusted approval boundary, is not expired, revoked, or
   *          mismatched, and binds to the exact Git operation parameters.
   * @throws when the verifier itself is unavailable or misconfigured.
   */
  verify(
    capability: GitAuthorizationCapability | undefined,
    binding: GitAuthorizationBinding
  ): Promise<boolean>;
}
