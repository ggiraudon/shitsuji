import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  ComputerActionsProvider,
  isTakeoverTool,
  takeoverSubjectOf,
  useComputerActions,
} from './TakeoverContext';

function Probe() {
  const { request, reportTakeoverRequest, openComputer } = useComputerActions();
  return (
    <div>
      <p>
        Request:{' '}
        {request ? `${request.subject}${request.reason ? `: ${request.reason}` : ''}` : 'none'}
      </p>
      <button
        type="button"
        onClick={() =>
          reportTakeoverRequest({ subject: 'browser', reason: 'A sign-in needs you.' })
        }
      >
        Report
      </button>
      <button type="button" onClick={() => openComputer({ takeControl: true })}>
        Open Computer
      </button>
      <button type="button" onClick={() => openComputer()}>
        Open Computer plainly
      </button>
    </div>
  );
}

function ComputerRoute() {
  const location = useLocation();
  return <h1>Computer{location.search}</h1>;
}

function renderProbe() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <ComputerActionsProvider>
        <Routes>
          <Route index element={<Probe />} />
          <Route path="computer" element={<ComputerRoute />} />
        </Routes>
      </ComputerActionsProvider>
    </MemoryRouter>,
  );
}

describe('the takeover actions shared with the chat (S67)', () => {
  it('recognises both takeover tools', () => {
    expect(takeoverSubjectOf('computer.request_takeover')).toBe('desktop');
    expect(takeoverSubjectOf('browser.request_takeover')).toBe('browser');
    expect(isTakeoverTool('browser.request_takeover')).toBe(true);
    expect(isTakeoverTool('browser.open')).toBe(false);
  });

  it('records a request and opens the Computer tab ready to take control', async () => {
    const user = userEvent.setup();
    renderProbe();

    await user.click(screen.getByRole('button', { name: 'Report' }));
    expect(screen.getByText('Request: browser: A sign-in needs you.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open Computer' }));
    expect(screen.getByRole('heading', { name: 'Computer?take=1' })).toBeInTheDocument();
  });

  it('opens the tab without the take hint for a plain visit', async () => {
    const user = userEvent.setup();
    renderProbe();

    await user.click(screen.getByRole('button', { name: 'Open Computer plainly' }));
    expect(screen.getByRole('heading', { name: 'Computer' })).toBeInTheDocument();
  });
});
