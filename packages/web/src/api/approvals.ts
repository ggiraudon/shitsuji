import type { ApprovalDto, ApprovalsResponse } from '@shitsuji/shared';

/** The approval routes the chat's cards use (S65). */
export const APPROVALS_PATH = '/api/approvals';

/** A refused approval read or answer. */
export class ApprovalApiError extends Error {
  readonly status: number;

  constructor(path: string, status: number) {
    super(`The approval route ${path} answered HTTP ${status}`);
    this.name = 'ApprovalApiError';
    this.status = status;
  }
}

/** The open approvals, pending and approved; the chat shows the pending ones. */
export async function loadApprovals(): Promise<ApprovalDto[]> {
  const response = await fetch(APPROVALS_PATH, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response.ok) throw new ApprovalApiError(APPROVALS_PATH, response.status);
  return ((await response.json()) as ApprovalsResponse).approvals;
}

/** Answers one approval by id, the same record Telegram shows. */
export async function decideApproval(
  id: string,
  decision: 'approve' | 'decline',
): Promise<ApprovalDto> {
  const path = `${APPROVALS_PATH}/${encodeURIComponent(id)}`;
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision }),
  });
  if (!response.ok) throw new ApprovalApiError(path, response.status);
  return ((await response.json()) as { approval: ApprovalDto }).approval;
}
