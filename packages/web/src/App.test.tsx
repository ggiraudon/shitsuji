import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

/** A minimal fetch response: the client reads only `ok` and `status`. */
function response(status: number): Response {
  return { ok: status >= 200 && status < 300, status } as Response;
}

function mockFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sign in', () => {
  it('shows an error and keeps the form for a wrong key', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(response(401));
    render(<App />);

    await user.type(screen.getByLabelText('Owner key'), 'not-the-key');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/not accepted/i);
    expect(screen.getByLabelText('Owner key')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Signed in' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the key as JSON and reaches the signed-in placeholder', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(response(204));
    render(<App />);

    await user.type(screen.getByLabelText('Owner key'), 'the-owner-key');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('heading', { name: 'Signed in' })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/sign-in', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'the-owner-key' }),
    });
  });

  it('disables the button while the request is in flight', async () => {
    const user = userEvent.setup();
    let settle: (result: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(pending));
    render(<App />);

    await user.type(screen.getByLabelText('Owner key'), 'the-owner-key');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(screen.getByRole('button', { name: /signing in/i })).toBeDisabled();

    settle(response(204));
    expect(await screen.findByRole('heading', { name: 'Signed in' })).toBeInTheDocument();
  });

  it('signs out and returns to the form', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(response(204)).mockResolvedValueOnce(response(204));
    render(<App />);

    await user.type(screen.getByLabelText('Owner key'), 'the-owner-key');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));

    expect(await screen.findByLabelText('Owner key')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith('/api/sign-out', {
      method: 'POST',
      credentials: 'same-origin',
    });
  });
});
