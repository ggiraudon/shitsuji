import { useCallback, useEffect, useRef, useState } from 'react';
import {
  describeDesktopFailure,
  fetchDesktopStatus,
  giveBackControl,
  takeControl,
  type DesktopControlStatus,
} from '../api/desktop';
import { DesktopStream } from './DesktopStream';
import type { LoadNovnc } from './novnc';
import { useDocumentVisible } from './useDocumentVisible';

/** How often the strip re-reads the mode, so a request from the chat shows up here (S67). */
const POLL_MS = 3_000;

export interface ComputerViewProps {
  /** False in a collapsed dock; the stream then stays closed. */
  active?: boolean;
  /** The side-by-side dock layout. */
  compact?: boolean;
  /** Put the keyboard on Take control when the tab was opened from a takeover request. */
  autoFocusTake?: boolean;
  /** Where the noVNC client comes from; tests inject a fake. */
  loadRfb?: LoadNovnc;
  /** Test hook: 0 turns the status poll off. */
  pollMs?: number;
}

/**
 * The Computer tab (S67): the agent's desktop through the S51 relay, watch-only until the owner
 * takes control. The strip names the mode and the request behind it; Take control and Give back
 * call the existing `/desktop` routes with the S63 session cookie.
 */
export function ComputerView({
  active = true,
  compact = false,
  autoFocusTake = false,
  loadRfb,
  pollMs = POLL_MS,
}: ComputerViewProps) {
  const [status, setStatus] = useState<DesktopControlStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const takeButton = useRef<HTMLButtonElement>(null);
  const documentVisible = useDocumentVisible();

  const refresh = useCallback(async () => {
    try {
      const next = await fetchDesktopStatus();
      setStatus(next);
      setError(null);
    } catch (failure) {
      setError(describeDesktopFailure(failure));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const tick = () => {
      void refresh().then(() => undefined);
      if (cancelled) return;
    };
    tick();
    if (pollMs <= 0) return;
    const timer = setInterval(tick, pollMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [active, pollMs, refresh]);

  useEffect(() => {
    if (!autoFocusTake || status?.mode !== 'agent') return;
    takeButton.current?.focus();
  }, [autoFocusTake, status?.mode]);

  async function changeMode(action: 'take' | 'giveBack') {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setStatus(action === 'take' ? await takeControl() : await giveBackControl());
    } catch (failure) {
      setError(describeDesktopFailure(failure));
    } finally {
      setBusy(false);
    }
  }

  const owner = status?.mode === 'owner';
  const subject =
    status?.subject === 'browser'
      ? 'the browser'
      : status?.subject === 'desktop'
        ? 'the desktop'
        : 'the desktop';
  const requested = status?.requestedBy;
  const streamActive = active && documentVisible && status !== null;

  return (
    <section
      className={`computer${compact ? ' computer-compact' : ''}`}
      aria-label="The agent’s desktop"
    >
      <header className="computer-strip">
        <div className="computer-mode" role="status">
          <strong>
            {status === null
              ? 'Checking who has control…'
              : owner
                ? 'You have control'
                : 'Watch-only'}
          </strong>
          {status !== null ? (
            <span className="computer-mode-detail">
              {owner
                ? requested === 'agent'
                  ? `The agent asked for ${subject}${status.reason ? `: “${status.reason}”` : '.'}`
                  : `You took ${subject}.`
                : 'The agent is in control; you are watching.'}
            </span>
          ) : null}
        </div>
        <div className="computer-actions">
          {owner ? (
            <button type="button" onClick={() => void changeMode('giveBack')} disabled={busy}>
              {busy ? 'Giving back…' : 'Give back'}
            </button>
          ) : (
            <button
              ref={takeButton}
              type="button"
              className="primary"
              onClick={() => void changeMode('take')}
              disabled={busy || status === null}
            >
              {busy ? 'Taking control…' : 'Take control'}
            </button>
          )}
        </div>
      </header>

      {owner ? (
        <p className="computer-warning">
          You have control. The sandbox can see this screen and every keystroke: do not type
          passwords, one-time codes or any other secret here. Use the credential path instead.
        </p>
      ) : null}
      {error ? (
        <p className="error computer-error" role="alert">
          {error}
        </p>
      ) : null}

      <DesktopStream
        active={streamActive}
        mode={status?.mode ?? 'agent'}
        {...(loadRfb && { loadRfb })}
      />
    </section>
  );
}
