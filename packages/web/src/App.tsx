import { useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { ComputerActionsProvider } from './computer/TakeoverContext';
import { SignInPage } from './pages/SignInPage';
import { ChatPage } from './pages/ChatPage';
import { ComputerPage } from './pages/ComputerPage';
import { UsagePage } from './pages/UsagePage';
import { AppShell } from './shell/AppShell';

/**
 * S63: sign in, then the app shell. Chat (`/`), Computer (`/computer`) and Usage (`/usage`) are
 * real addresses so Back and bookmarks work; S67 fills the latter two and sends the old
 * `/desktop` bookmark to the Computer tab. A reload starts at the sign-in form again until S64
 * restores the session with `/api/session`.
 */
export function App() {
  const [signedIn, setSignedIn] = useState(false);

  if (!signedIn) {
    return <SignInPage onSignedIn={() => setSignedIn(true)} />;
  }

  return (
    <ComputerActionsProvider>
      <Routes>
        <Route element={<AppShell onSignedOut={() => setSignedIn(false)} />}>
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
