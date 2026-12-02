/**
 * Phase 12 Stage B — Git request validation unit tests.
 *
 * Tests structural validation of Git inspection requests: workspace identity,
 * working directory, workspace boundary containment, operation-specific
 * options, and rejection of unsupported/mutating operations.
 */

import { describe, it, expect, vi } from 'vitest';
import { validateGitRequest } from '../git-validation.js';
import { GitErrorCode, createGitError, isGitError } from '../git-errors.js';
import type { GitRequest } from '../git-contracts.js';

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
  };
}

describe('validateGitRequest', () => {
  describe('request shape', () => {
    it('rejects non-git-request kind', async () => {
      await expect(validateGitRequest({ kind: 'not-git-request' as never })).rejects.toMatchObject({
        code: GitErrorCode.GIT_INVALID_REQUEST,
      });
    });

    it('rejects unsupported operations', async () => {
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
        'branch',
      ] as const) {
        // 'branch' is supported as a read-only operation; skip it.
        if (op === 'branch') continue;
        await expect(
          validateGitRequest(makeRequest({ operation: op as never }))
        ).rejects.toMatchObject({
          code: GitErrorCode.GIT_UNSUPPORTED_OPERATION,
        });
      }
    });

    it('accepts all read-only operations', async () => {
      for (const op of ['root', 'status', 'branch', 'diff', 'log', 'remote']) {
        const result = await validateGitRequest(
          makeRequest({ operation: op, options: op === 'log' ? { maxCount: 5 } : {} })
        );
        expect(result.kind).toBe('validated-git-request');
        expect(result.request.operation).toBe(op);
      }
    });
  });

  describe('workspace identity', () => {
    it('rejects empty workspaceId', async () => {
      await expect(validateGitRequest(makeRequest({ workspaceId: '' }))).rejects.toMatchObject({
        code: GitErrorCode.GIT_INVALID_REQUEST,
      });
    });

    it('rejects missing workspaceId', async () => {
      await expect(
        validateGitRequest(makeRequest({ workspaceId: undefined as never }))
      ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
    });

    it('accepts non-empty workspaceId', async () => {
      const result = await validateGitRequest(makeRequest({ workspaceId: 'ws_custom' }));
      expect(result.request.workspaceId).toBe('ws_custom');
    });
  });

  describe('working directory', () => {
    it('rejects relative paths', async () => {
      await expect(
        validateGitRequest(makeRequest({ workingDirectory: 'relative/path' }))
      ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
    });

    it('rejects paths with null bytes', async () => {
      await expect(
        validateGitRequest(makeRequest({ workingDirectory: '/workspace\0/repo' }))
      ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
    });

    it('rejects path traversal components', async () => {
      await expect(
        validateGitRequest(makeRequest({ workingDirectory: '/workspace/../outside' }))
      ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
    });

    it('rejects whitespace-only paths', async () => {
      await expect(
        validateGitRequest(makeRequest({ workingDirectory: '   ' }))
      ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
    });

    it('rejects missing workingDirectory', async () => {
      await expect(
        validateGitRequest(makeRequest({ workingDirectory: undefined as never }))
      ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
    });

    it('accepts absolute paths without traversal', async () => {
      const result = await validateGitRequest(
        makeRequest({ workingDirectory: '/workspace/my-repo' })
      );
      expect(result.request.workingDirectory).toBe('/workspace/my-repo');
    });

    it('normalizes paths (removes duplicate slashes, resolves .)', async () => {
      const result = await validateGitRequest(
        makeRequest({ workingDirectory: '/workspace//repo/./sub' })
      );
      expect(result.request.workingDirectory).toBe('/workspace/repo/sub');
    });
  });

  describe('workspace boundary', () => {
    it('rejects when boundary validator throws', async () => {
      const boundaryValidator = {
        validate: vi.fn(() => {
          throw new Error('Outside workspace boundary');
        }),
      };

      await expect(
        validateGitRequest(
          makeRequest({ workingDirectory: '/outside/repo' }),
          {},
          boundaryValidator as never
        )
      ).rejects.toMatchObject({ code: GitErrorCode.GIT_WORKSPACE_VIOLATION });
    });

    it('passes when boundary validator succeeds', async () => {
      const boundaryValidator = {
        validate: vi.fn(() => undefined),
      };

      const result = await validateGitRequest(makeRequest(), {}, boundaryValidator as never);
      expect(result.kind).toBe('validated-git-request');
      expect(boundaryValidator.validate).toHaveBeenCalledWith('/workspace/repo', 'ws-1');
    });
  });

  describe('operation-specific options', () => {
    describe('status pathspecs', () => {
      it('accepts valid pathspecs', async () => {
        const result = await validateGitRequest(
          makeRequest({
            operation: 'status',
            options: { kind: 'status', pathspec: ['src/file.ts', 'lib/'] },
          })
        );
        expect((result.request.options as { pathspec: string[] }).pathspec).toEqual([
          'src/file.ts',
          'lib/',
        ]);
      });

      it('rejects empty pathspec array items', async () => {
        await expect(
          validateGitRequest(
            makeRequest({
              operation: 'status',
              options: { kind: 'status', pathspec: [''] },
            })
          )
        ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
      });

      it('rejects pathspecs with null bytes', async () => {
        await expect(
          validateGitRequest(
            makeRequest({
              operation: 'status',
              options: { kind: 'status', pathspec: ['file\0.ts'] },
            })
          )
        ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
      });

      it('rejects pathspecs with traversal components', async () => {
        await expect(
          validateGitRequest(
            makeRequest({
              operation: 'status',
              options: { kind: 'status', pathspec: ['../outside.ts'] },
            })
          )
        ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
      });

      it('rejects pathspecs starting with - (option injection)', async () => {
        await expect(
          validateGitRequest(
            makeRequest({
              operation: 'status',
              options: { kind: 'status', pathspec: ['-amend'] },
            })
          )
        ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
      });

      it('rejects too many pathspecs', async () => {
        const pathspecs = Array.from({ length: 11 }, (_, i) => `file${i}.ts`);
        await expect(
          validateGitRequest(
            makeRequest({
              operation: 'status',
              options: { kind: 'status', pathspec: pathspecs },
            })
          )
        ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
      });

      it('accepts no pathspecs', async () => {
        const result = await validateGitRequest(
          makeRequest({ operation: 'status', options: { kind: 'status' } })
        );
        expect((result.request.options as { pathspec: string[] }).pathspec).toEqual([]);
      });
    });

    describe('log maxCount', () => {
      it('accepts valid maxCount', async () => {
        const result = await validateGitRequest(
          makeRequest({
            operation: 'log',
            options: { kind: 'log', maxCount: 10 },
          })
        );
        expect((result.request.options as { maxCount: number }).maxCount).toBe(10);
      });

      it('rejects non-integer maxCount', async () => {
        await expect(
          validateGitRequest(
            makeRequest({
              operation: 'log',
              options: { kind: 'log', maxCount: 3.5 },
            })
          )
        ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
      });

      it('rejects zero maxCount', async () => {
        await expect(
          validateGitRequest(
            makeRequest({
              operation: 'log',
              options: { kind: 'log', maxCount: 0 },
            })
          )
        ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
      });

      it('rejects negative maxCount', async () => {
        await expect(
          validateGitRequest(
            makeRequest({
              operation: 'log',
              options: { kind: 'log', maxCount: -5 },
            })
          )
        ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
      });

      it('rejects maxCount above limit', async () => {
        await expect(
          validateGitRequest(
            makeRequest({
              operation: 'log',
              options: { kind: 'log', maxCount: 9999 },
            })
          )
        ).rejects.toMatchObject({ code: GitErrorCode.GIT_INVALID_REQUEST });
      });
    });

    describe('diff staged', () => {
      it('accepts staged flag', async () => {
        const result = await validateGitRequest(
          makeRequest({
            operation: 'diff',
            options: { kind: 'diff', staged: true },
          })
        );
        expect((result.request.options as { staged: boolean }).staged).toBe(true);
      });

      it('defaults staged to false', async () => {
        const result = await validateGitRequest(
          makeRequest({ operation: 'diff', options: { kind: 'diff' } })
        );
        expect((result.request.options as { staged: boolean }).staged).toBe(false);
      });
    });

    describe('branch verbose', () => {
      it('accepts verbose flag', async () => {
        const result = await validateGitRequest(
          makeRequest({
            operation: 'branch',
            options: { kind: 'branch', verbose: true },
          })
        );
        expect((result.request.options as { verbose: boolean }).verbose).toBe(true);
      });
    });

    describe('remote verbose', () => {
      it('accepts verbose flag', async () => {
        const result = await validateGitRequest(
          makeRequest({
            operation: 'remote',
            options: { kind: 'remote', verbose: true },
          })
        );
        expect((result.request.options as { verbose: boolean }).verbose).toBe(true);
      });
    });
  });

  describe('validated output structure', () => {
    it('returns a validated-git-request wrapper', async () => {
      const result = await validateGitRequest(makeRequest());
      expect(result.kind).toBe('validated-git-request');
      expect(result.request.kind).toBe('git-request');
      expect(result.request.requestId).toBe('req-1');
    });

    it('does not mutate the input request', async () => {
      const input = makeRequest();
      const inputWorkingDir = input.workingDirectory;
      await validateGitRequest(input);
      expect(input.workingDirectory).toBe(inputWorkingDir);
    });
  });
});
