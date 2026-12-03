import { useState, type FormEvent } from 'react';
import { describeSignInFailure, signIn } from '../api/auth';

interface SignInPageProps {
  /** Called once the server has accepted the key and set the session cookie. */
  onSignedIn: () => void;
}

/** The owner-key sign-in form: the only way into the web UI. */
export function SignInPage({ onSignedIn }: SignInPageProps) {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;

    setError(null);
    setSending(true);
    try {
      await signIn(key);
      setKey('');
      onSignedIn();
    } catch (failure) {
      setError(describeSignInFailure(failure));
      setSending(false);
    }
  }

  return (
    <main className="page">
      <section className="card" aria-labelledby="sign-in-title">
        <p className="wordmark" aria-hidden="true">
          Shitsuji <span lang="ja">執事</span>
        </p>
        <h1 id="sign-in-title">Sign in</h1>
        <p className="lede">Enter the owner key Shitsuji printed when it first started.</p>

        <form className="form" onSubmit={handleSubmit}>
          <label htmlFor="owner-key">Owner key</label>
          <input
            id="owner-key"
            name="key"
            type="password"
            autoComplete="current-password"
            autoFocus
            required
            value={key}
            onChange={(event) => setKey(event.target.value)}
            aria-describedby="owner-key-hint"
            aria-invalid={error ? true : undefined}
          />
          <p id="owner-key-hint" className="hint">
            The key goes only to Shitsuji on this device. A cookie keeps you signed in.
          </p>

          {error ? (
            <p className="error" role="alert">
              {error}
            </p>
          ) : null}

          <button type="submit" disabled={sending}>
            {sending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  );
}
