/** One tool call as the chat shows it under a reply. */
export interface ToolStep {
  /** Stable key: the server's call id when it has one. */
  key: string;
  tool: string;
  target?: string;
  /** `ok`, the refusal reason, or `running` for a live call. */
  outcome: string;
  /** When the call started or ended, ISO 8601. */
  at: string;
  durationMs?: number;
}

function outcomeText(outcome: string): string {
  if (outcome === 'ok') return 'ok';
  if (outcome === 'running') return 'running…';
  return outcome;
}

function timeOf(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * A turn's tool calls as a compact, expandable list (S65): name, a short target, the outcome and
 * the time. It stays collapsed until the owner asks, so a long turn does not bury the reply.
 */
export function ToolSteps({ steps }: { steps: ToolStep[] }) {
  if (steps.length === 0) return null;

  return (
    <details className="tool-steps">
      <summary>
        {steps.length} step{steps.length === 1 ? '' : 's'}
      </summary>
      <ol>
        {steps.map((step) => (
          <li key={step.key}>
            <span className="step-tool">{step.tool}</span>
            {step.target ? (
              <span className="step-target" title={step.target}>
                {step.target}
              </span>
            ) : null}
            <span className={`step-outcome ${step.outcome === 'ok' ? 'ok' : 'other'}`}>
              {outcomeText(step.outcome)}
            </span>
            <time dateTime={step.at}>{timeOf(step.at)}</time>
          </li>
        ))}
      </ol>
    </details>
  );
}
