/** The sign-in and sign-out endpoints of the owner's API. */
export const SIGN_IN_PATH = '/api/sign-in';
export const SIGN_OUT_PATH = '/api/sign-out';
export const SESSION_PATH = '/api/session';

/** The public session probe: whether the cookie is still live. */
export interface SessionInfo {
  signedIn: boolean;
  expiresAt?: string;
}

/** Ask the server whether the current cookie still signs this browser in. */
export async function getSession(): Promise<SessionInfo> {
  const response = await fetch(SESSION_PATH, { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`Session check refused with HTTP ${response.status}`);
  return (await response.json()) as SessionInfo;
}

/** A refused sign-in. The status is kept so the page can phrase the refusal. */
export class SignInError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Sign-in refused with HTTP ${status}`);
    this.name = 'SignInError';
    this.status = status;
  }
}

/** A sign-out the server did not accept. */
export class SignOutError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Sign-out refused with HTTP ${status}`);
    this.name = 'SignOutError';
    this.status = status;
  }
}

/**
 * Exchange the owner key for a session cookie. The cookie is HttpOnly, so the page never sees it;
 * `same-origin` makes the browser store and send it on this origin only.
 */
export async function signIn(key: string): Promise<void> {
  const response = await fetch(SIGN_IN_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  });

  if (!response.ok) {
    throw new SignInError(response.status);
  }
}

/** Clear the session cookie. */
export async function signOut(): Promise<void> {
  const response = await fetch(SIGN_OUT_PATH, {
    method: 'POST',
    credentials: 'same-origin',
  });

  if (!response.ok) {
    throw new SignOutError(response.status);
  }
}

/** A sentence the sign-in page can show for a failed attempt. */
export function describeSignInFailure(error: unknown): string {
  if (error instanceof SignInError) {
    if (error.status === 401 || error.status === 403) {
      return 'That owner key was not accepted. Check the key and try again.';
    }
    if (error.status === 429) {
      return 'Too many attempts. Wait a moment, then try again.';
    }
    return `Shitsuji could not sign you in (HTTP ${error.status}). Try again.`;
  }
  return 'Shitsuji is not reachable. Check that it is running, then try again.';
}

/** A sentence the signed-in page can show when sign-out fails. */
export function describeSignOutFailure(error: unknown): string {
  if (error instanceof SignOutError) {
    return `Shitsuji could not sign you out (HTTP ${error.status}). Try again.`;
  }
  return 'Shitsuji is not reachable. Check that it is running, then try again.';
}
