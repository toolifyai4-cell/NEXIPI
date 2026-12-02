/**
 * Phase 12 Stage B — Git output parsing unit tests.
 *
 * Tests structured parsing of machine-readable Git output formats:
 *   - `git rev-parse --show-toplevel` (repository root)
 *   - `git status --porcelain=v2` (status entries)
 *   - `git branch --list` + `git symbolic-ref` (branches)
 *   - `git diff --numstat` (diff stats)
 *   - `git log --format=...` (commit history)
 *   - `git remote -v` (remotes with credential redaction)
 *
 * Edge cases: empty repositories, detached HEAD, unborn branches, renamed
 * and untracked files, unusual filenames (spaces/newlines), malformed output,
 * truncated output.
 */

import { describe, it, expect } from 'vitest';
import {
  parseRepositoryRoot,
  parseStatusPorcelainV2,
  parseCurrentBranch,
  buildBranchData,
  parseDiffNumstat,
  parseLogFormat,
  parseRemoteVerbose,
  redactRemoteUrl,
  isNotARepositoryError,
  isGitUnavailableError,
} from '../git-parsing.js';
import { GitErrorCode, createGitError } from '../git-errors.js';

describe('redactRemoteUrl', () => {
  it('redacts username:password in HTTPS URLs', () => {
    expect(redactRemoteUrl('https://user:pass@github.com/owner/repo.git')).toBe(
      'https://[REDACTED]@github.com/owner/repo.git'
    );
  });

  it('redacts token in HTTPS URLs', () => {
    expect(redactRemoteUrl('https://ghp_token123@github.com/owner/repo.git')).toBe(
      'https://[REDACTED]@github.com/owner/repo.git'
    );
  });

  it('leaves credential-free URLs unchanged', () => {
    expect(redactRemoteUrl('https://github.com/owner/repo.git')).toBe(
      'https://github.com/owner/repo.git'
    );
  });

  it('leaves SSH URLs unchanged (no embedded credentials)', () => {
    expect(redactRemoteUrl('git@github.com:owner/repo.git')).toBe('git@github.com:owner/repo.git');
  });

  it('handles URLs without credentials', () => {
    expect(redactRemoteUrl('https://github.com/org/repo.git')).toBe(
      'https://github.com/org/repo.git'
    );
  });

  it('redacts sensitive query parameters (token)', () => {
    expect(redactRemoteUrl('https://github.com/owner/repo.git?token=ghp_secret123')).toBe(
      'https://github.com/owner/repo.git?token=[REDACTED]'
    );
  });

  it('redacts access_token query parameter', () => {
    expect(
      redactRemoteUrl('https://github.com/owner/repo.git?access_token=abc123def456')
    ).toBe('https://github.com/owner/repo.git?access_token=[REDACTED]');
  });

  it('redacts password query parameter', () => {
    expect(redactRemoteUrl('https://example.com/repo.git?password=secret123')).toBe(
      'https://example.com/repo.git?password=[REDACTED]'
    );
  });

  it('redacts multiple sensitive query parameters', () => {
    expect(
      redactRemoteUrl(
        'https://github.com/owner/repo.git?token=abc123&other=keep&access_token=xyz789'
      )
    ).toBe('https://github.com/owner/repo.git?token=[REDACTED]&other=keep&access_token=[REDACTED]');
  });

  it('matches sensitive parameter names case-insensitively', () => {
    expect(
      redactRemoteUrl('https://github.com/owner/repo.git?TOKEN=abc&Access_Token=def')
    ).toBe('https://github.com/owner/repo.git?TOKEN=[REDACTED]&Access_Token=[REDACTED]');
  });

  it('preserves non-sensitive query parameters', () => {
    expect(redactRemoteUrl('https://github.com/owner/repo.git?ref=main&page=1')).toBe(
      'https://github.com/owner/repo.git?ref=main&page=1'
    );
  });

  it('redacts both userinfo credentials and sensitive query parameters', () => {
    expect(
      redactRemoteUrl('https://user:pass@github.com/owner/repo.git?token=secret')
    ).toBe('https://[REDACTED]@github.com/owner/repo.git?token=[REDACTED]');
  });

  it('handles URL-encoded sensitive values', () => {
    expect(
      redactRemoteUrl('https://github.com/owner/repo.git?token=ghp%5Fsecret%5F123')
    ).toBe('https://github.com/owner/repo.git?token=[REDACTED]');
  });
});

describe('parseRepositoryRoot', () => {
  it('parses a single absolute path', () => {
    const result = parseRepositoryRoot('/workspace/repo\n');
    expect(result.repositoryRoot).toBe('/workspace/repo');
  });

  it('trims whitespace', () => {
    const result = parseRepositoryRoot('  /workspace/repo  \n');
    expect(result.repositoryRoot).toBe('/workspace/repo');
  });

  it('throws on empty output', () => {
    let error: Error | null = null;
    try {
      parseRepositoryRoot('');
    } catch (e) {
      error = e as Error;
    }
    expect(error).not.toBeNull();
    expect((error as { code: string }).code).toBe(GitErrorCode.GIT_NOT_A_REPOSITORY);
  });

  it('throws on whitespace-only output', () => {
    let error: Error | null = null;
    try {
      parseRepositoryRoot('   \n');
    } catch (e) {
      error = e as Error;
    }
    expect(error).not.toBeNull();
    expect((error as { code: string }).code).toBe(GitErrorCode.GIT_NOT_A_REPOSITORY);
  });
});

describe('parseStatusPorcelainV2', () => {
  it('parses modified and staged files', () => {
    const output = `1 M  100644 100644 100644 100644 - abc123 abc123 src/file.ts
1  M 100644 100644 100644 100644 - abc123 def456 src/other.ts
`;
    const result = parseStatusPorcelainV2(output, false);
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({
      indexStatus: 'M',
      worktreeStatus: ' ',
      path: 'src/file.ts',
      staged: true,
      unstaged: false,
      untracked: false,
    });
    expect(result.entries[1]).toMatchObject({
      indexStatus: ' ',
      worktreeStatus: 'M',
      path: 'src/other.ts',
      staged: false,
      unstaged: true,
    });
    expect(result.truncated).toBe(false);
  });

  it('parses untracked files', () => {
    const output = `1 ?? 000000 000000 000000 000000 - - - new-file.txt
`;
    const result = parseStatusPorcelainV2(output, false);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].untracked).toBe(true);
    expect(result.entries[0].path).toBe('new-file.txt');
  });

  it('parses renamed files', () => {
    const output = `1 R. 100644 100644 100644 100644 - abc123 abc123 old-name.ts
`;
    const result = parseStatusPorcelainV2(output, false);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].renamed).toBe(true);
    expect(result.entries[0].path).toBe('old-name.ts');
  });

  it('handles paths with spaces', () => {
    const output = `1 M  100644 100644 100644 100644 - abc123 abc123 "src/file with spaces.ts"
`;
    const result = parseStatusPorcelainV2(output, false);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].path).toBe('src/file with spaces.ts');
  });

  it('handles C-style quoted paths', () => {
    const output = `1 M. 100644 100644 100644 100644 - abc123 abc123 "src/file with \"quote\".ts"
`;
    const result = parseStatusPorcelainV2(output, false);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].path).toBe('src/file with "quote".ts');
  });

  it('handles paths with newlines (C-style quoted)', () => {
    const output = `1 M. 100644 100644 100644 100644 - abc123 abc123 "src/file\\nwith\\nnewlines.ts"
`;
    const result = parseStatusPorcelainV2(output, false);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].path).toBe('src/file\nwith\nnewlines.ts');
  });

  it('parses empty status output', () => {
    const result = parseStatusPorcelainV2('', false);
    expect(result.entries).toHaveLength(0);
    expect(result.truncated).toBe(false);
  });

  it('flags truncation when stdoutTruncated is true', () => {
    const result = parseStatusPorcelainV2('', true);
    expect(result.truncated).toBe(true);
  });

  it('skips non-v2 lines (defensive)', () => {
    const output = `# some comment\n1 M. 100644 100644 100644 100644 - abc123 abc123 file.ts\n`;
    const result = parseStatusPorcelainV2(output, false);
    expect(result.entries).toHaveLength(1);
  });
});

describe('parseCurrentBranch', () => {
  it('parses a normal branch name', () => {
    const result = parseCurrentBranch('main\n');
    expect(result.currentBranch).toBe('main');
    expect(result.isDetached).toBe(false);
  });

  it('returns null for detached HEAD (empty output)', () => {
    const result = parseCurrentBranch('');
    expect(result.currentBranch).toBe(null);
    expect(result.isDetached).toBe(true);
  });

  it('trims whitespace', () => {
    const result = parseCurrentBranch('  feature-branch  \n');
    expect(result.currentBranch).toBe('feature-branch');
    expect(result.isDetached).toBe(false);
  });
});

describe('buildBranchData', () => {
  it('combines current branch and branch list', () => {
    const result = buildBranchData('main\n', 0, 'main\nfeature\n', false);
    expect(result.currentBranch).toBe('main');
    expect(result.isDetached).toBe(false);
    expect(result.branches).toEqual(['main', 'feature']);
  });

  it('handles detached HEAD (non-zero exit code)', () => {
    const result = buildBranchData('', 1, 'main\nfeature\n', false);
    expect(result.currentBranch).toBe(null);
    expect(result.isDetached).toBe(true);
    expect(result.branches).toEqual(['main', 'feature']);
  });

  it('handles detached HEAD (null exit code)', () => {
    const result = buildBranchData('', null, 'main\n', false);
    expect(result.currentBranch).toBe(null);
    expect(result.isDetached).toBe(true);
  });

  it('handles unborn branch', () => {
    const result = buildBranchData('', 1, '', false);
    expect(result.currentBranch).toBe(null);
    expect(result.isDetached).toBe(true);
    expect(result.branches).toEqual([]);
  });
});

describe('parseDiffNumstat', () => {
  it('parses added and deleted line counts', () => {
    const output = `10\t5\tsrc/file.ts
3\t0\tsrc/new.ts
0\t7\tsrc/deleted.ts
`;
    const result = parseDiffNumstat(output, false);
    expect(result.entries).toHaveLength(3);
    expect(result.entries[0]).toMatchObject({ added: 10, deleted: 5, path: 'src/file.ts' });
    expect(result.entries[1]).toMatchObject({ added: 3, deleted: 0, path: 'src/new.ts' });
    expect(result.entries[2]).toMatchObject({ added: 0, deleted: 7, path: 'src/deleted.ts' });
    expect(result.totalAdded).toBe(13);
    expect(result.totalDeleted).toBe(12);
  });

  it('skips binary files (shown as -)', () => {
    const output = `-\t-\tsrc/binary.bin
10\t5\tsrc/file.ts
`;
    const result = parseDiffNumstat(output, false);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].path).toBe('src/file.ts');
  });

  it('handles paths with spaces', () => {
    const output = `10\t5\tsrc/file with spaces.ts
`;
    const result = parseDiffNumstat(output, false);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].path).toBe('src/file with spaces.ts');
  });

  it('parses empty output', () => {
    const result = parseDiffNumstat('', false);
    expect(result.entries).toHaveLength(0);
    expect(result.totalAdded).toBe(0);
    expect(result.totalDeleted).toBe(0);
  });
});

describe('parseLogFormat', () => {
  it('parses commit history with bounded fields', () => {
    const output = `abc123def456\tJohn Doe\tjohn@example.com\t2024-01-15\tInitial commit
789abc01234\tJane Smith\tjane@example.com\t2024-01-16\tAdd feature
`;
    const result = parseLogFormat(output, false);
    expect(result.commits).toHaveLength(2);
    expect(result.commits[0]).toMatchObject({
      hash: 'abc123def456',
      authorName: 'John Doe',
      authorEmail: 'john@example.com',
      date: '2024-01-15',
      subject: 'Initial commit',
    });
    expect(result.commits[1]).toMatchObject({
      hash: '789abc01234',
      authorName: 'Jane Smith',
      authorEmail: 'jane@example.com',
      date: '2024-01-16',
      subject: 'Add feature',
    });
  });

  it('handles subjects containing tabs', () => {
    const output = `abc123\tAuthor\temail\t2024-01-15\tSubject with\ttab inside
`;
    const result = parseLogFormat(output, false);
    expect(result.commits[0].subject).toBe('Subject with\ttab inside');
  });

  it('parses empty output', () => {
    const result = parseLogFormat('', false);
    expect(result.commits).toHaveLength(0);
  });
});

describe('parseRemoteVerbose', () => {
  it('parses fetch and push URLs for remotes', () => {
    const output = `origin\thttps://github.com/owner/repo.git (fetch)
origin\thttps://github.com/owner/repo.git (push)
upstream\tgit@github.com:upstream/repo.git (fetch)
upstream\tgit@github.com:upstream/repo.git (push)
`;
    const result = parseRemoteVerbose(output, false);
    expect(result.remotes).toHaveLength(2);

    const origin = result.remotes.find(r => r.name === 'origin')!;
    expect(origin.url).toBe('https://github.com/owner/repo.git');
    expect(origin.urlRedacted).toBe('https://github.com/owner/repo.git');
    expect(origin.fetch).toBe(true);
    expect(origin.push).toBe(true);

    const upstream = result.remotes.find(r => r.name === 'upstream')!;
    expect(upstream.url).toBe('git@github.com:upstream/repo.git');
    expect(upstream.fetch).toBe(true);
    expect(upstream.push).toBe(true);
  });

  it('redacts credentials in remote URLs', () => {
    const output = `origin\thttps://user:pass@github.com/owner/repo.git (fetch)
origin\thttps://user:pass@github.com/owner/repo.git (push)
`;
    const result = parseRemoteVerbose(output, false);
    const origin = result.remotes[0];
    // Both url and urlRedacted must never expose embedded credentials.
    expect(origin.url).toBe('https://[REDACTED]@github.com/owner/repo.git');
    expect(origin.urlRedacted).toBe('https://[REDACTED]@github.com/owner/repo.git');
    expect(origin.url).not.toContain('user:pass');
  });

  it('redacts token credentials in remote url field', () => {
    const output = `origin\thttps://ghp_token1234567890abcdef@github.com/owner/repo.git (fetch)
`;
    const result = parseRemoteVerbose(output, false);
    const origin = result.remotes[0];
    expect(origin.url).toBe('https://[REDACTED]@github.com/owner/repo.git');
    expect(origin.urlRedacted).toBe('https://[REDACTED]@github.com/owner/repo.git');
    expect(origin.url).not.toContain('ghp_token');
    expect(origin.url).not.toContain('token1234567890abcdef');
  });

  it('does not expose credentials in url after fetch/push merge', () => {
    const output = `origin\thttps://user:pass@github.com/owner/repo.git (fetch)
origin\thttps://user:pass@github.com/owner/repo.git (push)
`;
    const result = parseRemoteVerbose(output, false);
    expect(result.remotes).toHaveLength(1);
    const origin = result.remotes[0];
    expect(origin.fetch).toBe(true);
    expect(origin.push).toBe(true);
    expect(origin.url).toBe('https://[REDACTED]@github.com/owner/repo.git');
    expect(origin.urlRedacted).toBe('https://[REDACTED]@github.com/owner/repo.git');
    expect(origin.url).not.toContain('user:pass');
  });

  it('parses empty output', () => {
    const result = parseRemoteVerbose('', false);
    expect(result.remotes).toHaveLength(0);
  });
});

describe('isNotARepositoryError', () => {
  it('detects exit code 128 with not-a-repo stderr', () => {
    expect(isNotARepositoryError(128, "fatal: not a git repository: '/tmp/x'")).toBe(true);
    expect(isNotARepositoryError(128, 'fatal: Not a git repository')).toBe(true);
  });

  it('returns false for other exit codes', () => {
    expect(isNotARepositoryError(0, '')).toBe(false);
    expect(isNotARepositoryError(1, 'some error')).toBe(false);
    expect(isNotARepositoryError(null, '')).toBe(false);
  });
});

describe('isGitUnavailableError', () => {
  it('detects ENOENT errors', () => {
    expect(isGitUnavailableError(new Error('spawn git ENOENT'))).toBe(true);
    expect(isGitUnavailableError(new Error('spawn git ENOENT'))).toBe(true);
  });

  it('returns false for other errors', () => {
    expect(isGitUnavailableError(new Error('some other error'))).toBe(false);
    expect(isGitUnavailableError(null)).toBe(false);
  });
});
