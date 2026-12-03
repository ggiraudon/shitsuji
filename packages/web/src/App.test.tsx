import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageDto } from '@shitsuji/shared';
import { App } from './App';
import { FakeSocket } from './test/fakeSocket';

// The Computer tab's noVNC client is exercised in its own tests; here it is only a route target.
vi.mock('./computer/ComputerView', () => ({
  ComputerView: () => <div data-testid="computer-view">The desktop</div>,
}));

/** A minimal fetch response when the client reads only `ok` and `status`. */
function response(status: number): Response {
  return { ok: status >= 200 && status < 300, status } as Response;
}

function jsonResponse(body: unknown, status = 200): Response {
  return { ...response(status), json: async () => body } as Response;
}

interface ApiOptions {
  /** Whether the initial session probe says the cookie is live. */
  session?: boolean;
  signIn?: number;
  signOut?: number;
  messages?: MessageDto[];
}

/** Routes the few API calls the signed-in and signed-out screens make. */
function serve(options: ApiOptions = {}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/session') return jsonResponse({ signedIn: options.session ?? false });
    if (url === '/api/sign-in') return response(options.signIn ?? 200);
    if (url === '/api/sign-out') return response(options.signOut ?? 200);
    if (url.startsWith('/api/sessions/main/messages')) {
      return jsonResponse({
        sessionId: options.session ? 'session-1' : null,
        messages: options.messages ?? [],
      });
    }
    if (url.startsWith('/api/approvals')) {
      return jsonResponse({ approvals: [] });
    }
    if (url.startsWith('/api/usage')) {
      return jsonResponse({
        since: '2026-12-01T00:00:00.000Z',
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cost: null,
        rows: [],
      });
    }
    if (url.startsWith('/api/activity')) {
      return jsonResponse({ since: '2026-12-01T00:00:00.000Z', receipts: [] });
    }
    return jsonResponse({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** The app uses routes, so every render gets a router; tests can start on a bookmarked tab. */
function renderApp(entries: string[] = ['/']) {
  return render(
    <MemoryRouter initialEntries={entries}>
      <App />
    </MemoryRouter>,
  );
}

async function signIn(key = 'the-owner-key') {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('Owner key'), key);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  return user;
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sign in', () => {
  it('shows the form when the session probe says the browser is signed out', async () => {
    serve();
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getByLabelText('Owner key')).toBeInTheDocument();
  });

  it('shows an error and keeps the form for a wrong key', async () => {
    const fetchMock = serve({ signIn: 401 });
    renderApp();

    await signIn('not-the-key');

    expect(await screen.findByRole('alert')).toHaveTextContent(/not accepted/i);
    expect(screen.getByLabelText('Owner key')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Chat' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends the key as JSON and reaches the app shell', async () => {
    const fetchMock = serve({ signIn: 204 });
    renderApp();

    await signIn();

    expect(await screen.findByRole('heading', { name: 'Chat' })).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(nav).toHaveTextContent('Chat');
    expect(nav).toHaveTextContent('Computer');
    expect(nav).toHaveTextContent('Usage');
    expect(fetchMock).toHaveBeenCalledWith('/api/sign-in', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'the-owner-key' }),
    });
  });

  it('disables the button while the request is in flight', async () => {
    let settle: (result: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/session') return jsonResponse({ signedIn: false });
      if (url === '/api/sign-in') return pending;
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({ sessionId: 'session-1', messages: [] });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderApp();

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Owner key'), 'the-owner-key');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(screen.getByRole('button', { name: /signing in/i })).toBeDisabled();
    await act(async () => settle(response(204)));
    expect(await screen.findByRole('heading', { name: 'Chat' })).toBeInTheDocument();
  });

  it('signs out from the shell and returns to the form', async () => {
    const fetchMock = serve({ signIn: 204, signOut: 204 });
    renderApp();
    const user = await signIn();

    await user.click(await screen.findByRole('button', { name: 'Sign out' }));

    expect(await screen.findByLabelText('Owner key')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith('/api/sign-out', {
      method: 'POST',
      credentials: 'same-origin',
    });
  });
});

describe('the session', () => {
  it('keeps the owner signed in across a reload', async () => {
    serve({ session: true, messages: [] });
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Chat' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Owner key')).not.toBeInTheDocument();
  });
});

describe('app shell', () => {
  it('opens the Chat, Computer and Usage tabs at their own addresses', async () => {
    serve({ signIn: 204 });
    renderApp();
    const user = await signIn();
    await screen.findByRole('heading', { name: 'Chat' });

    await user.click(screen.getByRole('link', { name: 'Computer' }));
    expect(screen.getByRole('heading', { name: 'Computer' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Computer' })).toHaveClass('active');

    await user.click(screen.getByRole('link', { name: 'Usage' }));
    expect(screen.getByRole('heading', { name: 'Usage' })).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Chat' }));
    expect(screen.getByRole('heading', { name: 'Chat' })).toBeInTheDocument();
  });

  it('sends the old /desktop bookmark to the Computer tab (S67)', async () => {
    serve({ signIn: 204 });
    renderApp(['/desktop']);

    await signIn();

    expect(await screen.findByRole('heading', { name: 'Computer' })).toBeInTheDocument();
    expect(screen.getByTestId('computer-view')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Computer' })).toHaveClass('active');
  });

  it('keeps a bookmarked tab through sign-in', async () => {
    serve({ signIn: 204 });
    renderApp(['/usage']);

    await signIn();

    expect(await screen.findByRole('heading', { name: 'Usage' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Chat' })).not.toBeInTheDocument();
  });
});
