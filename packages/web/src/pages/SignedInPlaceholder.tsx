import { useState } from 'react';
import { describeSignOutFailure, signOut } from '../api/auth';

interface SignedInPlaceholderProps {
  /** Called once the session cookie is cleared. */
  onSignedOut: () => void;
}

/** Stands in for the chat, which arrives in S64. */
export function SignedInPlaceholder({ onSignedOut }: SignedInPlaceholderProps) {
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
    <main className="page">
      <section className="card" aria-labelledby="signed-in-title">
        <p className="wordmark" aria-hidden="true">
          Shitsuji <span lang="ja">執事</span>
        </p>
        <h1 id="signed-in-title">Signed in</h1>
        <p className="lede">You are signed in to Shitsuji. The chat arrives in the next step.</p>

        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}

        <button type="button" className="secondary" onClick={handleSignOut} disabled={sending}>
          {sending ? 'Signing out…' : 'Sign out'}
        </button>
      </section>
    </main>
  );
}
