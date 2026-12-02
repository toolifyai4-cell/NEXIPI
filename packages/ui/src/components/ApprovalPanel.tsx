import { useState } from 'react';
import type {
  ProposalCreatedPayload,
  ApprovalDecision,
  TerminalCommandPayload,
  TerminalStatus,
} from '../types';

interface ApprovalPanelProps {
  proposals: readonly ProposalCreatedPayload[];
  onApprovalAction: (
    proposalId: string,
    proposalVersion: number,
    decision: ApprovalDecision,
    workspaceId: string,
    fileUri: string
  ) => void;
  terminalCommands?: ReadonlyArray<TerminalCommandPayload & { status: TerminalStatus }>;
  onTerminalCommand?: (
    commandId: string,
    executable: string,
    args: readonly string[],
    workingDirectory: string,
    workspaceId: string,
    environmentConfigId?: string
  ) => void;
  onTerminalDecision?: (
    commandId: string,
    decision: 'approve' | 'reject' | 'cancel' | 'dismiss',
    status: TerminalStatus
  ) => void;
}

const MAX_PREVIEW_DISPLAY_CHARS = 50_000;

function formatFileName(fileUri: string): string {
  try {
    const path = fileUri.replace(/^file:\/\//, '');
    return path.split('/').pop() ?? path;
  } catch {
    return fileUri;
  }
}

function formatWorkspaceLabel(workspaceName: string, workspaceId: string): string {
  return workspaceName || workspaceId;
}

function statusLabel(status: TerminalStatus): string {
  switch (status) {
    case 'pending':
      return 'Pending approval';
    case 'approved':
      return 'Approved';
    case 'rejected':
      return 'Rejected';
    case 'dismissed':
      return 'Dismissed';
    case 'failed':
      return 'Failed';
    case 'completed':
      return 'Completed';
    case 'cancelled':
      return 'Cancelled';
    case 'timed-out':
      return 'Timed out';
    case 'disposed':
      return 'Disposed';
    default:
      return 'Unknown';
  }
}

function statusClass(status: TerminalStatus): string {
  switch (status) {
    case 'pending':
      return 'nexipi-approval-status--pending';
    case 'approved':
      return 'nexipi-approval-status--approved';
    case 'rejected':
      return 'nexipi-approval-status--rejected';
    case 'dismissed':
      return 'nexipi-approval-status--dismissed';
    case 'failed':
      return 'nexipi-approval-status--failed';
    case 'completed':
      return 'nexipi-approval-status--completed';
    case 'cancelled':
      return 'nexipi-approval-status--cancelled';
    case 'timed-out':
      return 'nexipi-approval-status--timed-out';
    case 'disposed':
      return 'nexipi-approval-status--disposed';
    default:
      return 'nexipi-approval-status--unknown';
  }
}

function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}\n… (truncated for display)`;
}

export function ApprovalPanel({
  proposals,
  onApprovalAction,
  terminalCommands = [],
  onTerminalCommand,
  onTerminalDecision,
}: ApprovalPanelProps) {
  const pending = proposals.filter(p => p.status === 'pending' || p.status === undefined);
  const hasPending = pending.length > 0;

  // Local UI-only dismissal state. Dismissed command IDs are tracked solely to
  // hide the card from the visible list. Dismissal does not send any message,
  // does not call onTerminalCommand or onTerminalDecision, and does not modify
  // the authoritative terminal status. Extension-originated results for a
  // dismissed command still update the prop, but the card remains hidden while
  // its id stays in the dismissed set.
  const [dismissedTerminalCommandIds, setDismissedTerminalCommandIds] = useState<string[]>([]);

  const visibleTerminalCommands = terminalCommands.filter(
    c => !dismissedTerminalCommandIds.includes(c.commandId)
  );

  const handleDismissTerminalCommand = (commandId: string): void => {
    setDismissedTerminalCommandIds(prev => [...prev, commandId]);
  };

  const pendingTerminal = visibleTerminalCommands.filter(c => c.status === 'pending');
  const hasPendingTerminal = pendingTerminal.length > 0;

  return (
    <section className="nexipi-approval-panel" aria-label="Items awaiting approval">
      {hasPending && (
        <div className="nexipi-approval-panel-header">
          <h2 className="nexipi-approval-panel-title">Edit proposal awaiting approval</h2>
          <span className="nexipi-approval-panel-count">{pending.length} pending</span>
        </div>
      )}
      {hasPendingTerminal && (
        <div className="nexipi-approval-panel-header">
          <h2 className="nexipi-approval-panel-title">Terminal command awaiting approval</h2>
          <span className="nexipi-approval-panel-count">{pendingTerminal.length} pending</span>
        </div>
      )}
      <div className="nexipi-approval-list" role="list">
        {proposals.map(proposal => (
          <article
            key={`${proposal.proposalId}-v${proposal.proposalVersion}`}
            className={`nexipi-approval-card nexipi-approval-card--${proposal.status ?? 'pending'}`}
            role="listitem"
          >
            <div className="nexipi-approval-card-header">
              <div className="nexipi-approval-card-identity">
                <span className="nexipi-approval-card-label">File</span>
                <span className="nexipi-approval-card-value" title={proposal.fileUri}>
                  {formatFileName(proposal.fileUri)}
                </span>
                <span className="nexipi-approval-card-label">Workspace</span>
                <span className="nexipi-approval-card-value" title={proposal.workspaceId}>
                  {formatWorkspaceLabel(proposal.workspaceName, proposal.workspaceId)}
                </span>
                <span className="nexipi-approval-card-label">Relative path</span>
                <span className="nexipi-approval-card-value" title={proposal.relativePath}>
                  {proposal.relativePath}
                </span>
              </div>
              <span
                className={`nexipi-approval-status ${statusClass(proposal.status ?? 'pending')}`}
                aria-label={statusLabel(proposal.status ?? 'pending')}
              >
                {statusLabel(proposal.status ?? 'pending')}
              </span>
            </div>

            <div className="nexipi-approval-card-body">
              <h3 className="nexipi-approval-card-section-title">Proposed change</h3>
              <div className="nexipi-approval-diff-summary">
                <span className="nexipi-approval-diff-label">Proposed content size</span>
                <span className="nexipi-approval-diff-value">
                  {proposal.proposedSize.toLocaleString()} bytes
                </span>
                <span className="nexipi-approval-diff-label">Proposed content hash</span>
                <span className="nexipi-approval-diff-value nexipi-approval-hash">
                  {proposal.proposedContentHash}
                </span>
              </div>
              <div className="nexipi-approval-preview">
                <pre className="nexipi-approval-code">
                  <code>
                    {truncate(
                      String(
                        (proposal.preview as { readonly proposedContent?: string } | undefined)
                          ?.proposedContent ?? ''
                      ),
                      MAX_PREVIEW_DISPLAY_CHARS
                    )}
                  </code>
                </pre>
              </div>
            </div>

            {proposal.status === 'pending' || proposal.status === undefined ? (
              <div className="nexipi-approval-actions">
                <button
                  type="button"
                  className="nexipi-approval-btn nexipi-approval-btn--approve"
                  onClick={() =>
                    onApprovalAction(
                      proposal.proposalId,
                      proposal.proposalVersion,
                      'approve',
                      proposal.workspaceId,
                      proposal.fileUri
                    )
                  }
                  aria-label={`Approve edit to ${formatFileName(proposal.fileUri)}`}
                >
                  Approve
                </button>
                <button
                  type="button"
                  className="nexipi-approval-btn nexipi-approval-btn--reject"
                  onClick={() =>
                    onApprovalAction(
                      proposal.proposalId,
                      proposal.proposalVersion,
                      'reject',
                      proposal.workspaceId,
                      proposal.fileUri
                    )
                  }
                  aria-label={`Reject edit to ${formatFileName(proposal.fileUri)}`}
                >
                  Reject
                </button>
                <button
                  type="button"
                  className="nexipi-approval-btn nexipi-approval-btn--dismiss"
                  onClick={() =>
                    onApprovalAction(
                      proposal.proposalId,
                      proposal.proposalVersion,
                      'dismiss',
                      proposal.workspaceId,
                      proposal.fileUri
                    )
                  }
                  aria-label={`Dismiss edit to ${formatFileName(proposal.fileUri)}`}
                >
                  Dismiss
                </button>
              </div>
            ) : (
              <div className="nexipi-approval-actions nexipi-approval-actions--terminal">
                <span className="nexipi-approval-terminal-note">
                  {statusLabel(proposal.status ?? 'pending')}. No further action available.
                </span>
              </div>
            )}
          </article>
        ))}
        {visibleTerminalCommands.map(command => {
          const isPending = command.status === 'pending';
          return (
            <article
              key={`terminal-${command.commandId}`}
              className={`nexipi-approval-card nexipi-approval-card--terminal nexipi-approval-card--${command.status}`}
              role="listitem"
            >
              <div className="nexipi-approval-card-header">
                <div className="nexipi-approval-card-identity">
                  <span className="nexipi-approval-card-label">Executable</span>
                  <span className="nexipi-approval-card-value" title={command.executable}>
                    {command.executable}
                  </span>
                  <span className="nexipi-approval-card-label">Workspace</span>
                  <span className="nexipi-approval-card-value" title={command.workspaceId}>
                    {command.workspaceId}
                  </span>
                  <span className="nexipi-approval-card-label">Working directory</span>
                  <span className="nexipi-approval-card-value" title={command.workingDirectory}>
                    {command.workingDirectory}
                  </span>
                  {command.arguments.length > 0 && (
                    <>
                      <span className="nexipi-approval-card-label">Arguments</span>
                      <span
                        className="nexipi-approval-card-value"
                        title={command.arguments.join(' ')}
                      >
                        {command.arguments.join(' ')}
                      </span>
                    </>
                  )}
                  {command.environmentConfigId && (
                    <>
                      <span className="nexipi-approval-card-label">Environment config</span>
                      <span
                        className="nexipi-approval-card-value"
                        title={command.environmentConfigId}
                      >
                        {command.environmentConfigId}
                      </span>
                    </>
                  )}
                </div>
                <span
                  className={`nexipi-approval-status ${statusClass(command.status)}`}
                  aria-label={statusLabel(command.status)}
                >
                  {statusLabel(command.status)}
                </span>
              </div>

              <div className="nexipi-approval-card-body">
                <h3 className="nexipi-approval-card-section-title">Command</h3>
                <div className="nexipi-approval-command">
                  <code>
                    {command.executable} {command.arguments.join(' ')}
                  </code>
                </div>
              </div>

              {isPending && onTerminalCommand && onTerminalDecision ? (
                <div className="nexipi-approval-actions">
                  <button
                    type="button"
                    className="nexipi-approval-btn nexipi-approval-btn--approve"
                    onClick={() =>
                      onTerminalCommand(
                        command.commandId,
                        command.executable,
                        command.arguments,
                        command.workingDirectory,
                        command.workspaceId,
                        command.environmentConfigId
                      )
                    }
                    aria-label={`Approve terminal command ${command.executable}`}
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    className="nexipi-approval-btn nexipi-approval-btn--reject"
                    onClick={() => handleDismissTerminalCommand(command.commandId)}
                    aria-label={`Dismiss terminal command ${command.executable}`}
                  >
                    Dismiss
                  </button>
                </div>
              ) : (
                <div className="nexipi-approval-actions nexipi-approval-actions--terminal">
                  <span className="nexipi-approval-terminal-note">
                    {statusLabel(command.status)}. No further action available.
                  </span>
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
