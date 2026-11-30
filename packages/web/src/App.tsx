import { useState } from 'react';
import { SignInPage } from './pages/SignInPage';
import { SignedInPlaceholder } from './pages/SignedInPlaceholder';

/**
 * S63 shows the sign-in form, then a placeholder for the chat. The session check on load and the
 * chat itself arrive in S64.
 */
export function App() {
  const [signedIn, setSignedIn] = useState(false);

  if (signedIn) {
    return <SignedInPlaceholder onSignedOut={() => setSignedIn(false)} />;
  }

  return <SignInPage onSignedIn={() => setSignedIn(true)} />;
}
