import { render, screen, within } from '@testing-library/react';
import type { ActivityResponse, UsageDto } from '@shitsuji/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsagePage } from './UsagePage';

const usage: UsageDto = {
  since: '2026-12-01T00:00:00.000Z',
  calls: 2,
  inputTokens: 1_200,
  outputTokens: 300,
  cost: { micros: 1_500_000, currency: 'USD' },
  rows: [
    {
      turnId: 'turn-1',
      purpose: 'chat',
      provider: 'deepseek',
      model: 'deepseek-flash',
      inputTokens: 1_000,
      outputTokens: 250,
      cost: { micros: 1_000_000, currency: 'USD' },
      at: '2026-12-02T09:00:00.000Z',
    },
    {
      turnId: 'turn-2',
      purpose: 'vision',
      provider: 'deepseek',
      model: 'deepseek-flash',
      inputTokens: 200,
      outputTokens: 50,
      cost: { micros: 500_000, currency: 'USD' },
      at: '2026-12-01T18:00:00.000Z',
    },
  ],
};

const activity: ActivityResponse = {
  since: '2026-12-01T00:00:00.000Z',
  receipts: [
    {
      turnId: 'turn-1',
      tool: 'browser.open',
      toolCallId: 'call-1',
      target: 'https://example.test',
      outcome: 'ok',
      durationMs: 120,
      allowedBy: { kind: 'rule', detail: 'read pages' },
      at: '2026-12-02T09:00:00.000Z',
    },
    {
      turnId: 'turn-2',
      tool: 'workspace.write',
      toolCallId: 'call-2',
      outcome: 'refused',
      deniedBecause: 'the path is outside the workspace',
      at: '2026-12-01T18:00:00.000Z',
    },
  ],
};

function json(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Usage page (S67)', () => {
  it('shows this month by day and purpose from /api/usage', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.startsWith('/api/usage?')) return json(usage);
      if (path.startsWith('/api/activity?')) return json(activity);
      throw new Error(`unexpected fetch ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<UsagePage />);

    const summary = await screen.findByRole('region', { name: 'This month' });
    expect(summary).toHaveTextContent(/Spend since 2026-12-01/);
    expect(summary).toHaveTextContent(/1\.50/);
    expect(summary).toHaveTextContent('2 model calls');
    expect(summary).toHaveTextContent('1,200 in');
    expect(summary).toHaveTextContent('300 out');

    const days = screen.getByRole('region', { name: 'By day' });
    expect(within(days).getByText('2026-12-02').closest('tr')).toHaveTextContent('1');
    expect(within(days).getByText('2026-12-01').closest('tr')).toHaveTextContent(/0\.50/);

    const purposes = screen.getByRole('region', { name: 'By purpose' });
    expect(within(purposes).getByText('chat').closest('tr')).toHaveTextContent(/1\.00/);
    expect(within(purposes).getByText('vision').closest('tr')).toHaveTextContent(/0\.50/);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/api\/usage\?since=/),
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('lists recent actions with their receipts from /api/activity', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path.startsWith('/api/usage?')) return json(usage);
        if (path.startsWith('/api/activity?')) return json(activity);
        throw new Error(`unexpected fetch ${path}`);
      }),
    );

    render(<UsagePage />);

    expect(await screen.findByText('browser.open')).toBeInTheDocument();
    expect(screen.getByText(/https:\/\/example\.test/)).toBeInTheDocument();
    expect(screen.getByText(/allowed by rule/)).toBeInTheDocument();
    expect(screen.getByText('workspace.write')).toBeInTheDocument();
    expect(screen.getByText(/Refused: the path is outside the workspace/)).toBeInTheDocument();
  });

  it('says when the API refuses the read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) }) as Response),
    );

    render(<UsagePage />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/session ended/i);
  });
});
