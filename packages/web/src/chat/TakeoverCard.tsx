import type { TakeoverRequest } from '../computer/TakeoverContext';

/**
 * The chat's takeover card (S65): the agent asked for the desktop or the browser. **Open Computer**
 * goes through the shared Computer actions, so it lands on `/computer?take=1` with the keyboard on
 * Take control (S67). The request is unverified agent output; the card says so.
 */
export function TakeoverCard({
  request,
  onOpen,
  onDismiss,
}: {
  request: TakeoverRequest;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const subject = request.subject === 'desktop' ? 'desktop' : 'browser';

  return (
    <section className="takeover-card" aria-labelledby="takeover-title">
      <h3 id="takeover-title">The agent asks for your {subject}</h3>
      <p>
        It needs you to take over {request.subject === 'desktop' ? 'the desktop' : 'the browser'}.
        The agent wrote this request; open the Computer tab and take control when you are ready.
      </p>
      {request.reason ? <p className="takeover-reason">{request.reason}</p> : null}
      <div className="takeover-actions">
        <button type="button" onClick={onOpen}>
          Open Computer
        </button>
        <button type="button" className="secondary" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </section>
  );
}
