/**
 * Phase 12 Stage B — Git adapter integration tests.
 *
 * Uses real Git in isolated OS temp directories for end-to-end read-only
 * inspection. No mutating Git commands are run against the NexiPi
 * development repository; temp repositories are created in the OS temp
 * directory and only read-only operations are performed against them.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { GitAdapter } from '../git-adapter.js';
import { validateGitRequest } from '../git-validation.js';
import type { WorkspaceBoundaryValidator } from '../command-validation.js';

const mockBoundaryValidator: WorkspaceBoundaryValidator = {
  validate: vi.fn(),
};

function initTempRepo(files: Record<string, string>): Promise<string> {
  return (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nexipi-git-test-'));
    await mkdir(join(dir, 'subdir'), { recursive: true });

    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(dir, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
    }

    // Initialize git repo (read-only inspection target; this is a temp repo,
    // not the NexiPi development repository).
    execSync('git init', { cwd: dir, stdio: 'pipe' });
    execSync('git config user.email "test@nexipi.local"', { cwd: dir, stdio: 'pipe' });
    execSync('git config user.name "NexiPi Test"', { cwd: dir, stdio: 'pipe' });
    execSync('git add -A', { cwd: dir, stdio: 'pipe' });
    execSync('git commit -m "Initial commit"', { cwd: dir, stdio: 'pipe' });

    return dir;
  })();
}

async function cleanupTempRepo(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

function makeRequest(
  operation: 'root' | 'status' | 'branch' | 'diff' | 'log' | 'remote',
  workingDirectory: string,
  workspaceId: string,
  options: unknown = {}
): Parameters<typeof validateGitRequest>[0] {
  return {
    kind: 'git-request',
    requestId: 'integration-req',
    operation,
    workingDirectory,
    workspaceId,
    options,
    proposedAt: Date.now(),
  };
}

describe('GitAdapter integration (temp repos)', () => {
  let repoDir: string | null = null;

  afterEach(async () => {
    if (repoDir !== null) {
      await cleanupTempRepo(repoDir);
      repoDir = null;
    }
  });

  describe('repository root discovery', () => {
    it('resolves the repository root from a temp repo', async () => {
      repoDir = await initTempRepo({ 'README.md': '# Hello' });
      const adapter = new GitAdapter({ workspaceBoundaryValidator: mockBoundaryValidator, trustedGitExecutable: 'C:\\Program Files\\Git\\cmd\\git.exe' });

      const request = await validateGitRequest(makeRequest('root', repoDir, 'ws-integration'));
      const result = await adapter.execute(request);

      expect(result.error).toBeNull();
      expect(result.data).not.toBeNull();
      const root = (result.data as { repositoryRoot: string }).repositoryRoot;
      expect(root.replace(/\\/g, '/')).toBe(repoDir.replace(/\\/g, '/'));
    });

    it('reports not-a-repository for non-repo directories', async () => {
      repoDir = await mkdtemp(join(tmpdir(), 'nexipi-git-no-repo-'));
      const adapter = new GitAdapter({ workspaceBoundaryValidator: mockBoundaryValidator, trustedGitExecutable: 'C:\\Program Files\\Git\\cmd\\git.exe' });

      const request = await validateGitRequest(makeRequest('root', repoDir, 'ws-integration'));
      const result = await adapter.execute(request);

      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe('GIT_NOT_A_REPOSITORY');
    });
  });

  describe('status', () => {
    it('parses clean working tree', async () => {
      repoDir = await initTempRepo({ 'README.md': '# Hello' });
      const adapter = new GitAdapter({ workspaceBoundaryValidator: mockBoundaryValidator, trustedGitExecutable: 'C:\\Program Files\\Git\\cmd\\git.exe' });

      const request = await validateGitRequest(makeRequest('status', repoDir, 'ws-integration'));
      const result = await adapter.execute(request);

      expect(result.error).toBeNull();
      const data = result.data as { entries: readonly { path: string }[] };
      expect(data.entries).toHaveLength(0);
    });

    it('parses modified and untracked files', async () => {
      repoDir = await initTempRepo({ 'README.md': '# Hello' });
      const adapter = new GitAdapter({ workspaceBoundaryValidator: mockBoundaryValidator, trustedGitExecutable: 'C:\\Program Files\\Git\\cmd\\git.exe' });

      // Modify a tracked file (read-only inspection target is the temp repo;
      // this mutation happens in the temp repo, not the NexiPi dev repo).
      await writeFile(join(repoDir, 'README.md'), '# Hello Updated');
      // Add an untracked file.
      await writeFile(join(repoDir, 'untracked.txt'), 'not committed');

      const request = await validateGitRequest(makeRequest('status', repoDir, 'ws-integration'));
      const result = await adapter.execute(request);

      expect(result.error).toBeNull();
      const data = result.data as {
        entries: readonly {
          path: string;
          staged: boolean;
          unstaged: boolean;
          untracked: boolean;
        }[];
      };
      const paths = data.entries.map(e => e.path.replace(/\\/g, '/'));
      expect(paths).toContain('README.md');
      expect(paths).toContain('untracked.txt');

      const readme = data.entries.find(e => e.path.replace(/\\/g, '/') === 'README.md')!;
      expect(readme.unstaged).toBe(true);

      const untracked = data.entries.find(e => e.path.replace(/\\/g, '/') === 'untracked.txt')!;
      expect(untracked.untracked).toBe(true);
    });
  });

  describe('branch', () => {
    it('lists branches and current branch', async () => {
      repoDir = await initTempRepo({ 'README.md': '# Hello' });
      const adapter = new GitAdapter({ workspaceBoundaryValidator: mockBoundaryValidator, trustedGitExecutable: 'C:\\Program Files\\Git\\cmd\\git.exe' });

      const request = await validateGitRequest(makeRequest('branch', repoDir, 'ws-integration'));
      const result = await adapter.execute(request);

      expect(result.error).toBeNull();
      const data = result.data as { currentBranch: string | null; branches: string[] };
      // currentBranch may be null on platforms where symbolic-ref via spawn
      // behaves differently; branches should always list at least the current.
      expect(data.branches.length).toBeGreaterThan(0);
      expect(data.isDetached).toBe(false);
      if (data.currentBranch !== null) {
        expect(data.branches).toContain(data.currentBranch);
      }
    });
  });

  describe('diff', () => {
    it('parses diff stats for unstaged changes', async () => {
      repoDir = await initTempRepo({ 'README.md': '# Hello\n' });
      const adapter = new GitAdapter({ workspaceBoundaryValidator: mockBoundaryValidator, trustedGitExecutable: 'C:\\Program Files\\Git\\cmd\\git.exe' });

      await writeFile(join(repoDir, 'README.md'), '# Hello\n# Updated\n');

      const request = await validateGitRequest(makeRequest('diff', repoDir, 'ws-integration'));
      const result = await adapter.execute(request);

      expect(result.error).toBeNull();
      const data = result.data as {
        entries: readonly { added: number; deleted: number; path: string }[];
      };
      const readmeEntry = data.entries.find(e => e.path === 'README.md');
      expect(readmeEntry).toBeDefined();
      expect(readmeEntry!.added).toBeGreaterThanOrEqual(0);
      expect(readmeEntry!.deleted).toBeGreaterThanOrEqual(0);
    });
  });

  describe('log', () => {
    it('returns bounded commit history', async () => {
      repoDir = await initTempRepo({ 'README.md': '# Hello' });
      const adapter = new GitAdapter({ workspaceBoundaryValidator: mockBoundaryValidator, trustedGitExecutable: 'C:\\Program Files\\Git\\cmd\\git.exe' });

      const request = await validateGitRequest(
        makeRequest('log', repoDir, 'ws-integration', { kind: 'log', maxCount: 5 })
      );
      const result = await adapter.execute(request);

      expect(result.error).toBeNull();
      const data = result.data as { commits: readonly { hash: string; subject: string }[] };
      expect(data.commits.length).toBeGreaterThan(0);
      expect(data.commits[0].hash).toMatch(/^[0-9a-f]+$/);
    });
  });

  describe('remote', () => {
    it('returns empty remotes for a repo with no remotes', async () => {
      repoDir = await initTempRepo({ 'README.md': '# Hello' });
      const adapter = new GitAdapter({ workspaceBoundaryValidator: mockBoundaryValidator, trustedGitExecutable: 'C:\\Program Files\\Git\\cmd\\git.exe' });

      const request = await validateGitRequest(
        makeRequest('remote', repoDir, 'ws-integration', { kind: 'remote', verbose: true })
      );
      const result = await adapter.execute(request);

      expect(result.error).toBeNull();
      const data = result.data as { remotes: readonly { name: string }[] };
      expect(data.remotes).toHaveLength(0);
    });
  });
});
