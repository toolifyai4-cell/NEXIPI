import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ApprovalPanel } from '../ApprovalPanel';
import type { ProposalCreatedPayload } from '../../types';
import type { TerminalCommandPayload, TerminalStatus } from '../../types';

function makeProposal(overrides: Record<string, unknown> = {}): ProposalCreatedPayload {
  return {
    proposalId: 'prop-1',
    proposalVersion: 1,
    fileUri: 'file:///ws-1/file.txt',
    relativePath: 'file.txt',
    workspaceId: 'ws-1',
    workspaceName: 'workspace-1',
    proposedContentHash: 'aa'.repeat(32),
    proposedSize: 42,
    createdAt: 1000,
    expiresAt: 2000,
    preview: { proposedContent: 'proposed content line one\nproposed content line two' },
    status: 'pending',
    ...overrides,
  };
}

describe('ApprovalPanel', () => {
  it('renders a pending proposal with file, workspace, preview and action buttons', () => {
    const onApprovalAction = vi.fn();
    render(<ApprovalPanel proposals={[makeProposal()]} onApprovalAction={onApprovalAction} />);

    expect(screen.getByText('Edit proposal awaiting approval')).toBeInTheDocument();
    expect(screen.getByText('workspace-1')).toBeInTheDocument();
    expect(screen.getByText('Pending approval')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Approve edit to file\.txt/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reject/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Dismiss/i })).toBeInTheDocument();
    expect(screen.getByText(/proposed content line one/)).toBeInTheDocument();
  });

  it('calls onApprovalAction with the exact proposal identity when approving', () => {
    const onApprovalAction = vi.fn();
    render(<ApprovalPanel proposals={[makeProposal()]} onApprovalAction={onApprovalAction} />);

    fireEvent.click(screen.getByRole('button', { name: /Approve/i }));

    expect(onApprovalAction).toHaveBeenCalledWith(
      'prop-1',
      1,
      'approve',
      'ws-1',
      'file:///ws-1/file.txt'
    );
  });

  it('calls onApprovalAction with reject and dismiss decisions', () => {
    const onApprovalAction = vi.fn();
    render(<ApprovalPanel proposals={[makeProposal()]} onApprovalAction={onApprovalAction} />);

    fireEvent.click(screen.getByRole('button', { name: /Reject/i }));
    expect(onApprovalAction).toHaveBeenCalledWith(
      'prop-1',
      1,
      'reject',
      'ws-1',
      'file:///ws-1/file.txt'
    );

    fireEvent.click(screen.getByRole('button', { name: /Dismiss/i }));
    expect(onApprovalAction).toHaveBeenCalledWith(
      'prop-1',
      1,
      'dismiss',
      'ws-1',
      'file:///ws-1/file.txt'
    );
  });

  it('renders multiple proposals independently without mixing identity', () => {
    const onApprovalAction = vi.fn();
    render(
      <ApprovalPanel
        proposals={[
          makeProposal(),
          makeProposal({
            proposalId: 'prop-2',
            relativePath: 'other.txt',
            fileUri: 'file:///ws-1/other.txt',
          }),
        ]}
        onApprovalAction={onApprovalAction}
      />
    );

    expect(screen.getAllByRole('button', { name: /Approve/i })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole('button', { name: /Approve/i })[1]);
    expect(onApprovalAction).toHaveBeenCalledWith(
      'prop-2',
      1,
      'approve',
      'ws-1',
      'file:///ws-1/other.txt'
    );
  });

  it('shows terminal status without action buttons for non-pending proposals', () => {
    const onApprovalAction = vi.fn();
    render(
      <ApprovalPanel
        proposals={[
          makeProposal({ status: 'approved' }),
          makeProposal({ proposalId: 'prop-2', status: 'rejected' }),
          makeProposal({ proposalId: 'prop-3', status: 'dismissed' }),
          makeProposal({ proposalId: 'prop-4', status: 'failed' }),
        ]}
        onApprovalAction={onApprovalAction}
      />
    );

    expect(screen.getByText('Approved')).toBeInTheDocument();
    expect(screen.getByText('Rejected')).toBeInTheDocument();
    expect(screen.getByText('Dismissed')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Approve/i })).not.toBeInTheDocument();
    expect(onApprovalAction).not.toHaveBeenCalled();
  });

  it('renders nothing when there are no proposals', () => {
    const onApprovalAction = vi.fn();
    render(<ApprovalPanel proposals={[]} onApprovalAction={onApprovalAction} />);

    expect(screen.queryByText('Edit proposal awaiting approval')).not.toBeInTheDocument();
    expect(onApprovalAction).not.toHaveBeenCalled();
  });

  function makeTerminalCommand(
    overrides: Partial<TerminalCommandPayload> & { status?: TerminalStatus } = {}
  ): TerminalCommandPayload & { status: TerminalStatus } {
    return {
      commandId: 'tc-1',
      executable: 'echo',
      arguments: ['hi'],
      workingDirectory: '.',
      workspaceId: 'ws-1',
      status: 'pending',
      ...overrides,
    };
  }

  describe('Terminal commands', () => {
    it('renders a pending terminal command with command context and action buttons', () => {
      const onTerminalCommand = vi.fn();
      const onTerminalDecision = vi.fn();
      render(
        <ApprovalPanel
          proposals={[]}
          onApprovalAction={vi.fn()}
          terminalCommands={[makeTerminalCommand()]}
          onTerminalCommand={onTerminalCommand}
          onTerminalDecision={onTerminalDecision}
        />
      );

      expect(screen.getByText('Terminal command awaiting approval')).toBeInTheDocument();
      expect(screen.getByText('echo')).toBeInTheDocument();
      expect(screen.getByText('hi')).toBeInTheDocument();
      expect(screen.getByText('ws-1')).toBeInTheDocument();
      expect(screen.getByText('.')).toBeInTheDocument();
      expect(screen.getByText('Pending approval')).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: /Approve terminal command echo/i })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: /Dismiss terminal command echo/i })
      ).toBeInTheDocument();
    });

    it('calls onTerminalCommand with the exact command identity when approving', () => {
      const onTerminalCommand = vi.fn();
      const onTerminalDecision = vi.fn();
      render(
        <ApprovalPanel
          proposals={[]}
          onApprovalAction={vi.fn()}
          terminalCommands={[
            makeTerminalCommand({
              commandId: 'tc-1',
              executable: 'npm',
              arguments: ['run', 'build'],
            }),
          ]}
          onTerminalCommand={onTerminalCommand}
          onTerminalDecision={onTerminalDecision}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: /Approve terminal command npm/i }));

      expect(onTerminalCommand).toHaveBeenCalledWith(
        'tc-1',
        'npm',
        ['run', 'build'],
        '.',
        'ws-1',
        undefined
      );
      expect(onTerminalDecision).not.toHaveBeenCalled();
    });

    it('does not call onTerminalDecision or onTerminalCommand when dismissing', () => {
      const onTerminalCommand = vi.fn();
      const onTerminalDecision = vi.fn();
      render(
        <ApprovalPanel
          proposals={[]}
          onApprovalAction={vi.fn()}
          terminalCommands={[makeTerminalCommand()]}
          onTerminalCommand={onTerminalCommand}
          onTerminalDecision={onTerminalDecision}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: /Dismiss terminal command echo/i }));

      expect(onTerminalDecision).not.toHaveBeenCalled();
      expect(onTerminalCommand).not.toHaveBeenCalled();
    });

    it('hides the dismissed terminal command card from the visible list', () => {
      const onTerminalCommand = vi.fn();
      const onTerminalDecision = vi.fn();
      render(
        <ApprovalPanel
          proposals={[]}
          onApprovalAction={vi.fn()}
          terminalCommands={[
            makeTerminalCommand(),
            makeTerminalCommand({ commandId: 'tc-2', executable: 'ls' }),
          ]}
          onTerminalCommand={onTerminalCommand}
          onTerminalDecision={onTerminalDecision}
        />
      );

      expect(screen.getByText('echo')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Dismiss terminal command echo/i }));

      // The dismissed card is hidden; the other pending card remains.
      expect(screen.queryByText('echo')).not.toBeInTheDocument();
      expect(screen.getByText('ls')).toBeInTheDocument();
      expect(screen.getByText('Terminal command awaiting approval')).toBeInTheDocument();
    });

    it('does not resurrect a dismissed command when an extension-originated result arrives', () => {
      const onTerminalCommand = vi.fn();
      const onTerminalDecision = vi.fn();
      const { rerender } = render(
        <ApprovalPanel
          proposals={[]}
          onApprovalAction={vi.fn()}
          terminalCommands={[makeTerminalCommand()]}
          onTerminalCommand={onTerminalCommand}
          onTerminalDecision={onTerminalDecision}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: /Dismiss terminal command echo/i }));

      expect(screen.queryByText('echo')).not.toBeInTheDocument();

      // Simulate the parent receiving an extension-originated authoritative
      // result for the same command id (status changes to completed). The
      // dismissed card should remain hidden.
      rerender(
        <ApprovalPanel
          proposals={[]}
          onApprovalAction={vi.fn()}
          terminalCommands={[makeTerminalCommand({ commandId: 'tc-1', status: 'completed' })]}
          onTerminalCommand={onTerminalCommand}
          onTerminalDecision={onTerminalDecision}
        />
      );

      expect(screen.queryByText('echo')).not.toBeInTheDocument();
    });

    it('shows terminal execution outcomes without action buttons for non-pending commands', () => {
      const onTerminalCommand = vi.fn();
      const onTerminalDecision = vi.fn();
      render(
        <ApprovalPanel
          proposals={[]}
          onApprovalAction={vi.fn()}
          terminalCommands={[
            makeTerminalCommand({ commandId: 'tc-2', status: 'completed' }),
            makeTerminalCommand({ commandId: 'tc-3', status: 'failed' }),
            makeTerminalCommand({ commandId: 'tc-4', status: 'cancelled' }),
            makeTerminalCommand({ commandId: 'tc-5', status: 'rejected' }),
          ]}
          onTerminalCommand={onTerminalCommand}
          onTerminalDecision={onTerminalDecision}
        />
      );

      expect(screen.getByText('Completed')).toBeInTheDocument();
      expect(screen.getByText('Failed')).toBeInTheDocument();
      expect(screen.getByText('Cancelled')).toBeInTheDocument();
      expect(screen.getByText('Rejected')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Approve/i })).not.toBeInTheDocument();
      expect(onTerminalCommand).not.toHaveBeenCalled();
      expect(onTerminalDecision).not.toHaveBeenCalled();
    });

    it('renders nothing when there are no terminal commands', () => {
      const onTerminalCommand = vi.fn();
      const onTerminalDecision = vi.fn();
      render(
        <ApprovalPanel
          proposals={[]}
          onApprovalAction={vi.fn()}
          terminalCommands={[]}
          onTerminalCommand={onTerminalCommand}
          onTerminalDecision={onTerminalDecision}
        />
      );

      expect(screen.queryByText('Terminal command awaiting approval')).not.toBeInTheDocument();
      expect(onTerminalCommand).not.toHaveBeenCalled();
    });
  });
});
