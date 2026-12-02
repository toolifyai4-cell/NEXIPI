/**
 * Phase 12 Stage C — Git permission policy unit tests.
 *
 * Covers operation risk classification, denied operations, risk-threshold
 * gating, and the `ToolPermissionPolicy` evaluation behavior. No real
 * processes are spawned.
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  GitPermissionPolicy,
  createGitPermissionPolicy,
  DEFAULT_GIT_OPERATION_POLICIES,
  type GitOperation,
  type GitOperationRisk,
  type GitPermissionRequirement,
} from '../git-permission-policy.js';
import type { ToolDefinition, ToolExecutionContext } from '../../types.js';

const readOnlyTool: ToolDefinition = {
  name: 'git_inspect',
  description: 'read-only git inspect',
  inputSchema: z.object({}),
  metadata: {
    capabilities: ['read'] as const,
    readOnly: true,
    destructive: false,
    requiresWorkspace: true,
    idempotent: true,
    version: '1.0.0',
  },
  execute: async () => ({}),
};

const baseContext: ToolExecutionContext = {
  signal: new AbortController().signal,
  workspaceId: 'ws-1',
  logger: console as never,
};

describe('GitPermissionPolicy classification', () => {
  it('classifies read-only inspection operations as low risk', () => {
    const policy = new GitPermissionPolicy();
    for (const op of ['root', 'status', 'branch', 'diff', 'log'] as const) {
      expect(policy.classify(op)).toBe('low');
    }
  });

  it('classifies remote as medium risk', () => {
    const policy = new GitPermissionPolicy();
    expect(policy.classify('remote')).toBe('medium');
  });

  it('classifies unknown/mutating operations as high risk and denies them', () => {
    const policy = new GitPermissionPolicy();
    for (const op of [
      'add',
      'commit',
      'push',
      'pull',
      'fetch',
      'checkout',
      'switch',
      'merge',
      'rebase',
      'reset',
      'restore',
      'clean',
      'stash',
    ] as const) {
      expect(policy.classify(op as never)).toBe('high');
      expect(policy.isOperationPermitted(op as never)).toBe(false);
    }
  });

  it('permits only low-risk operations by default', () => {
    const policy = new GitPermissionPolicy();
    for (const op of ['root', 'status', 'branch', 'diff', 'log'] as const) {
      expect(policy.isOperationPermitted(op)).toBe(true);
    }
    expect(policy.isOperationPermitted('remote')).toBe(false);
  });

  it('permits remote when allowedRisk is medium', () => {
    const policy = new GitPermissionPolicy({ allowedRisk: 'medium' });
    expect(policy.isOperationPermitted('remote')).toBe(true);
    for (const op of ['root', 'status', 'branch', 'diff', 'log'] as const) {
      expect(policy.isOperationPermitted(op)).toBe(true);
    }
  });

  it('denies remote when allowedRisk is low even if classify says medium', () => {
    const policy = new GitPermissionPolicy({ allowedRisk: 'low' });
    expect(policy.classify('remote')).toBe('medium');
    expect(policy.isOperationPermitted('remote')).toBe(false);
  });

  it('reports the configured allowed risk', () => {
    expect(new GitPermissionPolicy().allowedRisk).toBe('low');
    expect(new GitPermissionPolicy({ allowedRisk: 'high' }).allowedRisk).toBe(
      'high'
    );
    expect(createGitPermissionPolicy().allowedRisk).toBe('low');
  });

  it('requires common permissions for every supported operation', () => {
    const policy = new GitPermissionPolicy();
    const required: GitPermissionRequirement[] = [
      'trustedExecutable',
      'workspaceContainment',
      'noModelSuppliedExecutable',
    ];
    for (const entry of DEFAULT_GIT_OPERATION_POLICIES.values()) {
      for (const req of required) {
        expect(entry.requirements).toContain(req);
      }
    }
    // Unknown operations carry the common requirements as a safe default.
    expect(policy.operationRequirements('commit' as never)).toEqual(
      policy.operationRequirements('root')
    );
  });
});

describe('GitPermissionPolicy as ToolPermissionPolicy', () => {
  it('allows read-only non-destructive tools with a workspace', async () => {
    const policy = new GitPermissionPolicy();
    const decision = await policy.evaluate(readOnlyTool, baseContext);
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBeUndefined();
  });

  it('denies non-read-only tools', async () => {
    const policy = new GitPermissionPolicy();
    const notReadOnly = {
      ...readOnlyTool,
      metadata: { ...readOnlyTool.metadata, readOnly: false },
    };
    const decision = await policy.evaluate(notReadOnly, baseContext);
    expect(decision.allowed).toBe(false);
    expect(typeof decision.reason).toBe('string');
    expect(decision.reason!.length).toBeGreaterThan(0);
  });

  it('denies destructive tools', async () => {
    const policy = new GitPermissionPolicy();
    const destructive = {
      ...readOnlyTool,
      metadata: { ...readOnlyTool.metadata, destructive: true },
    };
    const decision = await policy.evaluate(destructive, baseContext);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/destructive/);
  });

  it('denies write/execute/external capabilities', async () => {
    const policy = new GitPermissionPolicy();
    for (const cap of ['write', 'execute', 'external'] as const) {
      const tool = {
        ...readOnlyTool,
        metadata: { ...readOnlyTool.metadata, capabilities: [cap] as const },
      };
      const decision = await policy.evaluate(tool, baseContext);
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toMatch(new RegExp(cap));
    }
  });

  it('denies tools without the read capability', async () => {
    const policy = new GitPermissionPolicy();
    const noRead = {
      ...readOnlyTool,
      metadata: { ...readOnlyTool.metadata, capabilities: [] as const },
    };
    const decision = await policy.evaluate(noRead, baseContext);
    expect(decision.allowed).toBe(false);
  });

  it('denies when requiresWorkspace but no workspaceId is provided', async () => {
    const policy = new GitPermissionPolicy();
    const noWorkspace = { ...baseContext, workspaceId: undefined };
    const decision = await policy.evaluate(readOnlyTool, noWorkspace as never);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/workspace/);
  });

  it('allows when requiresWorkspace and a workspaceId is provided', async () => {
    const policy = new GitPermissionPolicy();
    const decision = await policy.evaluate(readOnlyTool, baseContext);
    expect(decision.allowed).toBe(true);
  });

  it('exposes a stable policy name', () => {
    const policy = new GitPermissionPolicy({ name: 'custom-git-policy' });
    expect(policy.name).toBe('custom-git-policy');
    expect(new GitPermissionPolicy().name).toBe('git-permission-policy');
  });
});
