import { useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { describeSignOutFailure, signOut } from '../api/auth';

interface AppShellProps {
  /** Called once the session cookie is cleared. */
  onSignedOut: () => void;
}

/**
 * The S63 app shell: one bar with the Chat, Computer and Usage tabs. Each tab is a real address, so
 * Back and bookmarks work; on a phone the bar moves to the bottom. Computer and Usage are
 * placeholders until S67.
 */
export function AppShell({ onSignedOut }: AppShellProps) {
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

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
        <button type="button" className="signout" onClick={handleSignOut} disabled={sending}>
          {sending ? 'Signing out…' : 'Sign out'}
        </button>
      </header>
      {error ? (
        <p className="error shell-error" role="alert">
          {error}
        </p>
      ) : null}
      <main className="content">
        <Outlet />
      </main>
    </div>
  );
}
