import { useEffect, useRef, useState } from 'react';
import {
  desktopStreamUrl,
  fetchDesktopCredentials,
  describeDesktopFailure,
  type DesktopControlStatus,
} from '../api/desktop';
import { loadNovnc, type LoadNovnc, type NovncConnection } from './novnc';

interface DesktopStreamProps {
  /** True only while the tab or dock is visible and the page itself is not hidden. */
  active: boolean;
  /** `owner` asks the relay for the full-control stream; `agent` is watch-only. */
  mode: DesktopControlStatus['mode'];
  /** Where the noVNC client comes from; tests inject a fake. */
  loadRfb?: LoadNovnc;
}

/**
 * The live picture (S67): the same noVNC client and `/desktop/stream` relay as the S51 viewer.
 * It connects only while `active`, scales the remote screen to the holder, and turns input off
 * unless the owner has control. The effect's cleanup closes the connection when hidden.
 */
export function DesktopStream({ active, mode, loadRfb = loadNovnc }: DesktopStreamProps) {
  const holder = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState('Connecting…');

  useEffect(() => {
    if (!active) return;

    let cancelled = false;
    let connection: NovncConnection | undefined;
    const target = holder.current;
    if (!target) return;
    const element: HTMLDivElement = target;

    async function start() {
      setMessage('Connecting…');
      try {
        const credentials = await fetchDesktopCredentials();
        if (cancelled) return;
        const full = mode === 'owner' && Boolean(credentials.fullControlPassword);
        const create = await loadRfb();
        if (cancelled) return;

        element.innerHTML = '';
        const current = create(element, desktopStreamUrl(full, window.location), {
          credentials: {
            password: full ? credentials.fullControlPassword : credentials.viewOnlyPassword,
          },
          shared: true,
        });
        connection = current;
        current.viewOnly = !full;
        current.scaleViewport = true;
        current.addEventListener('connect', () => {
          if (cancelled) return;
          setMessage(full ? 'Connected — you have control.' : 'Connected — watch-only.');
        });
        current.addEventListener('disconnect', (event) => {
          if (cancelled) return;
          setMessage(
            event.detail?.clean ? 'Disconnected.' : 'The connection was lost. Reload to reconnect.',
          );
        });
        current.addEventListener('securityfailure', () => {
          if (cancelled) return;
          setMessage('The desktop refused the viewer password.');
        });
      } catch (error) {
        if (!cancelled) setMessage(describeDesktopFailure(error));
      }
    }

    void start();
    return () => {
      cancelled = true;
      const old = connection;
      connection = undefined;
      if (old) {
        try {
          old.disconnect();
        } catch {
          // The browser or the upstream may already be gone.
        }
      }
      element.innerHTML = '';
    };
  }, [active, mode, loadRfb]);

  return (
    <div className="desktop-stream">
      <div
        ref={holder}
        className="desktop-screen"
        data-testid="desktop-screen"
        aria-label={active ? 'The agent’s desktop' : 'The desktop is hidden'}
      />
      <p className="desktop-connection" role="status">
        {active ? message : 'The desktop is hidden while this view is closed.'}
      </p>
    </div>
  );
}
