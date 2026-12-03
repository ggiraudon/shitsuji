import { useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { describeSignOutFailure, signOut } from '../api/auth';
import { ComputerView } from '../computer/ComputerView';
import { useDockPreference } from '../computer/useDockPreference';
import { useWideScreen } from '../computer/useWideScreen';

interface AppShellProps {
  /** Called once the session cookie is cleared. */
  onSignedOut: () => void;
}

/**
 * The S63 app shell: one bar with the Chat, Computer and Usage tabs. Each tab is a real address, so
 * Back and bookmarks work; on a phone the bar moves to the bottom. From S67, a wide screen can dock
 * the Computer beside the chat, remembered on this device.
 */
export function AppShell({ onSignedOut }: AppShellProps) {
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [preference, setPreference] = useDockPreference();
  const wide = useWideScreen();
  const location = useLocation();
  const onChat = location.pathname === '/';
  const docked = wide && preference && onChat;

  async function handleSignOut() {
    if (sending) return;

    setError(null);
    setSending(true);
    try {
      await signOut();
      onSignedOut();
    } catch (failure) {
      setError(describeSignOutFailure(failure));
      setSending(false);
    }
  }

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand" aria-hidden="true">
          Shitsuji
        </span>
        <nav className="tabs" aria-label="Main">
          <NavLink to="/" end>
            Chat
          </NavLink>
          <NavLink to="/computer">Computer</NavLink>
          <NavLink to="/usage">Usage</NavLink>
        </nav>
        {wide && onChat ? (
          <button
            type="button"
            className="dock-toggle"
            aria-pressed={preference}
            onClick={() => setPreference(!preference)}
          >
            {preference ? 'Hide desktop' : 'Show desktop'}
          </button>
        ) : null}
        <button type="button" className="signout" onClick={handleSignOut} disabled={sending}>
          {sending ? 'Signing out…' : 'Sign out'}
        </button>
      </header>
      {error ? (
        <p className="error shell-error" role="alert">
          {error}
        </p>
      ) : null}
      <main className={docked ? 'content content-split' : 'content'}>
        {docked ? (
          <div className="split">
            <div className="split-main">
              <Outlet />
            </div>
            <aside className="split-dock" aria-label="Desktop beside the chat">
              <ComputerView active compact />
            </aside>
          </div>
        ) : (
          <Outlet />
        )}
      </main>
    </div>
  );
}
