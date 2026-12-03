import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

// The Computer tab's noVNC client is exercised in its own tests; here it is only a route target.
vi.mock('./computer/ComputerView', () => ({
  ComputerView: () => <div data-testid="computer-view">The desktop</div>,
}));

/** A minimal fetch response: the client reads only `ok` and `status`. */
function response(status: number): Response {
  return { ok: status >= 200 && status < 300, status } as Response;
}

function mockFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn();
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
  await user.type(screen.getByLabelText('Owner key'), key);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  return user;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sign in', () => {
  it('shows an error and keeps the form for a wrong key', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(response(401));
    renderApp();

    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Owner key'), 'not-the-key');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/not accepted/i);
    expect(screen.getByLabelText('Owner key')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Chat' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the key as JSON and reaches the app shell', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(response(204));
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
    const fetchMock = mockFetch();
    fetchMock.mockReturnValueOnce(pending);
    renderApp();

    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Owner key'), 'the-owner-key');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(screen.getByRole('button', { name: /signing in/i })).toBeDisabled();
    settle(response(204));
    expect(await screen.findByRole('heading', { name: 'Chat' })).toBeInTheDocument();
  });

  it('signs out from the shell and returns to the form', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(response(204));
    renderApp();
    const user = await signIn();

    fetchMock.mockResolvedValueOnce(response(204));
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));

    expect(await screen.findByLabelText('Owner key')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith('/api/sign-out', {
      method: 'POST',
      credentials: 'same-origin',
    });
  });
});

describe('app shell', () => {
  it('opens the Chat, Computer and Usage tabs at their own addresses', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(response(204));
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
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(response(204));
    renderApp(['/desktop']);

    await signIn();

    expect(await screen.findByRole('heading', { name: 'Computer' })).toBeInTheDocument();
    expect(screen.getByTestId('computer-view')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Computer' })).toHaveClass('active');
  });

  it('keeps a bookmarked tab through sign-in', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(response(204));
    renderApp(['/usage']);

    await signIn();

    expect(await screen.findByRole('heading', { name: 'Usage' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Chat' })).not.toBeInTheDocument();
  });
});
