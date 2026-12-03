import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopControlStatus } from '../api/desktop';
import { ComputerView } from './ComputerView';
import type { CreateNovnc, NovncConnection } from './novnc';

interface FakeConnection extends NovncConnection {
  url: string;
  password?: string;
  listeners: Map<string, (event: { detail?: { clean?: boolean } }) => void>;
  disconnect: ReturnType<typeof vi.fn>;
  emit: (type: string, event?: { detail?: { clean?: boolean } }) => void;
}

interface FakeClient {
  loadRfb: () => Promise<CreateNovnc>;
  created: FakeConnection[];
}

function fakeClient(): FakeClient {
  const created: FakeConnection[] = [];
  const create: CreateNovnc = (target, url, options) => {
    target.textContent = 'novnc canvas';
    const listeners = new Map<string, (event: { detail?: { clean?: boolean } }) => void>();
    const connection: FakeConnection = {
      viewOnly: false,
      scaleViewport: false,
      url,
      ...(options.credentials?.password !== undefined && {
        password: options.credentials.password,
      }),
      listeners,
      disconnect: vi.fn(),
      addEventListener(type, listener) {
        listeners.set(type, listener);
      },
      emit(type, event = {}) {
        listeners.get(type)?.(event);
      },
    };
    created.push(connection);
    return connection;
  };
  return { loadRfb: async () => create, created };
}

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

/** A tiny in-memory core: status, credentials, take and give back, as the S51 routes answer. */
function mockDesktop(): ReturnType<typeof vi.fn> {
  let status: DesktopControlStatus = { mode: 'agent' };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === '/desktop/status') return json(status);
    if (path === '/desktop/credentials') {
      return json({
        viewOnlyPassword: 'view-pass',
        mode: status.mode,
        ...(status.mode === 'owner' && { fullControlPassword: 'full-pass' }),
      });
    }
    if (path === '/desktop/take') {
      status = { mode: 'owner', requestedBy: 'owner', since: '2026-12-02T10:00:00.000Z' };
      return json(status);
    }
    if (path === '/desktop/give-back') {
      status = { mode: 'agent' };
      return json(status);
    }
    throw new Error(`unexpected fetch ${path}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Computer tab (S67)', () => {
  it('is watch-only by default and sends no keyboard or pointer input', async () => {
    const fetchMock = mockDesktop();
    const client = fakeClient();
    render(<ComputerView loadRfb={client.loadRfb} pollMs={0} />);

    expect(await screen.findByText('Watch-only')).toBeInTheDocument();
    expect(screen.getByText('The agent is in control; you are watching.')).toBeInTheDocument();
    await waitFor(() => expect(client.created).toHaveLength(1));

    const connection = client.created[0]!;
    expect(connection.viewOnly).toBe(true);
    expect(connection.scaleViewport).toBe(true);
    expect(connection.url).toContain('/desktop/stream');
    expect(connection.url).not.toContain('control=full');
    expect(connection.password).toBe('view-pass');
    expect(screen.getByRole('button', { name: 'Take control' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Give back' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/desktop/status',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('takes control with the session cookie and gives it back', async () => {
    const fetchMock = mockDesktop();
    const client = fakeClient();
    const user = userEvent.setup();
    render(<ComputerView loadRfb={client.loadRfb} pollMs={0} />);

    await user.click(await screen.findByRole('button', { name: 'Take control' }));

    expect(await screen.findByText('You have control')).toBeInTheDocument();
    expect(screen.getByText('You took the desktop.')).toBeInTheDocument();
    await waitFor(() => expect(client.created).toHaveLength(2));
    expect(client.created[1]!.viewOnly).toBe(false);
    expect(client.created[1]!.url).toContain('control=full');
    expect(client.created[1]!.password).toBe('full-pass');
    expect(client.created[0]!.disconnect).toHaveBeenCalled();
    expect(screen.getByText(/do not type passwords/i)).toBeInTheDocument();

    expect(fetchMock).toHaveBeenCalledWith(
      '/desktop/take',
      expect.objectContaining({ method: 'POST', credentials: 'same-origin' }),
    );

    await user.click(screen.getByRole('button', { name: 'Give back' }));

    expect(await screen.findByText('Watch-only')).toBeInTheDocument();
    await waitFor(() => expect(client.created).toHaveLength(3));
    expect(client.created[2]!.viewOnly).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      '/desktop/give-back',
      expect.objectContaining({ method: 'POST', credentials: 'same-origin' }),
    );
  });

  it('shows the mode and reason when the agent asked for control', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/desktop/status') {
          return json({
            mode: 'owner',
            subject: 'browser',
            requestedBy: 'agent',
            reason: 'The sign-in page needs a one-time code.',
          } satisfies DesktopControlStatus);
        }
        return json({
          viewOnlyPassword: 'view-pass',
          fullControlPassword: 'full-pass',
          mode: 'owner',
        });
      }),
    );
    const client = fakeClient();
    render(<ComputerView loadRfb={client.loadRfb} pollMs={0} />);

    expect(await screen.findByText('You have control')).toBeInTheDocument();
    expect(screen.getByText(/the browser/i)).toHaveTextContent(
      'The agent asked for the browser: “The sign-in page needs a one-time code.”',
    );
  });

  it('connects only while the view is visible and closes when it hides', async () => {
    mockDesktop();
    const client = fakeClient();
    const { rerender } = render(
      <ComputerView active={false} loadRfb={client.loadRfb} pollMs={0} />,
    );

    expect(client.created).toHaveLength(0);
    expect(
      screen.getByText('The desktop is hidden while this view is closed.'),
    ).toBeInTheDocument();

    rerender(<ComputerView active loadRfb={client.loadRfb} pollMs={0} />);
    await waitFor(() => expect(client.created).toHaveLength(1));

    rerender(<ComputerView active={false} loadRfb={client.loadRfb} pollMs={0} />);
    await waitFor(() => expect(client.created[0]!.disconnect).toHaveBeenCalled());
    expect(
      screen.getByText('The desktop is hidden while this view is closed.'),
    ).toBeInTheDocument();
  });

  it('puts the keyboard on Take control when opened from a takeover request', async () => {
    mockDesktop();
    const client = fakeClient();
    render(<ComputerView autoFocusTake loadRfb={client.loadRfb} pollMs={0} />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Take control' })).toHaveFocus());
  });
});
