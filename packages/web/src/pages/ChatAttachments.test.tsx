import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageDto } from '@shitsuji/shared';
import { ChatPage } from './ChatPage';
import { MemoryRouter } from 'react-router-dom';
import { ComputerActionsProvider } from '../computer/TakeoverContext';
import { FakeSocket } from '../test/fakeSocket';

const SESSION = 'session-1';

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => vi.unstubAllGlobals());

describe('attachments in the chat', () => {
  it('sends an image as multipart and shows it back as an image part', async () => {
    const stored: MessageDto[] = [];
    let sent: FormData | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/sessions/main/messages')) {
        return jsonResponse({ sessionId: SESSION, messages: [...stored] });
      }
      if (url === '/api/messages') {
        sent = init?.body as FormData;
        stored.push({
          id: 'm-photo',
          role: 'user',
          author: 'owner',
          text: '',
          images: [
            {
              mediaType: 'image/png',
              ref: 'sessions/1/images/photo.png',
              name: 'photo.png',
            },
          ],
          toolCalls: [],
          toolResults: [],
          withdrawn: false,
          createdAt: '2026-12-02T10:00:00.000Z',
        });
        return jsonResponse({ sessionId: SESSION, turnId: 't1', steered: false }, 202);
      }
      if (url === '/api/turns/t1') {
        return jsonResponse({
          id: 't1',
          sessionId: SESSION,
          status: 'running',
          createdAt: '2026-12-02T10:00:00.000Z',
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <MemoryRouter>
        <ComputerActionsProvider>
          <ChatPage />
        </ComputerActionsProvider>
      </MemoryRouter>,
    );
    await screen.findByText('Say hello to start the conversation.');

    const user = userEvent.setup();
    const image = new File([new Uint8Array([1, 2, 3])], 'photo.png', { type: 'image/png' });
    await user.upload(screen.getByLabelText('Attach files'), image);
    await user.type(screen.getByLabelText('Message'), 'What is this?');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(sent).toBeInstanceOf(FormData));
    expect(sent!.get('content')).toBe('What is this?');
    const file = sent!.get('files') as File;
    expect(file.name).toBe('photo.png');
    expect(file.type).toBe('image/png');

    const shown = await screen.findByRole('img', { name: 'photo.png' });
    expect(shown).toHaveAttribute('src', '/api/files?path=sessions%2F1%2Fimages%2Fphoto.png');
  });
});
