import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalDto, LiveEvent, MessageDto } from '@shitsuji/shared';
import { ComputerActionsProvider } from '../computer/TakeoverContext';
import { ChatPage } from './ChatPage';
import { FakeSocket } from '../test/fakeSocket';

const SESSION = 'session-1';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function message(
  id: string,
  author: 'owner' | 'assistant',
  text: string,
  turnId?: string,
): MessageDto {
  return {
    id,
    role: author === 'owner' ? 'user' : 'assistant',
    author,
    text,
    toolCalls: [],
    toolResults: [],
    withdrawn: false,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...(turnId && { turnId }),
  };
}

function renderChat() {
  return render(
    <MemoryRouter>
      <ComputerActionsProvider>
        <ChatPage />
        <LocationProbe />
      </ComputerActionsProvider>
    </MemoryRouter>,
  );
}

function LocationProbe() {
  const location = useLocation();
  return <p data-testid="path">{`${location.pathname}${location.search}`}</p>;
}

function approval(overrides: Partial<ApprovalDto> = {}): ApprovalDto {
  return {
    id: 'a1',
    turnId: 't1',
    sessionId: SESSION,
    tool: 'shell.exec',
    effect: 'execute',
    target: 'workspace',
    summary: 'shell.exec (execute) "rm -rf build"',
    reason: 'It deletes files.',
    arguments: {},
    actionHash: 'a'.repeat(64),
    status: 'pending',
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

function activity(receipts: unknown[] = []) {
  return jsonResponse({ since: '2026-12-01T00:00:00.000Z', receipts });
}

function delta(turnId: string, text: string): LiveEvent {
  return { type: 'turn.text_delta', turnId, sessionId: SESSION, text };
}

function running(turnId: string): LiveEvent {
  return { type: 'turn.status', turnId, sessionId: SESSION, status: 'running' };
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the chat', () => {
  it('streams the reply and shows what the agent is doing', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({ sessionId: SESSION, messages: [] });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();

    expect(await screen.findByText('Say hello to start the conversation.')).toBeInTheDocument();
    const socket = FakeSocket.instances[0]!;
    await act(async () => socket.open());
    act(() => socket.emit(running('t1')));
    expect(screen.getByText('Thinking…')).toBeInTheDocument();

    act(() =>
      socket.emit({
        type: 'tool.started',
        turnId: 't1',
        sessionId: SESSION,
        toolName: 'browser.snapshot',
        toolCallId: 'call-1',
      }),
    );
    expect(screen.getByText('Reading the page…')).toBeInTheDocument();

    act(() => {
      socket.emit(delta('t1', 'Hel'));
      socket.emit(delta('t1', 'lo'));
    });
    expect(await screen.findByText('Hello')).toBeInTheDocument();
  });

  it('stops the running turn', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({ sessionId: SESSION, messages: [] });
      }
      if (url === '/api/turns/t1/stop') return jsonResponse({ stopped: true });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();
    await screen.findByText('Say hello to start the conversation.');

    const socket = FakeSocket.instances[0]!;
    await act(async () => socket.open());
    act(() => socket.emit(running('t1')));

    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Stop' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/turns/t1/stop', {
        method: 'POST',
        credentials: 'same-origin',
      }),
    );
  });

  it('keeps the composer open and steers a running turn', async () => {
    const stored: MessageDto[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({ sessionId: SESSION, messages: [...stored] });
      }
      if (url === '/api/messages') {
        stored.push(message('m-sent', 'owner', 'Look closer'));
        return jsonResponse({ sessionId: SESSION, turnId: 't1', steered: true }, 202);
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();
    await screen.findByText('Say hello to start the conversation.');

    const socket = FakeSocket.instances[0]!;
    await act(async () => socket.open());
    act(() => socket.emit(running('t1')));

    const input = screen.getByLabelText('Message');
    expect(input).toBeEnabled();
    const user = userEvent.setup();
    await user.type(input, 'Look closer');
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeEnabled();
    await user.click(send);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/messages', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Look closer' }),
      }),
    );
    expect(await screen.findByText('Look closer')).toBeInTheDocument();
  });

  it('reconnects after a drop and resyncs the open turn', async () => {
    const stored: MessageDto[] = [message('m1', 'owner', 'Hello')];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({ sessionId: SESSION, messages: [...stored] });
      }
      if (url === '/api/turns/t1') {
        return jsonResponse({
          id: 't1',
          sessionId: SESSION,
          status: 'running',
          createdAt: '2026-12-01T10:00:00.000Z',
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();
    await screen.findByText('Hello');

    const first = FakeSocket.instances[0]!;
    await act(async () => first.open());
    act(() => first.emit(running('t1')));
    act(() => first.drop());

    expect(await screen.findByText(/Live updates paused/)).toBeInTheDocument();
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(2), { timeout: 2500 });

    const second = FakeSocket.instances[1]!;
    await act(async () => second.open());
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/turns/t1', {
        credentials: 'same-origin',
      }),
    );

    stored.push(message('m2', 'assistant', 'Done.'));
    await act(async () => {
      second.emit({
        type: 'turn.status',
        turnId: 't1',
        sessionId: SESSION,
        status: 'succeeded',
        reply: 'Done.',
      });
    });
    expect(await screen.findByText('Done.')).toBeInTheDocument();
  });

  it('loads older messages when asked and keeps them above the recent page', async () => {
    const recent = Array.from({ length: 50 }, (_, index) =>
      message(`m${index + 1}`, index % 2 === 0 ? 'owner' : 'assistant', `Recent ${index + 1}`),
    );
    const older = [message('old-1', 'owner', 'Older message')];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        const before = new URL(url, 'http://localhost').searchParams.get('before');
        return before
          ? jsonResponse({ sessionId: SESSION, messages: older })
          : jsonResponse({ sessionId: SESSION, messages: recent });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();
    await screen.findByText('Recent 50');

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Load older messages' }));

    expect(await screen.findByText('Older message')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('before=m1'),
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('loads older messages automatically when the thread reaches the top', async () => {
    const recent = Array.from({ length: 50 }, (_, index) =>
      message(`m${index + 1}`, index % 2 === 0 ? 'owner' : 'assistant', `Recent ${index + 1}`),
    );
    const older = [message('old-1', 'owner', 'Older message')];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        const before = new URL(url, 'http://localhost').searchParams.get('before');
        return before
          ? jsonResponse({ sessionId: SESSION, messages: older })
          : jsonResponse({ sessionId: SESSION, messages: recent });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();
    await screen.findByText('Recent 50');

    const log = screen.getByRole('log');
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(log, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    fireEvent.scroll(log);

    expect(await screen.findByText('Older message')).toBeInTheDocument();
  });

  it('offers a retry when the history cannot load', async () => {
    let historyCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        historyCalls += 1;
        if (historyCalls === 1) return jsonResponse({ error: 'down' }, 500);
        return jsonResponse({
          sessionId: SESSION,
          messages: [message('m1', 'owner', 'Back again')],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load/i);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Back again')).toBeInTheDocument();
  });

  it('renders Markdown, links in a new tab and never raw HTML', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({
          sessionId: SESSION,
          messages: [
            message(
              'm1',
              'assistant',
              '**bold** and a [site](https://example.com)\n\n```ts\nconst answer = 42;\n```\n\n' +
                '![a cat](https://attacker.example/cat.png)\n\n' +
                '![tiny](data:image/png;base64,iVBORw0KGgo=)\n\n' +
                '<img src=x onerror="alert(1)">',
            ),
          ],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = renderChat();

    expect(await screen.findByText('bold')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'site' });
    expect(link).toHaveAttribute('href', 'https://example.com');
    expect(link).toHaveAttribute('target', '_blank');
    expect(container.querySelector('pre code')?.textContent).toContain('const answer = 42;');
    const remote = screen.getByRole('link', { name: 'a cat' });
    expect(remote).toHaveAttribute('href', 'https://attacker.example/cat.png');
    expect(container.querySelector('img[src="https://attacker.example/cat.png"]')).toBeNull();
    expect(container.querySelector('img[src^="data:image/png"]')).not.toBeNull();
    expect(container.querySelector('img[src="x"]')).toBeNull();
  });

  it('shows a pending approval and answers it by id', async () => {
    const pending = approval();
    let answered = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({
          sessionId: SESSION,
          messages: [message('m1', 'owner', 'Delete it')],
        });
      }
      if (url === '/api/approvals') {
        return jsonResponse({ approvals: answered ? [] : [pending] });
      }
      if (url === '/api/approvals/a1') {
        answered = true;
        return jsonResponse({ approval: { ...pending, status: 'approved' } });
      }
      if (url.startsWith('/api/activity')) return activity();
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();

    const card = await screen.findByRole('region', { name: 'Approval needed' });
    expect(card).toHaveTextContent('shell.exec');
    expect(card).toHaveTextContent('workspace');
    expect(card).toHaveTextContent('It deletes files.');

    const user = userEvent.setup();
    await user.click(within(card).getByRole('button', { name: 'Approve' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/approvals/a1', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    await waitFor(() => expect(screen.queryByText('Approval needed')).not.toBeInTheDocument());
  });

  it('closes an approval card that is resolved somewhere else', async () => {
    let pending: ApprovalDto[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({ sessionId: SESSION, messages: [] });
      }
      if (url === '/api/approvals') return jsonResponse({ approvals: pending });
      if (url.startsWith('/api/activity')) return activity();
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();
    await screen.findByText('Say hello to start the conversation.');

    const socket = FakeSocket.instances[0]!;
    await act(async () => socket.open());

    pending = [approval()];
    await act(async () => {
      socket.emit({
        type: 'approval.requested',
        approvalId: 'a1',
        turnId: 't1',
        sessionId: SESSION,
        tool: 'shell.exec',
        effect: 'execute',
        summary: 'shell.exec (execute)',
        actionHash: 'a'.repeat(64),
      });
    });
    expect(await screen.findByRole('region', { name: 'Approval needed' })).toBeInTheDocument();

    act(() =>
      socket.emit({
        type: 'approval.resolved',
        approvalId: 'a1',
        turnId: 't1',
        sessionId: SESSION,
        status: 'approved',
      }),
    );
    await waitFor(() => expect(screen.queryByText('Approval needed')).not.toBeInTheDocument());
  });

  it('shows a badge when a pending approval card is out of view', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({
          sessionId: SESSION,
          messages: [message('m1', 'owner', 'Delete it')],
        });
      }
      if (url === '/api/approvals') return jsonResponse({ approvals: [approval()] });
      if (url.startsWith('/api/activity')) return activity();
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();
    await screen.findByRole('region', { name: 'Approval needed' });

    const log = screen.getByRole('log');
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, writable: true, value: 0 });
    fireEvent.scroll(log);

    const badge = await screen.findByRole('button', { name: '1 approval needs you' });
    const user = userEvent.setup();
    await user.click(badge);
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: '1 approval needs you' }),
      ).not.toBeInTheDocument(),
    );
  });

  it("shows a turn's tool steps from the activity receipts", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({
          sessionId: SESSION,
          messages: [
            message('m1', 'owner', 'Check the build'),
            message('m2', 'assistant', 'Saved.', 't1'),
          ],
        });
      }
      if (url === '/api/approvals') return jsonResponse({ approvals: [] });
      if (url.startsWith('/api/activity')) {
        return activity([
          {
            turnId: 't1',
            sessionId: SESSION,
            tool: 'shell.exec',
            toolCallId: 'c1',
            effect: 'execute',
            target: 'workspace',
            outcome: 'ok',
            durationMs: 120,
            at: '2026-12-01T10:00:01.000Z',
          },
        ]);
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();

    await screen.findByText('Saved.');
    const user = userEvent.setup();
    await user.click(await screen.findByText('1 step'));

    expect(await screen.findByText('shell.exec')).toBeInTheDocument();
    expect(screen.getByText('workspace')).toBeInTheDocument();
    expect(screen.getByText('ok')).toBeInTheDocument();
  });

  it('shows tool steps while the reply is still streaming', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({ sessionId: SESSION, messages: [] });
      }
      if (url === '/api/approvals') return jsonResponse({ approvals: [] });
      if (url.startsWith('/api/activity')) return activity();
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();
    await screen.findByText('Say hello to start the conversation.');

    const socket = FakeSocket.instances[0]!;
    await act(async () => socket.open());
    act(() => socket.emit(running('t1')));
    act(() => socket.emit(delta('t1', 'Working')));
    act(() =>
      socket.emit({
        type: 'tool.started',
        turnId: 't1',
        sessionId: SESSION,
        toolName: 'browser.snapshot',
        toolCallId: 'call-1',
      }),
    );
    act(() =>
      socket.emit({
        type: 'tool.finished',
        turnId: 't1',
        sessionId: SESSION,
        toolName: 'browser.snapshot',
        toolCallId: 'call-1',
        ok: true,
      }),
    );

    const user = userEvent.setup();
    await user.click(await screen.findByText('1 step'));
    expect(await screen.findByText('browser.snapshot')).toBeInTheDocument();
    expect(screen.getByText('ok')).toBeInTheDocument();
  });

  it('opens the Computer tab from a takeover request', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({ sessionId: SESSION, messages: [] });
      }
      if (url === '/api/approvals') return jsonResponse({ approvals: [] });
      if (url.startsWith('/api/activity')) return activity();
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderChat();
    await screen.findByText('Say hello to start the conversation.');

    const socket = FakeSocket.instances[0]!;
    await act(async () => socket.open());
    await act(async () => {
      socket.emit({
        type: 'tool.started',
        turnId: 't1',
        sessionId: SESSION,
        toolName: 'computer.request_takeover',
        toolCallId: 'call-1',
      });
    });

    expect(await screen.findByText('The agent asks for your desktop')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open Computer' }));
    expect(screen.getByTestId('path')).toHaveTextContent('/computer?take=1');
  });
});
