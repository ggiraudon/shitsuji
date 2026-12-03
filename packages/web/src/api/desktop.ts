/**
 * The S51 desktop viewer routes the Computer tab reuses (S67): the control mode, the two
 * passwords the relay expects, and Take control / Give back. Every call carries the S63 session
 * cookie; core accepts it on these routes, so the tab never asks for the owner key again.
 */

export const DESKTOP_STATUS_PATH = '/desktop/status';
export const DESKTOP_CREDENTIALS_PATH = '/desktop/credentials';
export const DESKTOP_TAKE_PATH = '/desktop/take';
export const DESKTOP_GIVE_BACK_PATH = '/desktop/give-back';

/** Who may drive the desktop now, as `/desktop/status` reports it. */
export interface DesktopControlStatus {
  mode: 'agent' | 'owner';
  subject?: 'desktop' | 'browser';
  requestedBy?: 'agent' | 'owner';
  reason?: string;
  since?: string;
  expiresAt?: string;
  viewerUrl?: string;
}

/** What `/desktop/credentials` returns; the full password exists only in owner mode. */
export interface DesktopCredentials {
  viewOnlyPassword: string;
  mode: 'agent' | 'owner';
  fullControlPassword?: string;
}

/** A desktop route that refused or failed; the status lets the page phrase it. */
export class DesktopApiError extends Error {
  readonly status: number;

  constructor(path: string, status: number) {
    super(`The desktop route ${path} answered HTTP ${status}`);
    this.name = 'DesktopApiError';
    this.status = status;
  }
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
  });
  if (!response.ok) throw new DesktopApiError(path, response.status);
  return response;
}

/** The current mode and who asked for it. */
export async function fetchDesktopStatus(): Promise<DesktopControlStatus> {
  return (await request(DESKTOP_STATUS_PATH)).json() as Promise<DesktopControlStatus>;
}

/** The password the relay expects for the current mode. */
export async function fetchDesktopCredentials(): Promise<DesktopCredentials> {
  return (await request(DESKTOP_CREDENTIALS_PATH)).json() as Promise<DesktopCredentials>;
}

/** The owner takes the desktop; the agent's writes are refused until Give back. */
export async function takeControl(): Promise<DesktopControlStatus> {
  return (
    await request(DESKTOP_TAKE_PATH, { method: 'POST' })
  ).json() as Promise<DesktopControlStatus>;
}

/** The owner gives the desktop back; the agent's paused turn resumes. */
export async function giveBackControl(): Promise<DesktopControlStatus> {
  return (
    await request(DESKTOP_GIVE_BACK_PATH, { method: 'POST' })
  ).json() as Promise<DesktopControlStatus>;
}

/** The same-origin WebSocket the relay serves; `full` is only offered in owner mode. */
export function desktopStreamUrl(
  full: boolean,
  location: Pick<Location, 'protocol' | 'host'>,
): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}/desktop/stream${full ? '?control=full' : ''}`;
}

/** A sentence the Computer tab can show for a failed control action. */
export function describeDesktopFailure(error: unknown): string {
  if (error instanceof DesktopApiError) {
    if (error.status === 401) return 'Your session ended. Sign in again to use the desktop.';
    if (error.status === 403) return 'The desktop refused that request.';
    if (error.status === 503) return 'The desktop is not available yet.';
    return `The desktop answered HTTP ${error.status}. Try again.`;
  }
  return 'Shitsuji is not reachable. Check that it is running, then try again.';
}
