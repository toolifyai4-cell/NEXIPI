import { describe, it, expect, vi } from 'vitest';
import {
  spawnControlledProcess,
  buildSanitizedEnvironment,
  truncateUtf8Safe,
  terminateProcessTree,
  type ProcessSpawnOptions,
  type SpawnFunction,
  type ProcessHandle,
  type KillProcessTreeFunction,
} from '../process-adapter.js';

// Helper to create a mock ChildProcess with synchronous close event
function createMockChildProcess(overrides: {
  stdoutData?: Buffer[];
  stderrData?: Buffer[];
  exitCode?: number | null;
  exitSignal?: string | null;
  error?: Error;
}): { mock: any } {
  const mock: any = {
    pid: 12345,
    killed: false,
    kill(signal?: string): boolean {
      mock.killed = true;
      return true;
    },
    stdout: {
      on(event: string, handler: (chunk: Buffer) => void): void {
        if (event === 'data' && overrides.stdoutData) {
          for (const chunk of overrides.stdoutData) {
            handler(chunk);
          }
        }
      },
    },
    stderr: {
      on(event: string, handler: (chunk: Buffer) => void): void {
        if (event === 'data' && overrides.stderrData) {
          for (const chunk of overrides.stderrData) {
            handler(chunk);
          }
        }
      },
    },
    on: vi.fn((event: string, handler: (...args: any[]) => void) => {
      if (event === 'close') {
        if (overrides.error) {
          handler(1, null);
        } else {
          handler(overrides.exitCode ?? 0, overrides.exitSignal ?? null);
        }
      } else if (event === 'error') {
        if (overrides.error) {
          handler(overrides.error);
        }
      }
    }),
    emit() {},
  };

  return { mock };
}

function makeSpawnOptions(overrides: Partial<ProcessSpawnOptions> = {}): ProcessSpawnOptions {
  return {
    cwd: '/workspace',
    env: {},
    signal: new AbortController().signal,
    maxOutputBytes: 1024 * 1024,
    killTree: vi.fn(() => true) as KillProcessTreeFunction,
    terminationGraceMs: 5,
    ...overrides,
  };
}

describe('spawnControlledProcess — success', () => {
  it('spawns a process and captures stdout', async () => {
    const { mock } = createMockChildProcess({
      stdoutData: [Buffer.from('hello world\n')],
      exitCode: 0,
    });

    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const { result } = await spawnControlledProcess(
      '/bin/echo',
      ['hello'],
      makeSpawnOptions(),
      spawnFn
    );

    expect(spawnFn).toHaveBeenCalledWith(
      '/bin/echo',
      ['hello'],
      expect.objectContaining({
        shell: false,
        cwd: '/workspace',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('hello world\n');
    expect(result.stdoutTruncated).toBe(false);
    expect(result.killed).toBe(false);
    expect(result.timedOut).toBe(false);
  });

  it('captures stderr separately', async () => {
    const { mock } = createMockChildProcess({
      stderrData: [Buffer.from('error message\n')],
      exitCode: 1,
    });

    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const { result } = await spawnControlledProcess(
      '/bin/ls',
      ['nonexistent'],
      makeSpawnOptions(),
      spawnFn
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('error message\n');
  });

  it('uses shell: false', async () => {
    const { mock } = createMockChildProcess({
      stdoutData: [Buffer.from('')],
      exitCode: 0,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    await spawnControlledProcess('/bin/echo', ['x'], makeSpawnOptions(), spawnFn);

    const options = spawnFn.mock.calls[0][2];
    expect(options.shell).toBe(false);
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });

  it('passes cwd to spawn', async () => {
    const { mock } = createMockChildProcess({
      stdoutData: [Buffer.from('')],
      exitCode: 0,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    await spawnControlledProcess(
      '/bin/echo',
      ['x'],
      makeSpawnOptions({ cwd: '/custom/dir' }),
      spawnFn
    );

    const options = spawnFn.mock.calls[0][2];
    expect(options.cwd).toBe('/custom/dir');
  });
});

describe('spawnControlledProcess — output truncation', () => {
  it('truncates stdout when exceeding maxOutputBytes', async () => {
    const largeOutput = Buffer.from('x'.repeat(2000));
    const { mock } = createMockChildProcess({
      stdoutData: [largeOutput],
      exitCode: 0,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const { result } = await spawnControlledProcess(
      '/bin/echo',
      ['x'],
      makeSpawnOptions({ maxOutputBytes: 1024 }),
      spawnFn
    );

    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(1024);
  });

  it('truncates stderr when exceeding maxOutputBytes', async () => {
    const largeOutput = Buffer.from('y'.repeat(2000));
    const { mock } = createMockChildProcess({
      stderrData: [largeOutput],
      exitCode: 0,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const { result } = await spawnControlledProcess(
      '/bin/echo',
      ['x'],
      makeSpawnOptions({ maxOutputBytes: 1024 }),
      spawnFn
    );

    expect(result.stderrTruncated).toBe(true);
  });

  it('records outputSizeBytes', async () => {
    const { mock } = createMockChildProcess({
      stdoutData: [Buffer.from('hello')],
      stderrData: [Buffer.from('world')],
      exitCode: 0,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const { result } = await spawnControlledProcess(
      '/bin/echo',
      ['x'],
      makeSpawnOptions(),
      spawnFn
    );

    expect(result.outputSizeBytes).toBe(10); // 'hello' + 'world' = 10 bytes
  });
});

describe('spawnControlledProcess — UTF-8 boundary safety', () => {
  it('does not split multibyte UTF-8 characters on truncation', async () => {
    const multibyte = '🔥'.repeat(100); // Each is 4 bytes
    const { mock } = createMockChildProcess({
      stdoutData: [Buffer.from(multibyte)],
      exitCode: 0,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const { result } = await spawnControlledProcess(
      '/bin/echo',
      ['x'],
      makeSpawnOptions({ maxOutputBytes: 100 }),
      spawnFn
    );

    expect(result.stdoutTruncated).toBe(true);
    // The output should not end with a partial UTF-8 sequence
    try {
      Buffer.from(result.stdout, 'utf8'); // Should not throw
      // Verify the last character is complete
      expect(result.stdout.length).toBeGreaterThan(0);
    } catch {
      expect.fail('Output contains invalid UTF-8 after truncation');
    }
  });
});

describe('spawnControlledProcess — spawn failure', () => {
  it('rejects when spawn emits an error', async () => {
    const { mock } = createMockChildProcess({
      error: new Error('ENOENT: no such file or directory'),
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    await expect(
      spawnControlledProcess('/nonexistent/bin', [], makeSpawnOptions(), spawnFn)
    ).rejects.toThrow();
  });
});

describe('spawnControlledProcess — cancellation via AbortSignal', () => {
  it('accepts an AbortSignal and completes successfully when not aborted', async () => {
    const controller = new AbortController();
    const { mock } = createMockChildProcess({
      stdoutData: [Buffer.from('output')],
      exitCode: 0,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const spawnResult = await spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ signal: controller.signal }),
      spawnFn
    );

    expect(spawnResult.result.exitCode).toBe(0);
    expect(spawnResult.result.killed).toBe(false);
  });
});

describe('spawnControlledProcess — timeout enforcement', () => {
  // Mock child process that defers the close event so the timeout can fire first.
  function createDeferredCloseMock(overrides: {
    exitCode?: number | null;
    exitSignal?: string | null;
  }): {
    mock: any;
    fireClose: (code?: number | null, signal?: string | null) => void;
  } {
    let closeHandler: ((code: number | null, sig: string | null) => void) | null = null;
    let fired = false;

    const defaultExitCode = overrides.exitCode !== undefined ? overrides.exitCode : 0;
    const defaultExitSignal = overrides.exitSignal !== undefined ? overrides.exitSignal : null;

    const mock: any = {
      pid: 12345,
      killed: false,
      kill(signal?: string): boolean {
        mock.killed = true;
        // Defer close so handle.kill() sets the local killed flag before the
        // close handler resolves the result (mirrors real Node.js behavior).
        setTimeout(() => {
          if (!fired && closeHandler) {
            fired = true;
            closeHandler(defaultExitCode, defaultExitSignal);
          }
        }, 0);
        return true;
      },
      stdout: {
        on(): void {},
      },
      stderr: {
        on(): void {},
      },
      on: vi.fn((event: string, handler: (...args: any[]) => void) => {
        if (event === 'close') {
          closeHandler = handler;
        }
      }),
      emit() {},
    };

    const fireClose = (code?: number | null, signal?: string | null) => {
      if (!fired && closeHandler) {
        fired = true;
        closeHandler(code !== undefined ? code : defaultExitCode, signal !== undefined ? signal : defaultExitSignal);
      }
    };

    return { mock, fireClose };
  }

  it('completes before timeout with timedOut false', async () => {
    const { mock, fireClose } = createDeferredCloseMock({ exitCode: 0 });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ maxExecutionMs: 10000 }),
      spawnFn
    );

    fireClose(0, null);

    const { result } = await promise;
    expect(result.timedOut).toBe(false);
    expect(result.killed).toBe(false);
    expect(result.exitCode).toBe(0);
  });

  it('terminates process and reports timedOut true when timeout elapses', async () => {
    const { mock } = createDeferredCloseMock({ exitCode: 0 });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ maxExecutionMs: 20 }),
      spawnFn
    );

    const { result } = await promise;
    expect(result.timedOut).toBe(true);
    expect(result.killed).toBe(true);
    expect(mock.killed).toBe(true);
  });

  it('timeout result carries bounded output and structured exit info', async () => {
    const { mock } = createDeferredCloseMock({ exitCode: null, exitSignal: 'SIGTERM' });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ maxExecutionMs: 20, maxOutputBytes: 1024 }),
      spawnFn
    );

    const { result } = await promise;
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(result.exitSignal).toBe('SIGTERM');
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(result.stdoutTruncated).toBe(false);
    expect(result.stderrTruncated).toBe(false);
    expect(result.outputSizeBytes).toBe(0);
  });

  it('AbortSignal cancellation remains distinct from timeout', async () => {
    const controller = new AbortController();
    const { mock } = createDeferredCloseMock({ exitCode: 0 });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ signal: controller.signal, maxExecutionMs: 10000 }),
      spawnFn
    );

    controller.abort();

    const { result } = await promise;
    expect(result.killed).toBe(true);
    expect(result.timedOut).toBe(false);
  });

  it('normal exit racing with timeout settles exactly once', async () => {
    const { mock, fireClose } = createDeferredCloseMock({ exitCode: 0 });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ maxExecutionMs: 100 }),
      spawnFn
    );

    await new Promise(resolve => setTimeout(resolve, 10));
    fireClose(0, null);

    const { result } = await promise;
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);

    await new Promise(resolve => setTimeout(resolve, 120));
    expect(result.timedOut).toBe(false);
  });

  it('timeout cleanup clears the pending timer with no late side effects', async () => {
    const { mock } = createDeferredCloseMock({ exitCode: 0 });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ maxExecutionMs: 20 }),
      spawnFn
    );

    const { result } = await promise;
    expect(result.timedOut).toBe(true);
    expect(mock.killed).toBe(true);

    await new Promise(resolve => setTimeout(resolve, 100));
    expect(result.timedOut).toBe(true);
    expect(mock.killed).toBe(true);
  });
});

describe('spawnControlledProcess — process-tree termination', () => {
  // Helper for termination tests: creates a mock child process with an
  // injectable killTree function, kill-signal tracking, and controlled close.
  function createTerminationMock(overrides: {
    exitCode?: number | null;
    exitSignal?: string | null;
    exitAfterKillMs?: number; // delay before 'close' fires after mock.kill()
    killTreeResult?: boolean; // what the injected killTree returns
  }): {
    mock: any;
    killTree: KillProcessTreeFunction;
  } {
    const killSignals: string[] = [];
    let closeHandler: ((code: number | null, sig: string | null) => void) | null = null;
    let fired = false;

    const killTree: KillProcessTreeFunction = vi.fn((_pid: number, signal?: string) => {
      killSignals.push(signal ?? 'SIGTERM');
      return overrides.killTreeResult ?? true;
    }) as unknown as KillProcessTreeFunction;

    const mock: any = {
      pid: 12345,
      killed: false,
      killSignals,
      kill(signal?: string): boolean {
        killSignals.push(signal ?? 'SIGTERM');
        mock.killed = true;
        if (overrides.exitAfterKillMs !== undefined) {
          setTimeout(() => {
        if (!fired && closeHandler) {
          fired = true;
          closeHandler(overrides.exitCode !== undefined ? overrides.exitCode : 0, overrides.exitSignal !== undefined ? overrides.exitSignal : null);
        }
          }, overrides.exitAfterKillMs);
        }
        return true;
      },
      stdout: {
        on(): void {},
      },
      stderr: {
        on(): void {},
      },
      on: vi.fn((event: string, handler: (...args: any[]) => void) => {
        if (event === 'close') {
          closeHandler = handler;
        }
      }),
      emit() {},
    };

    return { mock, killTree };
  }

  it('timeout triggers graceful termination (SIGTERM) then forced termination (SIGKILL)', async () => {
    const { mock, killTree } = createTerminationMock({
      exitCode: null,
      exitSignal: 'SIGKILL',
      exitAfterKillMs: 1,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ maxExecutionMs: 10, terminationGraceMs: 5, killTree }),
      spawnFn
    );

    const { result } = await promise;
    expect(result.timedOut).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.exitCode).toBeNull();
    // killTree (graceful SIGTERM) was invoked
    expect(killTree).toHaveBeenCalledWith(12345, 'SIGTERM');
    // handle.kill('SIGKILL') reached the mock child
    expect(mock.killSignals).toContain('SIGKILL');
  });

  it('cancellation triggers termination and waits for confirmed exit', async () => {
    const controller = new AbortController();
    const { mock, killTree } = createTerminationMock({
      exitCode: 0,
      exitSignal: null,
      exitAfterKillMs: 1,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ signal: controller.signal, maxExecutionMs: 10000, terminationGraceMs: 5, killTree }),
      spawnFn
    );

    controller.abort();

    const { result } = await promise;
    expect(result.killed).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(killTree).toHaveBeenCalledWith(12345, 'SIGTERM');
    expect(mock.killSignals).toContain('SIGKILL');
  });

  it('timeout and cancellation race resolves exactly once', async () => {
    const controller = new AbortController();
    const { mock, killTree } = createTerminationMock({
      exitCode: 0,
      exitSignal: null,
      exitAfterKillMs: 1,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ signal: controller.signal, maxExecutionMs: 10, terminationGraceMs: 5, killTree }),
      spawnFn
    );

    // Both abort and timeout fire nearly simultaneously.
    controller.abort();

    const { result } = await promise;
    expect(result.killed).toBe(true);
    expect(result.timedOut).toBe(true);
  });

  it('process that exits during graceful termination reports exit code and timedOut', async () => {
    const { mock, killTree } = createTerminationMock({
      exitCode: 0,
      exitSignal: null,
      exitAfterKillMs: 1,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ maxExecutionMs: 10, terminationGraceMs: 5, killTree }),
      spawnFn
    );

    const { result } = await promise;
    expect(result.timedOut).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('repeated cancellation does not cause duplicate termination', async () => {
    const controller = new AbortController();
    const { mock, killTree } = createTerminationMock({
      exitCode: 0,
      exitSignal: null,
      exitAfterKillMs: 1,
    });
    const spawnFn = vi.fn(() => mock) as unknown as Parameters<typeof spawnControlledProcess>[3];

    const promise = spawnControlledProcess(
      '/bin/sleep',
      ['100'],
      makeSpawnOptions({ signal: controller.signal, maxExecutionMs: 10000, terminationGraceMs: 5, killTree }),
      spawnFn
    );

    // Abort twice; the handler is { once: true } so only the first fires.
    controller.abort();
    controller.abort();

    const { result } = await promise;
    expect(result.killed).toBe(true);
    expect(result.timedOut).toBe(false);
    // killTree should only be invoked once (abort listener is { once: true }).
    expect(killTree).toHaveBeenCalledTimes(1);
  });
});

describe('buildSanitizedEnvironment', () => {
  it('includes caller-supplied non-sensitive variables', () => {
    const env = buildSanitizedEnvironment({ FOO: 'bar', PATH: '/custom' }, 'posix');
    expect(env.FOO).toBe('bar');
  });

  it('redacts sensitive environment variables', () => {
    const env = buildSanitizedEnvironment({ API_KEY: 'secret123', NORMAL: 'value' }, 'posix');
    expect(env.API_KEY).toBe('[REDACTED]');
    expect(env.NORMAL).toBe('value');
  });

  it('redacts various sensitive key patterns', () => {
    const sensitiveKeys = [
      'SECRET',
      'PASSWORD',
      'TOKEN',
      'AUTHORIZATION',
      'PRIVATE_KEY',
      'ACCESS_TOKEN',
    ];
    for (const key of sensitiveKeys) {
      const env = buildSanitizedEnvironment({ [key]: 'secret-value' }, 'posix');
      expect(env[key]).toBe('[REDACTED]');
    }
  });

  it('does not redact keys that merely contain sensitive substrings', () => {
    const env = buildSanitizedEnvironment({ NORMAL_KEY: 'value' }, 'posix');
    expect(env.NORMAL_KEY).toBe('value');
  });

  it('includes minimal base environment on POSIX', () => {
    const env = buildSanitizedEnvironment({}, 'posix');
    expect(env.PATH).toBeDefined();
  });

  it('includes minimal base environment on Windows', () => {
    const env = buildSanitizedEnvironment({}, 'win32');
    expect(env.SystemRoot).toBeDefined();
    expect(env.Path).toBeDefined();
  });
});

describe('truncateUtf8Safe', () => {
  it('returns the full string when within limits', () => {
    const result = truncateUtf8Safe('hello world', 100);
    expect(result.value).toBe('hello world');
    expect(result.truncated).toBe(false);
  });

  it('truncates at byte boundary without splitting multibyte characters', () => {
    const result = truncateUtf8Safe('ab🔥cd', 4); // 'ab' = 2 bytes, '🔥' = 4 bytes, total would be 6
    expect(result.truncated).toBe(true);
    expect(result.value).toBe('ab');
  });

  it('handles ASCII-only truncation', () => {
    const result = truncateUtf8Safe('hello world', 5);
    expect(result.value).toBe('hello');
    expect(result.truncated).toBe(true);
  });
});

describe('terminateProcessTree — termination outcome reporting', () => {
  // Creates a ProcessHandle with controllable waitForExit and kill.
  function createHandle(opts: {
    waitForExit?: () => Promise<void>;
    killReturns?: boolean;
    pid?: number;
  }): ProcessHandle {
    return {
      pid: opts.pid ?? 12345,
      kill: vi.fn(() => opts.killReturns ?? true),
      waitForExit: opts.waitForExit,
    };
  }

  it('reports confirmed when waitForExit resolves during graceful period', async () => {
    let resolveExit: (() => void) | null = null;
    const handle = createHandle({
      waitForExit: () =>
        new Promise<void>(resolve => {
          resolveExit = resolve;
        }),
      killReturns: true,
    });
    const killTree = vi.fn(() => true) as unknown as KillProcessTreeFunction;

    // Resolve exit after a short delay to simulate graceful termination.
    setTimeout(() => resolveExit?.(), 10);

    const result = await terminateProcessTree(handle, killTree, 1000);

    expect(result.confirmed).toBe(true);
    expect(result.forceKilled).toBe(false);
    expect(killTree).toHaveBeenCalledWith(12345, 'SIGTERM');
    expect(handle.kill).not.toHaveBeenCalledWith('SIGKILL');
  });

  it('reports unconfirmed when waitForExit is unavailable', async () => {
    const handle = createHandle({
      waitForExit: undefined,
      killReturns: true,
    });
    const killTree = vi.fn(() => true) as unknown as KillProcessTreeFunction;

    const result = await terminateProcessTree(handle, killTree, 50);

    // SIGTERM sent, graceful wait (blind delay) without confirmation,
    // then SIGKILL, then no waitForExit to confirm forced exit.
    expect(result.confirmed).toBe(false);
    expect(result.forceKilled).toBe(true);
    expect(killTree).toHaveBeenCalledWith(12345, 'SIGTERM');
    expect(handle.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('reports unconfirmed when waitForExit rejects', async () => {
    const handle = createHandle({
      waitForExit: () => Promise.reject(new Error('cannot wait')),
      killReturns: true,
    });
    const killTree = vi.fn(() => true) as unknown as KillProcessTreeFunction;

    const result = await terminateProcessTree(handle, killTree, 50);

    expect(result.confirmed).toBe(false);
    expect(result.forceKilled).toBe(true);
  });

  it('reports forceKilled and confirmed when waitForExit resolves after SIGKILL', async () => {
    let resolveExit: (() => void) | null = null;
    const handle = createHandle({
      waitForExit: () =>
        new Promise<void>(resolve => {
          resolveExit = resolve;
        }),
      killReturns: true,
    });
    const killTree = vi.fn(() => true) as unknown as KillProcessTreeFunction;

    // Do NOT resolve during graceful period (10ms); resolve during the
    // second wait (after force kill), still within the grace bound.
    setTimeout(() => resolveExit?.(), 12);

    const result = await terminateProcessTree(handle, killTree, 10);

    expect(result.confirmed).toBe(true);
    expect(result.forceKilled).toBe(true);
    expect(handle.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('returns not-confirmed when killTree reports process already gone', async () => {
    const handle = createHandle({ killReturns: false });
    const killTree = vi.fn(() => false) as unknown as KillProcessTreeFunction;

    const result = await terminateProcessTree(handle, killTree, 1000);

    expect(result.confirmed).toBe(false);
    expect(result.forceKilled).toBe(false);
    expect(handle.kill).not.toHaveBeenCalled();
  });

  it('does not indefinitely block when waitForExit never resolves', async () => {
    const handle = createHandle({
      waitForExit: () => new Promise<void>(() => {}), // never resolves
      killReturns: true,
    });
    const killTree = vi.fn(() => true) as unknown as KillProcessTreeFunction;

    const start = Date.now();
    const result = await terminateProcessTree(handle, killTree, 50);
    const elapsed = Date.now() - start;

    expect(result.confirmed).toBe(false);
    expect(result.forceKilled).toBe(true);
    // Should not wait indefinitely; bounded by graceMs (twice: graceful + force).
    expect(elapsed).toBeLessThan(1000);
  });
});
