import { useEffect, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { getSession } from './api/auth';
import { ComputerActionsProvider } from './computer/TakeoverContext';
import { SignInPage } from './pages/SignInPage';
import { ChatPage } from './pages/ChatPage';
import { ComputerPage } from './pages/ComputerPage';
import { UsagePage } from './pages/UsagePage';
import { AppShell } from './shell/AppShell';

type AuthState = 'checking' | 'signedOut' | 'signedIn';

/**
 * S64: the session cookie is checked on load, so a reload keeps the owner signed in. Chat (`/`),
 * Computer (`/computer`) and Usage (`/usage`) are real addresses; S67 fills the latter two and
 * sends the old `/desktop` bookmark to the Computer tab. The Computer actions are shared with the
 * chat's takeover card (S65).
 */
export function App() {
  const [auth, setAuth] = useState<AuthState>('checking');

  useEffect(() => {
    let alive = true;
    getSession()
      .then((session) => {
        if (alive) setAuth(session.signedIn ? 'signedIn' : 'signedOut');
      })
      .catch(() => {
        // A core that is down is indistinguishable from a signed-out browser here; the sign-in
        // attempt tells the owner which it was.
        if (alive) setAuth('signedOut');
      });
    return () => {
      alive = false;
    };
  }, []);

  if (auth === 'checking') {
    return (
      <main className="page">
        <p className="lede" role="status">
          Checking your session…
        </p>
      </main>
    );
  }

  if (auth === 'signedOut') {
    return <SignInPage onSignedIn={() => setAuth('signedIn')} />;
  }

  return (
    <ComputerActionsProvider>
      <Routes>
        <Route element={<AppShell onSignedOut={() => setAuth('signedOut')} />}>
          <Route index element={<ChatPage />} />
          <Route path="computer" element={<ComputerPage />} />
          <Route path="usage" element={<UsagePage />} />
          <Route path="desktop" element={<Navigate to="/computer" replace />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </ComputerActionsProvider>
  );
}
