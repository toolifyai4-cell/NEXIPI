import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  PersistenceFoundation,
  SqlJsProposalRepository,
  SqlJsApprovalRepository,
  type SQLDatabase,
} from '@nexipi/persistence';
import {
  createTrustedApprovalService,
  defaultNow,
  sha256,
  TrustedDecisionProvider,
  type TrustedUserDecision,
  type TrustedUserDecisionRequest,
  type ProposalRepositoryPort,
  type ApprovalRepositoryPort,
} from '@nexipi/workspace';
import {
  ProposalRepositoryAdapter,
  ApprovalRepositoryAdapter,
} from '../../editing/persistence-repository-adapters.js';
import {
  TerminalApprovalOrchestrator,
  type TerminalApprovalOrchestratorOptions,
} from '../terminal-approval-orchestrator.js';
import {
  TerminalTrustedAuthorizationVerifier,
} from '../terminal-trusted-authorization-verifier.js';
import type {
  TerminalCommand,
  TerminalExecutionRequest,
  TerminalExecutionResult,
  TerminalLifecycleState,
  TerminalAuthorizationCapability,
  TerminalAuthorizationBinding,
  WorkspaceBoundaryValidator,
} from '@nexipi/models/tools';
import {
  DefaultExecutableResolver,
  DefaultExecutablePolicy,
  DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
  TerminalExecutionService,
  computeContentHash,
} from '@nexipi/models/tools';
import type { Logger } from '@nexipi/core';

const WORKSPACE_ID = 'ws_a';
const COMMAND_ID = '550e8400-e29b-41d4-a716-446655440000';
const EXECUTABLE = '/usr/bin/ls';
const ARGUMENTS = ['-la'];
const WORKING_DIRECTORY = '/workspace';

const NOW = 1_700_000_000_000;

interface OrchestratorHarness {
  db: SQLDatabase;
  proposalRepo: SqlJsProposalRepository;
  approvalRepo: SqlJsApprovalRepository;
  service: ReturnType<typeof createTrustedApprovalService>;
  orchestrator: TerminalApprovalOrchestrator;
  gate: {
    provider: TrustedDecisionProvider;
    calls: TrustedUserDecisionRequest[];
    settle: (value: TrustedUserDecision | null) => void;
  };
  dispose: () => Promise<void>;
}

function makeLogger(): Logger {
  return { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
}

function makeGate(): {
  provider: TrustedDecisionProvider;
  calls: TrustedUserDecisionRequest[];
  settle: (value: TrustedUserDecision | null) => void;
} {
  const calls: TrustedUserDecisionRequest[] = [];
  let resolveFn: ((value: TrustedUserDecision | null) => void) | undefined;
  let queued: TrustedUserDecision | null | undefined;
  const provider: TrustedDecisionProvider = {
    establishUserDecision: async request => {
      calls.push(request);
      return new Promise<TrustedUserDecision | null>(resolve => {
        resolveFn = resolve;
        if (queued !== undefined) {
          const value = queued;
          queued = undefined;
          resolve(value);
        }
      });
    },
  };
  return {
    provider,
    calls,
    settle: (value: TrustedUserDecision | null) => {
      if (resolveFn) {
        resolveFn(value);
      } else {
        queued = value;
      }
    },
  };
}

async function createProposalInRepo(
  repo: SqlJsProposalRepository,
  overrides: Partial<{
    id: string;
    proposalVersion: number;
    workspaceId: string;
    fileUri: string;
    proposedContentHash: string;
    status: 'approved' | 'awaiting-approval' | 'validated' | 'pending-validation';
  }> = {}
): Promise<void> {
  const input = {
    id: overrides.id ?? COMMAND_ID,
    proposalVersion: overrides.proposalVersion ?? 1,
    workspaceId: overrides.workspaceId ?? WORKSPACE_ID,
    workspaceFolderUri: 'file:///rootA',
    fileUri: overrides.fileUri ?? `terminal://command/${COMMAND_ID}`,
    relativePath: `terminal-command-${COMMAND_ID}.txt`,
    originalContentHash: sha256(''),
    originalSize: 0,
    originalMtime: NOW,
    operations: [{ kind: 'replace-lines' as const, startLine: 1, endLine: 1, newContent: '' }],
    proposedContent: '',
    proposedContentHash:
      overrides.proposedContentHash ??
      computeContentHash({
        executable: EXECUTABLE,
        arguments: ARGUMENTS,
        workingDirectory: WORKING_DIRECTORY,
        workspaceId: WORKSPACE_ID,
        environmentConfigId: 'env_1',
      }),
    proposedSize: 0,
    status: overrides.status ?? 'approved',
    createdAt: NOW,
    expiresAt: NOW + 1_000_000,
  };
  const result = await repo.createProposal(input);
  if (result.error !== null) {
    throw new Error(`createProposal failed: ${result.error.message}`);
  }
}

async function createOrchestratorHarness(
  overrides: Partial<TerminalApprovalOrchestratorOptions> = {}
): Promise<OrchestratorHarness> {
  const foundation = new PersistenceFoundation();
  await foundation.init();
  const db = foundation.getRawDatabase() as SQLDatabase;
  const proposalRepo = new SqlJsProposalRepository(db);
  const approvalRepo = new SqlJsApprovalRepository(db);
  const proposalPort = new ProposalRepositoryAdapter(proposalRepo);
  const approvalPort = new ApprovalRepositoryAdapter(approvalRepo);

  // Pre-create a proposal that matches the default command's binding content hash
  // so the orchestrator can persist its approval decision against a real proposal.
  await createProposalInRepo(proposalRepo);

  const gate = makeGate();
  const provider = overrides.provider ?? gate.provider;
  const now = overrides.now ?? defaultNow;
  const service = createTrustedApprovalService({
    proposals: proposalPort,
    approvals: approvalPort,
    trustedDecisionProvider: provider,
    now,
    createApprovalId: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  });

  const orchestrator = new TerminalApprovalOrchestrator({
    trustedApprovalService: service,
    trustedDecisionProvider: provider,
    approvals: approvalPort,
    terminalExecutionService: new TerminalExecutionService({
      executableResolver: new DefaultExecutableResolver('posix'),
      executablePolicy: new DefaultExecutablePolicy('posix'),
      limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
      logger: makeLogger(),
      trustedAuthorizationVerifier: {
        async verify(
          _capability: TerminalAuthorizationCapability | undefined,
          _binding: TerminalAuthorizationBinding
        ): Promise<boolean> {
          return true;
        },
      },
    }),
    executableResolver: new DefaultExecutableResolver('posix'),
    limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
    workspaceBoundaryValidator: undefined,
    now,
    createApprovalId: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    logger: makeLogger(),
    ...overrides,
  });

  return {
    db,
    proposalRepo,
    approvalRepo,
    service,
    orchestrator,
    gate,
    dispose: async () => {
      await orchestrator.dispose();
      foundation.close();
    },
  };
}

function makeCommand(overrides: Partial<TerminalCommand> = {}): TerminalCommand {
  return {
    kind: 'terminal-command',
    commandId: COMMAND_ID,
    executable: overrides.executable ?? EXECUTABLE,
    arguments: overrides.arguments ?? ARGUMENTS,
    workingDirectory: overrides.workingDirectory ?? WORKING_DIRECTORY,
    workspaceId: overrides.workspaceId ?? WORKSPACE_ID,
    environmentConfig: overrides.environmentConfig
      ? { kind: 'environment-config-reference', id: overrides.environmentConfig.id ?? 'env_1' }
      : { kind: 'environment-config-reference', id: 'env_1' },
    proposedAt: overrides.proposedAt ?? NOW,
  };
}

describe('TerminalApprovalOrchestrator — execution lifecycle', () => {
  let h: OrchestratorHarness;

  beforeEach(async () => {
    h = await createOrchestratorHarness();
  });

  afterEach(async () => {
    await h.dispose();
    vi.restoreAllMocks();
  });

  it('validates command and presents for approval with approved outcome', async () => {
    vi.spyOn(h.orchestrator['provider'], 'establishUserDecision').mockResolvedValue({
      decision: 'approve' as const,
      boundary: 'test-boundary' as const,
      decidedAt: NOW,
      expiresAt: null,
    } as TrustedUserDecision);

    vi.spyOn(h.orchestrator['executionService'], 'submit').mockImplementation(() => ({
      promise: Promise.resolve({
        kind: 'terminal-execution-result',
        requestId: 'exec-test-1',
        terminalId: 'term-test-1',
        state: 'completed',
        exitCode: 0,
        exitSignal: null,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        outputSizeBytes: 0,
        startedAt: NOW,
        completedAt: NOW + 1000,
        executionMs: 1000,
        cancelled: false,
        timedOut: false,
        terminationStatus: 'confirmed',
        error: null,
      }),
    }));

    const command = makeCommand();
    const result = await h.orchestrator.executeTerminalCommand(command);

    expect(result.state).toBe('completed');
    expect(result.exitCode).toBe(0);
    expect(h.orchestrator['executionService'].submit).toHaveBeenCalledTimes(1);
  });

  it('fails when orchestrator is disposed', async () => {
    await h.orchestrator.dispose();

    const command = makeCommand();
    const result = await h.orchestrator.executeTerminalCommand(command);

    expect(result.state).toBe('rejected');
    expect(result.error?.code).toBe('TERMINAL_UNSUPPORTED_CONFIGURATION');
  });

  it('respects external abort signal', async () => {
    const abortController = new AbortController();
    abortController.abort();

    const command = makeCommand();
    const result = await h.orchestrator.executeTerminalCommand(command, {
      abortSignal: abortController.signal,
    });

    expect(result.state).toBe('cancelled');
  });

  it('rejects invalid executable resolution', async () => {
    const orchestratorWithBadResolver = new TerminalApprovalOrchestrator({
      trustedApprovalService: h.service,
      trustedDecisionProvider: h.gate.provider,
      approvals: h.approvalRepo,
      terminalExecutionService: new TerminalExecutionService({
        executableResolver: {
          resolve: async (executable: string) => ({
            kind: 'rejected',
            reason: 'executable not found',
          }),
        },
        executablePolicy: new DefaultExecutablePolicy('posix'),
        limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
        logger: makeLogger(),
        trustedAuthorizationVerifier: {
          async verify(
            _capability: TerminalAuthorizationCapability | undefined,
            _binding: TerminalAuthorizationBinding
          ): Promise<boolean> {
            return true;
          },
        },
      }),
      executableResolver: {
        resolve: async (executable: string) => ({
          kind: 'rejected',
          reason: 'executable not found',
        }),
      } as any,
      limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
      now: defaultNow,
      createApprovalId: () => 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      logger: makeLogger(),
    });

    const command = makeCommand({ executable: '/nonexistent/path' });
    const result = await orchestratorWithBadResolver.executeTerminalCommand(command);

    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('TERMINAL_INVALID_IDENTITY');
  });

  it('processes rejection outcome', async () => {
    vi.spyOn(h.orchestrator['provider'], 'establishUserDecision').mockResolvedValue({
      decision: 'reject' as const,
      boundary: 'test-boundary' as const,
      decidedAt: NOW,
      expiresAt: null,
    } as TrustedUserDecision);

    const command = makeCommand();
    const result = await h.orchestrator.executeTerminalCommand(command);

    expect(result.state).toBe('rejected');
  });

  it('processes cancellation outcome', async () => {
    const abortController = new AbortController();
    abortController.abort();

    vi.spyOn(h.orchestrator['provider'], 'establishUserDecision').mockResolvedValue({
      decision: 'approve' as const,
      boundary: 'test-boundary' as const,
      decidedAt: NOW,
      expiresAt: null,
    } as TrustedUserDecision);

    const command = makeCommand();
    const result = await h.orchestrator.executeTerminalCommand(command, {
      abortSignal: abortController.signal,
    });

    expect(result.state).toBe('cancelled');
  });

  it('processes expiration outcome', async () => {
    const orchestratorWithEarlyExpiry = new TerminalApprovalOrchestrator({
      trustedApprovalService: h.service,
      trustedDecisionProvider: h.gate.provider,
      approvals: h.approvalRepo,
      terminalExecutionService: new TerminalExecutionService({
        executableResolver: new DefaultExecutableResolver('posix'),
        executablePolicy: new DefaultExecutablePolicy('posix'),
        limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
        logger: makeLogger(),
        trustedAuthorizationVerifier: {
          async verify(
            _capability: TerminalAuthorizationCapability | undefined,
            _binding: TerminalAuthorizationBinding
          ): Promise<boolean> {
            return true;
          },
        },
      }),
      executableResolver: new DefaultExecutableResolver('posix'),
      limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
      workspaceBoundaryValidator: undefined,
      now: () => NOW - 10000000,
      createApprovalId: () => 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      logger: makeLogger(),
    });

    const command = makeCommand();
    const result = await orchestratorWithEarlyExpiry.executeTerminalCommand(command, {
      expiresAt: NOW - 20000000,
    });

    expect(result.state).toBe('rejected');
    expect(result.error?.code).toBe('TERMINAL_INVALID_REQUEST');

    expect(result.state).toBe('rejected');
    expect(result.error?.code).toBe('TERMINAL_INVALID_REQUEST');
  });

  it('handles provider returning null (cancelled)', async () => {
    vi.spyOn(h.orchestrator['provider'], 'establishUserDecision').mockResolvedValue(null);

    const command = makeCommand();
    const result = await h.orchestrator.executeTerminalCommand(command);

    expect(result.state).toBe('cancelled');
  });

  it('handles provider failure fails closed', async () => {
    const failingProvider: TrustedDecisionProvider = {
      establishUserDecision: async () => {
        throw new Error('dialog crashed');
      },
    };
    const orchestratorWithFailingProvider = new TerminalApprovalOrchestrator({
      trustedApprovalService: h.service,
      trustedDecisionProvider: failingProvider,
      approvals: h.approvalRepo,
      terminalExecutionService: new TerminalExecutionService({
        executableResolver: new DefaultExecutableResolver('posix'),
        executablePolicy: new DefaultExecutablePolicy('posix'),
        limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
        logger: makeLogger(),
        trustedAuthorizationVerifier: {
          async verify(
            _capability: TerminalAuthorizationCapability | undefined,
            _binding: TerminalAuthorizationBinding
          ): Promise<boolean> {
            return true;
          },
        },
      }),
      executableResolver: new DefaultExecutableResolver('posix'),
      limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
      now: defaultNow,
      createApprovalId: () => 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      logger: makeLogger(),
    });

    const command = makeCommand();
    const result = await orchestratorWithFailingProvider.executeTerminalCommand(command);

    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('TERMINAL_INVALID_REQUEST');
  });

  it('returns disposal outcome on orchestrator disposal', async () => {
    await h.orchestrator.dispose();

    const command = makeCommand();
    const result = await h.orchestrator.executeTerminalCommand(command);

    expect(result.state).toBe('rejected');
  });

  // --- Stage E Final Security Gate: Workspace Boundary Tests ---

  it('accepts working directory inside workspace root with boundary validator', async () => {
    const acceptingValidator: WorkspaceBoundaryValidator = {
      validate(workingDirectory: string): void {
        if (!workingDirectory.startsWith('/workspace')) {
          throw new Error('Working directory outside workspace root');
        }
      },
    };

    const local = await createOrchestratorHarness({
      workspaceBoundaryValidator: acceptingValidator,
    });
    try {
      vi.spyOn(local.orchestrator['provider'], 'establishUserDecision').mockResolvedValue({
        decision: 'approve' as const,
        boundary: 'test-boundary' as const,
        decidedAt: NOW,
        expiresAt: null,
      } as TrustedUserDecision);

      vi.spyOn(local.orchestrator['executionService'], 'submit').mockImplementation(() => ({
        promise: Promise.resolve({
          kind: 'terminal-execution-result',
          requestId: 'exec-test-1',
          terminalId: 'term-test-1',
          state: 'completed',
          exitCode: 0,
          exitSignal: null,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          outputSizeBytes: 0,
          startedAt: NOW,
          completedAt: NOW + 1000,
          executionMs: 1000,
          cancelled: false,
          timedOut: false,
          terminationStatus: 'confirmed',
          error: null,
        }),
      }));

      const command = makeCommand({ workingDirectory: '/workspace' });
      const result = await local.orchestrator.executeTerminalCommand(command);

      expect(result.state).toBe('completed');
      expect(result.exitCode).toBe(0);
    } finally {
      await local.dispose();
    }
  });

  it('rejects working directory outside workspace root with boundary validator', async () => {
    const rejectingValidator: WorkspaceBoundaryValidator = {
      validate(workingDirectory: string): void {
        if (!workingDirectory.startsWith('/workspace')) {
          throw new Error('Working directory outside workspace root');
        }
      },
    };

    const local = await createOrchestratorHarness({
      workspaceBoundaryValidator: rejectingValidator,
    });
    try {
      const command = makeCommand({ workingDirectory: '/outside/dir' });
      const result = await local.orchestrator.executeTerminalCommand(command);

      expect(result.state).toBe('failed');
      expect(result.error?.code).toBe('TERMINAL_INVALID_REQUEST');
    } finally {
      await local.dispose();
    }
  });

  it('mirrors terminal command and decision state to the UI via postMessage', async () => {
    const postMessage = vi.fn();
    const local = await createOrchestratorHarness({
      postMessage,
    });
    try {
      vi.spyOn(local.orchestrator['provider'], 'establishUserDecision').mockResolvedValue({
        decision: 'approve' as const,
        boundary: 'test-boundary' as const,
        decidedAt: NOW,
        expiresAt: null,
      } as TrustedUserDecision);

      vi.spyOn(local.orchestrator['executionService'], 'submit').mockImplementation(() => ({
        promise: Promise.resolve({
          kind: 'terminal-execution-result',
          requestId: 'exec-test-1',
          terminalId: 'term-test-1',
          state: 'completed',
          exitCode: 0,
          exitSignal: null,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          outputSizeBytes: 0,
          startedAt: NOW,
          completedAt: NOW + 1000,
          executionMs: 1000,
          cancelled: false,
          timedOut: false,
          terminationStatus: 'confirmed',
          error: null,
        }),
      }));

      const command = makeCommand();
      const result = await local.orchestrator.executeTerminalCommand(command);

      expect(result.state).toBe('completed');

      // First the pending command is mirrored before the trusted dialog.
      expect(postMessage).toHaveBeenCalledWith({
        type: 'terminalCommand',
        payload: {
          commandId: command.commandId,
          executable: command.executable,
          arguments: command.arguments,
          workingDirectory: command.workingDirectory,
          workspaceId: command.workspaceId,
          environmentConfigId: command.environmentConfig?.id,
        },
      });

      // Then the approval decision and the final execution outcome.
      expect(postMessage).toHaveBeenCalledWith({
        type: 'terminalDecision',
        payload: { commandId: command.commandId, decision: 'approve', status: 'approved' },
      });
      expect(postMessage).toHaveBeenCalledWith({
        type: 'terminalDecision',
        payload: { commandId: command.commandId, decision: 'approve', status: 'completed' },
      });
    } finally {
      await local.dispose();
    }
  });

  it('mirrors rejection to the UI without executing', async () => {
    const postMessage = vi.fn();
    const local = await createOrchestratorHarness({
      postMessage,
    });
    try {
      vi.spyOn(local.orchestrator['provider'], 'establishUserDecision').mockResolvedValue({
        decision: 'reject' as const,
        boundary: 'test-boundary' as const,
        decidedAt: NOW,
        expiresAt: null,
      } as TrustedUserDecision);

      const submitSpy = vi.spyOn(local.orchestrator['executionService'], 'submit');

      const command = makeCommand();
      const result = await local.orchestrator.executeTerminalCommand(command);

      expect(result.state).toBe('rejected');
      expect(submitSpy).not.toHaveBeenCalled();

      expect(postMessage).toHaveBeenCalledWith({
        type: 'terminalCommand',
        payload: expect.objectContaining({ commandId: command.commandId }),
      });
      expect(postMessage).toHaveBeenCalledWith({
        type: 'terminalDecision',
        payload: { commandId: command.commandId, decision: 'reject', status: 'rejected' },
      });
    } finally {
      await local.dispose();
    }
  });
});

describe('TerminalApprovalOrchestrator — end-to-end trusted authorization (real services)', () => {
  // Wires the real TerminalTrustedAuthorizationVerifier, a real
  // TerminalExecutionService (mocked spawn), and the real
  // TrustedApprovalService-backed orchestrator. This proves a
  // model-originated run_terminal request follows the trusted approval path
  // end-to-end, with no mocked submit/verifier seam.
  interface E2eHarness {
    foundation: typeof PersistenceFoundation extends never ? unknown : InstanceType<typeof PersistenceFoundation>;
    db: SQLDatabase;
    orchestrator: TerminalApprovalOrchestrator;
    executionService: TerminalExecutionService;
    verifier: TerminalTrustedAuthorizationVerifier;
    spawnFn: ReturnType<typeof vi.fn>;
    gate: {
      provider: TrustedDecisionProvider;
      settle: (value: TrustedUserDecision | null) => void;
    };
    dispose: () => Promise<void>;
  }

  function makeE2eSpawnFn(exitCode: number = 0): { fn: ReturnType<typeof vi.fn> } {
    const fn = vi.fn(() => {
      const mock: any = {
        pid: 9999,
        killed: false,
        kill: () => true,
        stdout: { on: () => mock },
        stderr: { on: () => mock },
        on: (event: string, handler: any) => {
          if (event === 'close') {
            handler(exitCode, null);
          }
          return mock;
        },
        emit: () => mock,
      };
      return mock;
    });
    return { fn };
  }

  async function createE2eHarness(
    overrides: {
      spawnExitCode?: number;
      boundaryValidator?: WorkspaceBoundaryValidator;
      killProcessTreeFn?: (pid: number, signal?: string) => boolean;
    } = {}
  ): Promise<E2eHarness> {
    const foundation = new PersistenceFoundation();
    await foundation.init();
    const db = foundation.getRawDatabase() as SQLDatabase;
    const proposalRepo = new SqlJsProposalRepository(db);
    const approvalRepo = new SqlJsApprovalRepository(db);
    const proposalPort = new ProposalRepositoryAdapter(proposalRepo);
    const approvalPort = new ApprovalRepositoryAdapter(approvalRepo);

    // Pre-create a proposal matching the default command's binding content hash
    // so the orchestrator can persist its approval decision against it.
    await createProposalInRepo(proposalRepo);

    const gate = makeGate();
    const now = defaultNow;
    const service = createTrustedApprovalService({
      proposals: proposalPort,
      approvals: approvalPort,
      trustedDecisionProvider: gate.provider,
      now,
      createApprovalId: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });

    const verifier = new TerminalTrustedAuthorizationVerifier({
      trustedApprovalService: service,
      approvals: approvalPort,
      now,
      logger: makeLogger(),
    });

    const { fn } = makeE2eSpawnFn(overrides.spawnExitCode);
    const executionService = new TerminalExecutionService({
      executableResolver: new DefaultExecutableResolver('posix'),
      executablePolicy: new DefaultExecutablePolicy('posix'),
      limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
      logger: makeLogger(),
      spawnFn: fn,
      killProcessTreeFn: overrides.killProcessTreeFn,
      trustedAuthorizationVerifier: verifier,
      workspaceBoundaryValidator: overrides.boundaryValidator,
    });

    const orchestrator = new TerminalApprovalOrchestrator({
      trustedApprovalService: service,
      trustedDecisionProvider: gate.provider,
      approvals: approvalPort,
      terminalExecutionService: executionService,
      executableResolver: new DefaultExecutableResolver('posix'),
      limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
      workspaceBoundaryValidator: overrides.boundaryValidator,
      now,
      createApprovalId: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      logger: makeLogger(),
    });

    return {
      foundation,
      db,
      orchestrator,
      executionService,
      verifier,
      spawnFn: fn,
      gate: {
        provider: gate.provider,
        settle: (value: TrustedUserDecision | null) => gate.settle(value),
      },
      dispose: async () => {
        await orchestrator.dispose();
        foundation.close();
      },
    };
  }

  function settleApprove(h: E2eHarness): void {
    h.gate.settle({
      decision: 'approve',
      boundary: 'test-boundary',
      decidedAt: NOW,
      expiresAt: null,
    } as TrustedUserDecision);
  }

  it('approves and executes through the real trusted path end to end', async () => {
    const h = await createE2eHarness();
    try {
      settleApprove(h);

      const command = makeCommand();
      const result = await h.orchestrator.executeTerminalCommand(command);

      expect(result.state).toBe('completed');
      expect(result.exitCode).toBe(0);
      expect(result.terminationStatus).toBe('confirmed');
      // The real execution service was reached and spawned exactly once.
      expect(h.spawnFn).toHaveBeenCalledTimes(1);
      // The real verifier was consulted before spawn.
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(1);
    } finally {
      await h.dispose();
    }
  });

  it('rejects without spawning when the user rejects', async () => {
    const h = await createE2eHarness();
    try {
      h.gate.settle({
        decision: 'reject',
        boundary: 'test-boundary',
        decidedAt: NOW,
        expiresAt: null,
      } as TrustedUserDecision);

      const result = await h.orchestrator.executeTerminalCommand(makeCommand());

      expect(result.state).toBe('rejected');
      expect(h.spawnFn).not.toHaveBeenCalled();
      expect(h.verifier.usedCapabilityIdsSnapshot).toHaveLength(0);
    } finally {
      await h.dispose();
    }
  });

  it('cancels without spawning when the provider returns no decision', async () => {
    const h = await createE2eHarness();
    try {
      h.gate.settle(null);

      const result = await h.orchestrator.executeTerminalCommand(makeCommand());

      expect(result.state).toBe('cancelled');
      expect(h.spawnFn).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('prevents spawn when the final workspace boundary check fails', async () => {
    const rejectingValidator: WorkspaceBoundaryValidator = {
      async validate(): Promise<void> {
        throw new Error('Working directory outside authorized workspace');
      },
    };
    const h = await createE2eHarness({ boundaryValidator: rejectingValidator });
    try {
      settleApprove(h);

      const result = await h.orchestrator.executeTerminalCommand(makeCommand());

      expect(result.state).toBe('failed');
      expect(h.spawnFn).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('returns a rejected result when the orchestrator is disposed before approval', async () => {
    const h = await createE2eHarness();
    try {
      await h.orchestrator.dispose();

      const result = await h.orchestrator.executeTerminalCommand(makeCommand());

      expect(result.state).toBe('rejected');
      expect(result.error?.code).toBe('TERMINAL_UNSUPPORTED_CONFIGURATION');
      expect(h.spawnFn).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('cancels an active execution on disposal without waiting for process exit', async () => {
    const killProcessTreeFn = vi.fn(() => false); // avoid the 5s graceful wait
    const h = await createE2eHarness({ killProcessTreeFn });
    try {
      // A blocking spawn: close is never fired so the process stays "running".
      const { fn: blockingSpawn } = makeE2eSpawnFn(0);
      // Override to never close.
      blockingSpawn.mockImplementation(() => {
        const mock: any = {
          pid: 9998,
          killed: false,
          kill: () => true,
          stdout: { on: () => mock },
          stderr: { on: () => mock },
          on: () => mock,
          emit: () => mock,
        };
        return mock;
      });
      const executionService = new TerminalExecutionService({
        executableResolver: new DefaultExecutableResolver('posix'),
        executablePolicy: new DefaultExecutablePolicy('posix'),
        limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
        logger: makeLogger(),
        spawnFn: blockingSpawn,
        killProcessTreeFn,
        trustedAuthorizationVerifier: h.verifier,
      });
      // Rebuild the orchestrator against this blocking execution service.
      const blockingOrchestrator = new TerminalApprovalOrchestrator({
        trustedApprovalService: (h as any).service,
        trustedDecisionProvider: h.gate.provider,
        approvals: (h as any).approvalPort,
        terminalExecutionService: executionService,
        executableResolver: new DefaultExecutableResolver('posix'),
        limits: DEFAULT_TERMINAL_EXECUTION_SERVICE_LIMITS,
        now: defaultNow,
        createApprovalId: () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        logger: makeLogger(),
      });
      // Expose repos for dispose.
      const { foundation, db } = h;

      settleApprove(h);
      const command = makeCommand();
      const promise = blockingOrchestrator.executeTerminalCommand(command);

      // Allow the execution to reach the running state (spawn invoked).
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(blockingSpawn).toHaveBeenCalledTimes(1);

      await blockingOrchestrator.dispose();
      await executionService.dispose();
      await foundation.close();

      const result = await promise;
      expect(result.state).toBe('cancelled');
      expect(result.cancelled).toBe(true);
    } finally {
      await h.dispose();
    }
  });
});
