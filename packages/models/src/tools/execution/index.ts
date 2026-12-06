/**
 * Phase 11 Stage B — Terminal execution domain public exports.
 *
 * Pure, platform-independent contracts, schemas, lifecycle state machine,
 * errors, and approval binding foundations for terminal command execution.
 */

export * from './contracts.js';
export * from './schemas.js';
export * from './lifecycle.js';
export * from './errors.js';
export * from './approval-binding.js';
export * from './command-validation.js';
export * from './executable-policy.js';
export * from './executable-resolution.js';
export * from './process-adapter.js';
export * from './terminal-execution-service.js';

/**
 * Phase 12 Stage B — Git execution domain public exports.
 *
 * Controlled Git inspection adapter, validation, and parsing for read-only
 * Git operations. No mutating operations are supported.
 */

export * from './git-contracts.js';
export * from './git-errors.js';
export * from './git-validation.js';
export * from './git-parsing.js';
export * from './git-adapter.js';
export * from './git-permission-policy.js';
export * from './git-tool-definition.js';

/**
 * Phase 12 Stage D — Git trusted authorization contracts.
 *
 * Git authorization capability, binding, and verifier seam for operations
 * whose risk exceeds the Git permission policy's allowed threshold. Modeled
 * on the terminal execution domain contracts.
 */
export * from './git-authorization.js';
