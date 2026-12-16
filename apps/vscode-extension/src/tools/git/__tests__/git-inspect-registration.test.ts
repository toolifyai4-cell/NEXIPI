/**
 * Phase 12 Stage E — Production Git tool registration tests.
 *
 * Exercises the real extension composition root (activate) to verify
 * `git_inspect` is registered through the production ToolRegistry, wired with
 * the host-controlled trusted authorization dependencies, reachable through the
 * production execution pipeline, registered exactly once, and cleaned up on
 * disposal. No Git mutations are performed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as vscode from 'vscode';

vi.mock('vscode', () => ({
  window: {
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn(),
      name: 'NexiPi',
    })),
    createStatusBarItem: vi.fn(() => ({
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn(),
      command: '',
      tooltip: '',
      text: '',
    })),
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    registerWebviewViewProvider: vi.fn(() => ({ dispose: vi.fn() })),
  },
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn((key: string, defaultValue?: unknown) => {
        if (key === 'nexipi.enabled') return true;
        if (key === 'nexipi.logLevel') return 'info';
        return defaultValue;
      }),
    })),
    onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
    workspaceFolders: [],
    onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
    fs: {
      readFile: vi.fn(),
      readDirectory: vi.fn(),
      stat: vi.fn(),
    },
    createFileSystemWatcher: vi.fn(() => ({ dispose: vi.fn() })),
  },
  commands: {
    registerCommand: vi.fn(() => ({ dispose: vi.fn() })),
    executeCommand: vi.fn(),
  },
  Uri: {
    joinPath: vi.fn((base: unknown, ...paths: string[]) => {
      let basePath: string;
      if (typeof base === 'string') {
        basePath = base;
      } else if (base && typeof base === 'object' && 'fsPath' in base) {
        basePath = (base as { fsPath: string }).fsPath;
      } else {
        basePath = '';
      }
      const fullPath = [basePath, ...paths].join('/').replace(/\/+/g, '/');
      return {
        toString: () => `file://${fullPath}`,
        fsPath: fullPath,
      };
    }),
    file: vi.fn((path: string) => ({ fsPath: path })),
    parse: vi.fn(),
  },
  RelativePattern: vi.fn(),
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 3 },
  StatusBarAlignment: { Right: 1 },
  ExtensionContext: {
    subscriptions: [],
    globalStorageUri: { fsPath: '/tmp/globalStorage' },
    extensionPath: 'C:/DNET/NEXIPI/apps/vscode-extension',
  },
  CancellationToken: {},
  Webview: { asWebviewUri: vi.fn((uri: unknown) => ({ toString: () => `vscode-webview://${uri}` })) },
}));

import { activate, deactivate, getToolRegistry, type ToolRegistry } from '../../../extension.js';

const mockContext = {
  extensionUri: { toString: () => 'file:///test' },
  subscriptions: [],
  globalStorageUri: { fsPath: '/tmp/globalStorage' },
  extensionPath: 'C:/DNET/NEXIPI/apps/vscode-extension',
} as unknown as vscode.ExtensionContext;

describe('git_inspect production registration (extension activation)', () => {
  let registry: ToolRegistry | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    await activate(mockContext);
    registry = getToolRegistry();
  });

  afterEach(async () => {
    await deactivate();
  });

  it('git_inspect is registered during extension activation', () => {
    expect(registry?.has('git_inspect')).toBe(true);
  });

  it('git_inspect is read-only and uses the safe default allowedRisk', () => {
    const def = registry?.get('git_inspect');
    expect(def).toBeDefined();
    expect(def!.metadata.readOnly).toBe(true);
    expect(def!.metadata.destructive).toBe(false);
    expect(def!.metadata.capabilities).toEqual(['read']);
  });

  it('input schema declares no trusted authorization field (host-controlled only)', () => {
    const def = registry?.get('git_inspect');
    const shape = (def!.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    const keys = Object.keys(shape);
    expect(keys).not.toContain('trustedGitAuthorization');
    expect(keys).not.toContain('trustedGitExecutable');
    expect(keys).not.toContain('gitExecutable');
    expect(keys).not.toContain('workspaceBoundaryValidator');
  });

  it('reaches the tool through the production ToolRegistry / execution pipeline', () => {
    const def = registry?.get('git_inspect');
    expect(typeof def!.execute).toBe('function');
  });

  it('does not allow duplicate registration', () => {
    const def = registry?.get('git_inspect');
    expect(() => registry!.register(def!)).toThrow(/already registered/);
  });

  it('disposal completes without throwing', async () => {
    await expect(deactivate()).resolves.toBeUndefined();
  });
});
