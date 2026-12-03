import type { ApprovalDto } from '@shitsuji/shared';

/** A pending approval as a card in the chat (S65). */
export function ApprovalCard({
  approval,
  deciding,
  error,
  onDecide,
}: {
  approval: ApprovalDto;
  deciding: boolean;
  error?: string | null;
  onDecide: (id: string, decision: 'approve' | 'decline') => void;
}) {
  const titleId = `approval-${approval.id}`;

  return (
    <section className="approval-card" aria-labelledby={titleId}>
      <h3 id={titleId}>Approval needed</h3>
      <p className="approval-summary">{approval.summary}</p>
      <dl className="approval-details">
        <div>
          <dt>Action</dt>
          <dd>
            {approval.tool} ({approval.effect})
          </dd>
        </div>
        <div>
          <dt>Target</dt>
          <dd>{approval.target}</dd>
        </div>
        {approval.reason ? (
          <div>
            <dt>Why</dt>
            <dd>{approval.reason}</dd>
          </div>
        ) : null}
      </dl>
      {error ? (
        <p className="error approval-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="approval-actions">
        <button type="button" onClick={() => onDecide(approval.id, 'approve')} disabled={deciding}>
          Approve
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => onDecide(approval.id, 'decline')}
          disabled={deciding}
        >
          Deny
        </button>
      </div>
      {deciding ? (
        <p className="approval-sending" role="status">
          Sending your answer…
        </p>
      ) : null}
    </section>
  );
}
