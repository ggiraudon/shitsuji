import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { MessageDto } from '@shitsuji/shared';
import { ChatThread } from './ChatThread';

function message(overrides: Partial<MessageDto>): MessageDto {
  return {
    id: 'm1',
    role: 'user',
    author: 'owner',
    text: '',
    toolCalls: [],
    toolResults: [],
    withdrawn: false,
    createdAt: '2026-12-02T10:00:00.000Z',
    ...overrides,
  };
}

const props = {
  live: null,
  running: false,
  status: null,
  hasOlder: false,
  loadingOlder: false,
  onLoadOlder: () => undefined,
};

describe('the chat thread files', () => {
  it('shows an image part of an owner message by reference, never bytes', () => {
    render(
      <ChatThread
        {...props}
        messages={[
          message({
            text: '',
            images: [
              {
                mediaType: 'image/png',
                ref: 'sessions/1/images/photo.png',
                name: 'photo.png',
              },
            ],
          }),
        ]}
      />,
    );
    const image = screen.getByRole('img', { name: 'photo.png' });
    expect(image).toHaveAttribute('src', '/api/files?path=sessions%2F1%2Fimages%2Fphoto.png');
  });

  it('shows an agent-named file as a preview chip', () => {
    render(
      <ChatThread
        {...props}
        messages={[
          message({
            role: 'assistant',
            author: 'assistant',
            text: 'Saved it to [summary.pdf](reports/summary.pdf).',
          }),
        ]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Preview summary.pdf' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download summary.pdf' })).toHaveAttribute(
      'download',
      'summary.pdf',
    );
  });
});
