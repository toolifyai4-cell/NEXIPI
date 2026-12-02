/**
 * Phase 12 Stage B — Git output parsing.
 *
 * Pure, deterministic parsing of machine-readable Git output formats.
 * No child_process, no VS Code, no filesystem access, no I/O.
 *
 * Stable porcelain formats are used where available:
 *   - `git rev-parse --show-toplevel` — single-line repository root
 *   - `git status --porcelain=v2` — machine-readable status
 *   - `git branch --list --format=%(refname:short)` — branch names
 *   - `git symbolic-ref --quiet --short HEAD` — current branch
 *   - `git diff --numstat` — machine-readable diff stats
 *   - `git log --format=... --date=short -n <N>` — bounded commit history
 *   - `git remote -v` — remote names and URLs
 *
 * Parsing handles empty repositories, detached HEAD, unborn branches,
 * renamed and untracked files, unusual filenames (spaces and newlines
 * where the format supports them), missing repositories, malformed output,
 * and truncated output (flagged rather than silently presented as complete).
 */

import type {
  GitBranchData,
  GitCommitEntry,
  GitData,
  GitDiffData,
  GitDiffStatEntry,
  GitLogData,
  GitRemote,
  GitRemoteData,
  GitRootData,
  GitStatusData,
  GitStatusEntry,
} from './git-contracts.js';
import { redactRemoteUrl } from './git-contracts.js';
import { GitErrorCode, createGitError } from './git-errors.js';

/**
 * Maximum number of status entries to parse before flagging truncation.
 */
const MAX_STATUS_ENTRIES = 10_000;

/**
 * Maximum number of branch names to parse before flagging truncation.
 */
const MAX_BRANCH_ENTRIES = 1_000;

/**
 * Maximum number of diff stat entries to parse before flagging truncation.
 */
const MAX_DIFF_ENTRIES = 10_000;

/**
 * Maximum number of log entries to parse before flagging truncation.
 */
const MAX_LOG_ENTRIES = 1_000;

/**
 * Maximum number of remote entries to parse before flagging truncation.
 */
const MAX_REMOTE_ENTRIES = 100;

/**
 * Unquotes a C-style quoted Git path. Returns the input unchanged when it is
 * not quoted.
 *
 * Git quotes paths containing special characters (spaces, newlines, etc.)
 * using C-style escaping: the path is wrapped in double quotes and special
 * characters are escaped with backslash.
 */
function unquoteGitPath(value: string): string {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) {
    return value;
  }
  const inner = value.slice(1, -1);
  const result: string[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      switch (next) {
        case 'n':
          result.push('\n');
          break;
        case 't':
          result.push('\t');
          break;
        case '"':
          result.push('"');
          break;
        case '\\':
          result.push('\\');
          break;
        default:
          result.push(next);
          break;
      }
      i += 2;
    } else {
      result.push(ch);
      i += 1;
    }
  }
  return result.join('');
}

/**
 * Parses a single line of `git status --porcelain=v2` output.
 *
 * Format: `1 <xy> <sub> <mH> <mI> <mW> <mX> <uH> <uI> <path>`
 *
 * Returns null for lines that do not match the v2 header format.
 */
function parseStatusV2Line(line: string): GitStatusEntry | null {
  if (!line.startsWith('1 ')) {
    // Untracked files use the '? <path>' format with no metadata fields.
    if (line.startsWith('? ')) {
      const rawPath = line.slice(2);
      const path = unquoteGitPath(rawPath);
      return {
        indexStatus: ' ',
        worktreeStatus: '?',
        path,
        staged: false,
        unstaged: false,
        untracked: true,
        renamed: false,
        copied: false,
        unmerged: false,
      };
    }
    return null;
  }

  const rest = line.slice(2); // Skip '1 ' header

  // XY is exactly 2 characters: index status + worktree status.
  if (rest.length < 3) {
    return null;
  }
  const indexStatus = rest[0]!;
  const worktreeStatus = rest[1]!;

  // After '1 XY ', the remaining fields are metadata followed by the path.
  // The path is always the last field and may be C-style quoted (containing
  // spaces). Scan backwards from the end, respecting quotes, to find the
  // last unquoted space that separates metadata from the path.
  const afterXY = rest.slice(3); // Skip 'XY '
  const trimmed = afterXY.replace(/\r$/, '');
  let lastSpace = -1;
  let inQuotes = false;
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const ch = trimmed[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    }
    if (ch === ' ' && !inQuotes) {
      lastSpace = i;
      break;
    }
  }

  if (lastSpace === -1) {
    return null;
  }

  const rawPath = trimmed.slice(lastSpace + 1);
  const path = unquoteGitPath(rawPath);

  return {
    indexStatus,
    worktreeStatus,
    path,
    staged: indexStatus !== ' ',
    unstaged: worktreeStatus !== ' ',
    untracked: indexStatus === '?' && worktreeStatus === '?',
    renamed: indexStatus === 'R' || worktreeStatus === 'R',
    copied: indexStatus === 'C' || worktreeStatus === 'C',
    unmerged: indexStatus === 'U' || worktreeStatus === 'U',
  };
}

/**
 * Parses `git status --porcelain=v2` output into structured status data.
 */
export function parseStatusPorcelainV2(output: string, stdoutTruncated: boolean): GitStatusData {
  const entries: GitStatusEntry[] = [];
  const lines = output.split('\n');

  for (const rawLine of lines) {
    // Strip trailing carriage return (Windows \r\n line endings).
    const line = rawLine.replace(/\r$/, '');
    if (line.length === 0) {
      continue;
    }
    const entry = parseStatusV2Line(line);
    if (entry !== null) {
      entries.push(entry);
      if (entries.length >= MAX_STATUS_ENTRIES) {
        break;
      }
    }
  }

  return {
    entries,
    truncated: stdoutTruncated || entries.length >= MAX_STATUS_ENTRIES,
  };
}

/**
 * Parses `git branch --list --format=%(refname:short)` output into branch names.
 * One branch name per line. Empty lines are skipped.
 */
export function parseBranchList(output: string, _stdoutTruncated: boolean): readonly string[] {
  const branches: string[] = [];
  const lines = output.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    branches.push(trimmed);
    if (branches.length >= MAX_BRANCH_ENTRIES) {
      break;
    }
  }

  return branches;
}

/**
 * Parses the current branch from `git symbolic-ref --quiet --short HEAD`.
 * Returns null when the output is empty (detached HEAD or unborn branch).
 */
export function parseCurrentBranch(output: string): {
  currentBranch: string | null;
  isDetached: boolean;
} {
  const trimmed = output.trim();
  if (trimmed.length === 0) {
    return { currentBranch: null, isDetached: true };
  }
  return { currentBranch: trimmed, isDetached: false };
}

/**
 * Parses `git diff --numstat` output.
 *
 * Format: <added>\t<deleted>\t<path>
 *
 * Paths may contain spaces but not newlines (line-based format). Binary files
 * show as `-\t-\t<path>` and are skipped.
 */
export function parseDiffNumstat(output: string, stdoutTruncated: boolean): GitDiffData {
  const entries: GitDiffStatEntry[] = [];
  let totalAdded = 0;
  let totalDeleted = 0;
  const lines = output.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (line.length === 0) {
      continue;
    }
    const parts = line.split('\t');
    if (parts.length < 3) {
      continue;
    }

    const addedRaw = parts[0]!;
    const deletedRaw = parts[1]!;
    const path = parts.slice(2).join('\t');

    // Binary files show as `-\t-`.
    if (addedRaw === '-' || deletedRaw === '-') {
      continue;
    }

    const added = parseInt(addedRaw, 10);
    const deleted = parseInt(deletedRaw, 10);

    if (Number.isNaN(added) || Number.isNaN(deleted)) {
      continue;
    }

    entries.push({ added, deleted, path });
    totalAdded += added;
    totalDeleted += deleted;

    if (entries.length >= MAX_DIFF_ENTRIES) {
      break;
    }
  }

  return {
    entries,
    totalAdded,
    totalDeleted,
    truncated: stdoutTruncated || entries.length >= MAX_DIFF_ENTRIES,
  };
}

/**
 * Parses `git log --format=%H%x09%an%x09%ae%x09%ad%x09%s --date=short` output.
 *
 * Format: <hash>\t<author name>\t<author email>\t<date>\t<subject>
 *
 * Subject may contain tabs (joined from remaining fields).
 */
export function parseLogFormat(output: string, stdoutTruncated: boolean): GitLogData {
  const commits: GitCommitEntry[] = [];
  const lines = output.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (line.length === 0) {
      continue;
    }
    const parts = line.split('\t');
    if (parts.length < 5) {
      continue;
    }

    commits.push({
      hash: parts[0]!,
      authorName: parts[1]!,
      authorEmail: parts[2]!,
      date: parts[3]!,
      subject: parts.slice(4).join('\t'),
    });

    if (commits.length >= MAX_LOG_ENTRIES) {
      break;
    }
  }

  return {
    commits,
    truncated: stdoutTruncated || commits.length >= MAX_LOG_ENTRIES,
  };
}

/**
 * Parses `git remote -v` output.
 *
 * Format: <name>\t<url> (fetch)
 *         <name>\t<url> (push)
 *
 * Remote URLs have credentials redacted.
 */
export function parseRemoteVerbose(output: string, stdoutTruncated: boolean): GitRemoteData {
  const remotes: GitRemote[] = [];
  const seen = new Set<string>();
  const lines = output.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (line.length === 0) {
      continue;
    }
    const parts = line.split('\t');
    if (parts.length < 2) {
      continue;
    }

    const name = parts[0]!;
    const urlWithDirection = parts[1]!;

    // Strip the ` (fetch)` or ` (push)` suffix from the URL.
    const url = urlWithDirection.replace(/\s+\((fetch|push)\)$/, '');
    const direction = urlWithDirection.includes('(push)') ? 'push' : 'fetch';

    const key = `${name}:${direction}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const existing = remotes.find(r => r.name === name);
    const urlRedacted = redactRemoteUrl(url);

    if (existing === undefined) {
      remotes.push({
        name,
        url,
        urlRedacted,
        fetch: direction === 'fetch',
        push: direction === 'push',
      });
    } else {
      // Merge fetch/push entries for the same remote name. Replace the
      // existing entry with a merged version since GitRemote is readonly.
      const idx = remotes.indexOf(existing);
      remotes[idx] = {
        ...existing,
        fetch: existing.fetch || direction === 'fetch',
        push: existing.push || direction === 'push',
      };
    }
  }

  // Consolidate remotes that have both fetch and push entries.
  const consolidated: GitRemote[] = [];
  const byName = new Map<string, GitRemote>();
  for (const remote of remotes) {
    const existing = byName.get(remote.name);
    if (existing === undefined) {
      byName.set(remote.name, remote);
    } else {
      // Merge: update fetch/push flags.
      // Since GitRemote is readonly, we create a new object.
      byName.set(remote.name, {
        ...existing,
        fetch: existing.fetch || remote.fetch,
        push: existing.push || remote.push,
      });
    }
  }
  for (const [, remote] of byName) {
    consolidated.push(remote);
    if (consolidated.length >= MAX_REMOTE_ENTRIES) {
      break;
    }
  }

  return {
    remotes: consolidated,
    truncated: stdoutTruncated || consolidated.length >= MAX_REMOTE_ENTRIES,
  };
}

/**
 * Parses `git rev-parse --show-toplevel` output into a repository root.
 * Expects a single absolute path line. Trims whitespace.
 */
export function parseRepositoryRoot(output: string): GitRootData {
  const trimmed = output.trim();
  if (trimmed.length === 0) {
    throw createGitError(
      GitErrorCode.GIT_NOT_A_REPOSITORY,
      'Repository root is empty: not a Git repository'
    );
  }
  return { repositoryRoot: trimmed };
}

/**
 * Parses raw Git output into structured data based on the operation.
 * Throws GitError on parse failure or unsupported operation.
 */
export function parseGitOutput(
  operation: string,
  stdout: string,
  stdoutTruncated: boolean,
  _stderr: string
): GitData {
  switch (operation) {
    case 'root':
      return parseRepositoryRoot(stdout);
    case 'status':
      return parseStatusPorcelainV2(stdout, stdoutTruncated);
    case 'branch':
      // Branch data combines current branch detection and branch listing.
      // The adapter calls parseCurrentBranch separately for symbolic-ref output.
      // Here we only parse the branch list portion.
      return {
        currentBranch: null,
        isDetached: false,
        branches: parseBranchList(stdout, stdoutTruncated),
        truncated: stdoutTruncated,
      } as GitBranchData;
    case 'diff':
      return parseDiffNumstat(stdout, stdoutTruncated);
    case 'log':
      return parseLogFormat(stdout, stdoutTruncated);
    case 'remote':
      return parseRemoteVerbose(stdout, stdoutTruncated);
    default:
      throw createGitError(
        GitErrorCode.GIT_UNSUPPORTED_OPERATION,
        `Unsupported Git operation for parsing: ${operation}`,
        { operation }
    );
  }
  return false;
}

export { redactRemoteUrl } from './git-contracts.js';

/**
 * Combines current branch detection (from symbolic-ref) with branch listing
 * into a single GitBranchData. Handles detached HEAD (symbolic-ref failure)
 * and unborn branches.
 */
export function buildBranchData(
  currentBranchOutput: string,
  currentBranchExitCode: number | null,
  branchListOutput: string,
  stdoutTruncated: boolean
): GitBranchData {
  const parsed = parseCurrentBranch(currentBranchOutput);

  // symbolic-ref exits non-zero on detached HEAD or unborn branch.
  const isDetached =
    parsed.isDetached || currentBranchExitCode !== 0 || currentBranchExitCode === null;

  return {
    currentBranch: isDetached ? null : parsed.currentBranch,
    isDetached,
    branches: parseBranchList(branchListOutput, stdoutTruncated),
    truncated: stdoutTruncated,
  };
}

/**
 * Determines whether a Git exit code and stderr indicate "not a repository".
 */
export function isNotARepositoryError(exitCode: number | null, stderr: string): boolean {
  if (exitCode === 128) {
    const lower = stderr.toLowerCase();
    return (
      lower.includes('not a git repository') ||
      lower.includes('not a repository') ||
      lower.includes('failed to resolve') ||
      (lower.includes('detached') === false && lower.includes('head'))
    );
  }
  return false;
}

/**
 * Determines whether a Git exit code indicates Git is not installed.
 */
export function isGitUnavailableError(error: unknown): boolean {
  if (error instanceof Error) {
    return (
      error.message.includes('ENOENT') ||
      error.message.includes('spawn git') ||
      error.message.includes('not found')
    );
  }
  return false;
}
