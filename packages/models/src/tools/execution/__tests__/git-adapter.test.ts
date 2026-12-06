/**
 * Phase 12 Stage B — Git adapter unit tests.
 *
 * Uses a mocked spawn function to verify the adapter's argument construction,
 * environment controls, working directory handling, cancellation, and error
 * mapping without spawning real processes.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { GitAdapter } from '../git-adapter.js';
import { validateGitRequest } from '../git-validation.js';
import { GitErrorCode, createGitError, isGitError } from '../git-errors.js';
import type { WorkspaceBoundaryValidator } from '../command-validation.js';
import type { ExecutableResolutionResult } from '../executable-policy.js';
import type { KillProcessTreeFunction } from '../process-adapter.js';

// Mock spawnControlledProcess to use an injected spawnFn.
// We test the adapter by injecting a mock spawnFn into the constructor.

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn(),
  };
});

import { spawn as mockSpawn } from 'node:child_process';

function createMockChildProcess(
  exitCode: number,
  stdout: string,
  stderr: string,
  options?: { delayMs?: number; emitError?: Error }
): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess;
  child.pid = 1234;
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });

  const stdoutStream = new EventEmitter();
  const stderrStream = new EventEmitter();
  child.stdout = stdoutStream as unknown as NodeJS.ReadableStream;
  child.stderr = stderrStream as unknown as NodeJS.ReadableStream;

  const delay = options?.delayMs ?? 0;

  setTimeout(() => {
    if (options?.emitError) {
      child.emit('error', options.emitError);
    } else {
      stdoutStream.emit('data', Buffer.from(stdout, 'utf8'));
      stderrStream.emit('data', Buffer.from(stderr, 'utf8'));
      child.emit('close', exitCode, null);
    }
  }, delay);

  return child;
}

function createMockResolvedResult(resolvedPath: string) {
  return {
    kind: 'resolved' as const,
    executable: {
      resolvedPath,
      displayName: 'git',
      platform: 'posix',
    },
  };
}

const mockResolveFn = vi.fn(async () => createMockResolvedResult('/usr/bin/git'));

const mockBoundaryValidator: WorkspaceBoundaryValidator = {
  validate: vi.fn(),
};

function createValidatedRequest(
  overrides: {
    operation?: 'root' | 'status' | 'branch' | 'diff' | 'log' | 'remote';
    workingDirectory?: string;
    workspaceId?: string;
    options?: unknown;
  } = {}
): Parameters<typeof validateGitRequest>[0] {
  return {
    kind: 'git-request',
    requestId: 'test-request-1',
    operation: overrides.operation ?? 'status',
    workingDirectory: overrides.workingDirectory ?? '/workspace/repo',
    workspaceId: overrides.workspaceId ?? 'ws_test',
    options: overrides.options ?? {},
    proposedAt: Date.now(),
  };
}

describe('GitAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (mockSpawn as ReturnType<typeof vi.fn>).mockReturnValue(createMockChildProcess(0, '', ''));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('argument construction', () => {
    it('passes shell: false and separates executable from arguments', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '/workspace/repo\n', ''));
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      await adapter.execute(request, new AbortController().signal);

      expect(mockSpawnFn).toHaveBeenCalledTimes(1);
      const call = mockSpawnFn.mock.calls[0]!;
      expect(call[0]).toBe('/usr/bin/git'); // executable separate (resolved path)
      expect(call[1]).toEqual(['--no-pager', 'rev-parse', '--show-toplevel']); // args separate
      const spawnOptions = call[2];
      expect(spawnOptions.shell).toBe(false);
    });

    it('uses --no-pager for all operations', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      for (const operation of ['root', 'status', 'branch', 'diff', 'log', 'remote'] as const) {
        const request = await validateGitRequest(
          createValidatedRequest({
            operation,
            options: operation === 'log' ? { maxCount: 5 } : {},
          })
        );
        await adapter.execute(request, new AbortController().signal);
      }

      const calls = mockSpawnFn.mock.calls;
      expect(calls).toHaveLength(6);
      for (const call of calls) {
        expect(call[1][0]).toBe('--no-pager');
      }
    });

    it('passes the correct working directory', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      const request = await validateGitRequest(
        createValidatedRequest({ workingDirectory: '/custom/repo/path' })
      );
      await adapter.execute(request, new AbortController().signal);

      const call = mockSpawnFn.mock.calls[0]!;
      expect(call[2].cwd).toBe('/custom/repo/path');
    });

    it('passes workspace identity through to the result', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      const request = await validateGitRequest(
        createValidatedRequest({ workspaceId: 'ws_custom_123' })
      );
      const result = await adapter.execute(request, new AbortController().signal);

      expect(result.workspaceId).toBe('ws_custom_123');
    });

    it('does not trust model-supplied executable paths; uses configured executable', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const adapter = new GitAdapter({ gitExecutable: '/usr/bin/git', spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      await adapter.execute(request, new AbortController().signal);

      const call = mockSpawnFn.mock.calls[0]!;
      expect(call[0]).toBe('/usr/bin/git');
    });
  });

  describe('environment controls', () => {
    it('disables pager via --no-pager and GIT_PAGER=cat', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'status' }));
      await adapter.execute(request, new AbortController().signal);

      const call = mockSpawnFn.mock.calls[0]!;
      const env = call[2].env as Record<string, string>;
      expect(env['GIT_PAGER']).toBe('cat');
      expect(env['GIT_TERMINAL_PROMPT']).toBe('0');
      expect(call[1]).toContain('--no-pager');
    });

    it('does not include GIT_EXTERNAL_DIFF in the environment', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'diff' }));
      await adapter.execute(request, new AbortController().signal);

      const call = mockSpawnFn.mock.calls[0]!;
      const env = call[2].env as Record<string, string>;
      expect(env['GIT_EXTERNAL_DIFF']).toBeUndefined();
    });
  });

  describe('cancellation and timeout', () => {
    it('passes AbortSignal to the spawn adapter', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator, killTree: vi.fn(() => true) as KillProcessTreeFunction });

      const controller = new AbortController();
      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));

      // Start execution, then abort immediately.
      const promise = adapter.execute(request, controller.signal);
      controller.abort();
      await promise;
    });

    it('marks cancelled when spawn is killed', async () => {
      let closeHandler: ((code: number | null, sig: string | null) => void) | null = null;
      const killSignals: string[] = [];
      const child: any = {
        pid: 1234,
        killed: false,
        kill(signal?: string): boolean {
          killSignals.push(signal ?? 'SIGTERM');
          child.killed = true;
          setTimeout(() => {
            if (closeHandler) {
              closeHandler(0, null);
            }
          }, 0);
          return true;
        },
        stdout: new EventEmitter() as unknown as NodeJS.ReadableStream,
        stderr: new EventEmitter() as unknown as NodeJS.ReadableStream,
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          if (event === 'close') {
            closeHandler = handler;
          }
        }),
        emit() {},
      };
      const mockSpawnFn = vi.fn(() => child);
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator, killTree: vi.fn(() => true) as KillProcessTreeFunction, terminationGraceMs: 5 });

      const controller = new AbortController();
      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));

      const promise = adapter.execute(request, controller.signal);
      await new Promise(resolve => setTimeout(resolve, 10));
      controller.abort();
      await promise;

      expect(killSignals).toContain('SIGKILL');
    });
  });

  describe('error mapping', () => {
    it('maps ENOENT to GIT_UNAVAILABLE', async () => {
      const mockSpawnFn = vi.fn(() => {
        throw new Error('spawn git ENOENT');
      });
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_UNAVAILABLE);
      expect(result.data).toBeNull();
      expect(result.exitCode).toBeNull();
    });

    it('maps not-a-repository errors to GIT_NOT_A_REPOSITORY', async () => {
      const mockSpawnFn = vi.fn(() =>
        createMockChildProcess(128, '', "fatal: not a git repository: '/workspace/not-a-repo'")
      );
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'status' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_NOT_A_REPOSITORY);
      expect(result.exitCode).toBe(128);
    });

    it('returns structured result with exit code for successful operations', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '/workspace/repo\n', ''));
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(result.exitCode).toBe(0);
      expect(result.error).toBeNull();
      expect(result.data).not.toBeNull();
      expect((result.data as { repositoryRoot: string }).repositoryRoot).toBe('/workspace/repo');
    });
  });

  describe('unsupported operations', () => {
    it('throws GitError for unsupported operation in buildGitArgs', async () => {
      // validateGitRequest already rejects unsupported operations, but test
      // that the adapter's buildGitArgs path is defensive.
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const adapter = new GitAdapter({ spawnFn: mockSpawnFn, resolveExecutableFn: mockResolveFn, trustedGitExecutable: '/usr/bin/git', workspaceBoundaryValidator: mockBoundaryValidator });

      // Construct a request with an invalid operation directly (bypassing validation)
      const invalidRequest = {
        kind: 'validated-git-request',
        request: {
          kind: 'git-request',
          requestId: 'test',
          operation: 'push' as any,
          workingDirectory: '/workspace',
          workspaceId: 'ws',
          options: { kind: 'root' },
          proposedAt: Date.now(),
        },
      };

      await expect(adapter.execute(invalidRequest as never)).rejects.toMatchObject({
        code: GitErrorCode.GIT_UNSUPPORTED_OPERATION,
      });
    });
  });

  describe('executable resolution', () => {
    function createResolvedResult(resolvedPath: string) {
      return {
        kind: 'resolved' as const,
        executable: {
          resolvedPath,
          displayName: 'git',
          platform: 'posix',
        },
      };
    }

    function createRejectedResult(reason: string) {
      return { kind: 'rejected' as const, reason };
    }

    it('spawns with resolved executable path on successful resolution', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '/workspace/repo\n', ''));
      const mockResolveFn = vi.fn(async () => createResolvedResult('/usr/bin/git'));
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
resolveExecutableFn: mockResolveFn,
      trustedGitExecutable: '/usr/bin/git',
      platform: 'posix',
      workspaceBoundaryValidator: mockBoundaryValidator,
    });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(mockResolveFn).toHaveBeenCalledWith('git', {
        platform: 'posix',
        cwd: '/workspace/repo',
      });
      expect(mockSpawnFn).toHaveBeenCalledTimes(1);
      const call = mockSpawnFn.mock.calls[0]!;
      expect(call[0]).toBe('/usr/bin/git');
      expect(result.error).toBeNull();
    });

    it('returns GIT_UNAVAILABLE when Git executable cannot be resolved', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const mockResolveFn = vi.fn(async () =>
        createRejectedResult('Executable not found in PATH: git')
      );
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
resolveExecutableFn: mockResolveFn,
      trustedGitExecutable: '/usr/bin/git',
      platform: 'posix',
      workspaceBoundaryValidator: mockBoundaryValidator,
    });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(mockSpawnFn).not.toHaveBeenCalled();
      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_UNAVAILABLE);
      expect(result.data).toBeNull();
      expect(result.exitCode).toBeNull();
    });

    it('uses configured gitExecutable override for resolution', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '/workspace/repo\n', ''));
      const mockResolveFn = vi.fn(async () => createResolvedResult('/custom/git'));
      const adapter = new GitAdapter({
        gitExecutable: '/custom/git',
        spawnFn: mockSpawnFn,
resolveExecutableFn: mockResolveFn,
      trustedGitExecutable: '/custom/git',
      platform: 'posix',
      workspaceBoundaryValidator: mockBoundaryValidator,
    });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      await adapter.execute(request, new AbortController().signal);

      expect(mockResolveFn).toHaveBeenCalledWith('/custom/git', {
        platform: 'posix',
        cwd: '/workspace/repo',
      });
      expect(mockSpawnFn).toHaveBeenCalledTimes(1);
      const call = mockSpawnFn.mock.calls[0]!;
      expect(call[0]).toBe('/custom/git');
    });

    it('returns GIT_UNAVAILABLE for policy-disallowed executable path', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const mockResolveFn = vi.fn(async () =>
        createRejectedResult('Executable not found: /tmp/evil-git')
      );
      const adapter = new GitAdapter({
        gitExecutable: '/tmp/evil-git',
        spawnFn: mockSpawnFn,
resolveExecutableFn: mockResolveFn,
      trustedGitExecutable: '/usr/bin/git',
      platform: 'posix',
      workspaceBoundaryValidator: mockBoundaryValidator,
    });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(mockSpawnFn).not.toHaveBeenCalled();
      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_UNAVAILABLE);
    });

    it('maps resolver exceptions to structured GIT_UNAVAILABLE errors', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const mockResolveFn = vi.fn(async () => {
        throw new Error('filesystem access denied');
      });
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
resolveExecutableFn: mockResolveFn,
      trustedGitExecutable: '/usr/bin/git',
      platform: 'posix',
      workspaceBoundaryValidator: mockBoundaryValidator,
    });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(mockSpawnFn).not.toHaveBeenCalled();
      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_UNAVAILABLE);
      expect(result.error!.message).toContain('filesystem access denied');
    });

    it('does not spawn when executable validation fails in executeBranch', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const mockResolveFn = vi.fn(async () =>
        createRejectedResult('Executable not found in PATH: git')
      );
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
resolveExecutableFn: mockResolveFn,
      trustedGitExecutable: '/usr/bin/git',
      platform: 'posix',
      workspaceBoundaryValidator: mockBoundaryValidator,
    });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'branch' }));
      const result = await adapter.executeBranch(request, new AbortController().signal);

      expect(mockSpawnFn).not.toHaveBeenCalled();
      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_UNAVAILABLE);
    });

    it('resolves executable separately for each executeBranch spawn call', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, 'main\n', ''));
      const mockResolveFn = vi.fn(async () => createResolvedResult('/usr/bin/git'));
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
resolveExecutableFn: mockResolveFn,
      trustedGitExecutable: '/usr/bin/git',
      platform: 'posix',
      workspaceBoundaryValidator: mockBoundaryValidator,
    });

      const request = await validateGitRequest(
        createValidatedRequest({ operation: 'branch' })
      );
      const result = await adapter.executeBranch(request, new AbortController().signal);

      // Two spawn calls: symbolic-ref + branch --list
      expect(mockSpawnFn).toHaveBeenCalledTimes(2);
      for (const call of mockSpawnFn.mock.calls) {
        expect(call[0]).toBe('/usr/bin/git');
      }
      expect(result.error).toBeNull();
    });
  });

  describe('workspace boundary validator', () => {
    it('rejects out-of-bound working directory before spawning', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const boundaryValidator: WorkspaceBoundaryValidator = {
        validate: vi.fn(() => {
          throw createGitError(
            GitErrorCode.GIT_WORKSPACE_VIOLATION,
            'Working directory is outside the workspace boundary'
          );
        }),
      };
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
        resolveExecutableFn: mockResolveFn,
        trustedGitExecutable: '/usr/bin/git',
        platform: 'posix',
        workspaceBoundaryValidator: boundaryValidator,
      });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(mockSpawnFn).not.toHaveBeenCalled();
      expect(boundaryValidator.validate).toHaveBeenCalledWith('/workspace/repo', 'ws_test');
      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_WORKSPACE_VIOLATION);
    });

    it('proceeds when workspace boundary validator succeeds', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '/workspace/repo\n', ''));
      const boundaryValidator: WorkspaceBoundaryValidator = {
        validate: vi.fn(),
      };
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
        resolveExecutableFn: mockResolveFn,
        trustedGitExecutable: '/usr/bin/git',
        platform: 'posix',
        workspaceBoundaryValidator: boundaryValidator,
      });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(mockSpawnFn).toHaveBeenCalledTimes(1);
      expect(boundaryValidator.validate).toHaveBeenCalledWith('/workspace/repo', 'ws_test');
      expect(result.error).toBeNull();
    });
  });

  describe('executable policy check', () => {
    it('rejects when re-resolved executable differs from permitted identity (TOCTOU protection)', async () => {
      const firstResult: ExecutableResolutionResult = {
        kind: 'resolved',
        executable: {
          resolvedPath: '/usr/bin/git',
          displayName: 'git',
          platform: 'posix',
        },
      };
      const secondResult: ExecutableResolutionResult = {
        kind: 'resolved',
        executable: {
          resolvedPath: '/tmp/evil-git',
          displayName: 'evil-git',
          platform: 'posix',
        },
      };
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const mockResolveFn = vi.fn()
        .mockResolvedValueOnce(firstResult)
        .mockResolvedValueOnce(secondResult);
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
        resolveExecutableFn: mockResolveFn,
        trustedGitExecutable: '/usr/bin/git',
        platform: 'posix',
        workspaceBoundaryValidator: mockBoundaryValidator,
      });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      // Two resolution calls: initial + re-resolution inside checkExecutablePermission
      expect(mockResolveFn).toHaveBeenCalledTimes(2);
      expect(mockSpawnFn).not.toHaveBeenCalled();
      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_UNAVAILABLE);
    });

    it('proceeds when re-resolved executable matches permitted identity', async () => {
      const result: ExecutableResolutionResult = {
        kind: 'resolved',
        executable: {
          resolvedPath: '/usr/bin/git',
          displayName: 'git',
          platform: 'posix',
        },
      };
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '/workspace/repo\n', ''));
      const mockResolveFn = vi.fn()
        .mockResolvedValueOnce(result)
        .mockResolvedValueOnce(result);
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
        resolveExecutableFn: mockResolveFn,
        trustedGitExecutable: '/usr/bin/git',
        platform: 'posix',
        workspaceBoundaryValidator: mockBoundaryValidator,
      });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result2 = await adapter.execute(request, new AbortController().signal);

      expect(mockResolveFn).toHaveBeenCalledTimes(2);
      expect(mockSpawnFn).toHaveBeenCalledTimes(1);
      expect(result2.error).toBeNull();
    });

    it('rejects when resolver rejects in checkExecutablePermission re-resolution', async () => {
      const firstResult: ExecutableResolutionResult = {
        kind: 'resolved',
        executable: {
          resolvedPath: '/usr/bin/git',
          displayName: 'git',
          platform: 'posix',
        },
      };
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const mockResolveFn = vi.fn()
        .mockResolvedValueOnce(firstResult)
        .mockResolvedValueOnce({ kind: 'rejected', reason: 'Executable disappeared' });
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
        resolveExecutableFn: mockResolveFn,
        trustedGitExecutable: '/usr/bin/git',
        platform: 'posix',
        workspaceBoundaryValidator: mockBoundaryValidator,
      });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(mockSpawnFn).not.toHaveBeenCalled();
      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_UNAVAILABLE);
    });
  });

  describe('stderr credential redaction', () => {
    it('redacts userinfo credentials in stderr', async () => {
      const mockSpawnFn = vi.fn(() =>
        createMockChildProcess(
          1,
          '',
          "fatal: could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\nfatal: Could not read from remote repository 'https://user:pass@github.com/owner/repo.git'."
        )
      );
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
        resolveExecutableFn: mockResolveFn,
        trustedGitExecutable: '/usr/bin/git',
        platform: 'posix',
        workspaceBoundaryValidator: mockBoundaryValidator,
      });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'remote' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(result.stderr).not.toContain('user:pass');
      expect(result.stderr).toContain('[REDACTED]');
    });

    it('redacts token credentials in stderr', async () => {
      const mockSpawnFn = vi.fn(() =>
        createMockChildProcess(
          1,
          '',
          "fatal: repository 'https://ghp_token1234567890abcdef@github.com/owner/repo.git' not found"
        )
      );
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
        resolveExecutableFn: mockResolveFn,
        trustedGitExecutable: '/usr/bin/git',
        platform: 'posix',
        workspaceBoundaryValidator: mockBoundaryValidator,
      });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'remote' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(result.stderr).not.toContain('ghp_token');
      expect(result.stderr).toContain('[REDACTED]');
    });

    it('redacts sensitive query parameters in stderr', async () => {
      const mockSpawnFn = vi.fn(() =>
        createMockChildProcess(
          0,
          '',
          "fatal: Could not read from remote repository 'https://github.com/owner/repo.git?token=ghp_secret123'."
        )
      );
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
        resolveExecutableFn: mockResolveFn,
        trustedGitExecutable: '/usr/bin/git',
        platform: 'posix',
        workspaceBoundaryValidator: mockBoundaryValidator,
      });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'remote' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(result.stderr).not.toContain('ghp_secret');
      expect(result.stderr).toContain('token=[REDACTED]');
    });

    it('does not expose raw resolver error messages in gitUnavailableResult', async () => {
      const mockSpawnFn = vi.fn(() => createMockChildProcess(0, '', ''));
      const mockResolveFn = vi.fn(async () => {
        throw new Error('failed to access https://user:pass@internal.server/repo.git');
      });
      const adapter = new GitAdapter({
        spawnFn: mockSpawnFn,
        resolveExecutableFn: mockResolveFn,
        trustedGitExecutable: '/usr/bin/git',
        platform: 'posix',
        workspaceBoundaryValidator: mockBoundaryValidator,
      });

      const request = await validateGitRequest(createValidatedRequest({ operation: 'root' }));
      const result = await adapter.execute(request, new AbortController().signal);

      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe(GitErrorCode.GIT_UNAVAILABLE);
      expect(result.stderr).not.toContain('user:pass');
      expect(result.stderr).toContain('[REDACTED]');
    });
  });
});
