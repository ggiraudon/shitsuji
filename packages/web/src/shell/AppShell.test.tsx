import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOCK_STORAGE_KEY } from '../computer/useDockPreference';
import { AppShell } from './AppShell';

// The dock mounts the real ComputerView in the app; this test is about the layout and the choice.
vi.mock('../computer/ComputerView', () => ({
  ComputerView: () => <div data-testid="docked-desktop">Docked desktop</div>,
}));

function setWide(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

function renderShell() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route element={<AppShell onSignedOut={() => undefined} />}>
          <Route index element={<h1>Chat</h1>} />
          <Route path="computer" element={<h1>Computer</h1>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe('side-by-side desktop (S67)', () => {
  it('offers no toggle on a narrow screen, even when the device remembered it', () => {
    setWide(false);
    window.localStorage.setItem(DOCK_STORAGE_KEY, 'on');
    renderShell();

    expect(screen.queryByRole('button', { name: /desktop/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('docked-desktop')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Chat' })).toBeInTheDocument();
  });

  it('docks the desktop beside the chat and remembers the choice on this device', async () => {
    setWide(true);
    const user = userEvent.setup();
    const { unmount } = renderShell();

    const toggle = screen.getByRole('button', { name: 'Show desktop' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('docked-desktop')).not.toBeInTheDocument();

    await user.click(toggle);

    expect(screen.getByRole('button', { name: 'Hide desktop' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('docked-desktop')).toBeInTheDocument();
    expect(screen.getByLabelText('Desktop beside the chat')).toBeInTheDocument();
    expect(window.localStorage.getItem(DOCK_STORAGE_KEY)).toBe('on');

    unmount();
    renderShell();
    expect(screen.getByRole('button', { name: 'Hide desktop' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('docked-desktop')).toBeInTheDocument();
  });

  it('turns the dock off again and stores that too', async () => {
    setWide(true);
    window.localStorage.setItem(DOCK_STORAGE_KEY, 'on');
    const user = userEvent.setup();
    renderShell();

    const toggle = screen.getByRole('button', { name: 'Hide desktop' });
    await user.click(toggle);

    expect(screen.getByRole('button', { name: 'Show desktop' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.queryByTestId('docked-desktop')).not.toBeInTheDocument();
    expect(window.localStorage.getItem(DOCK_STORAGE_KEY)).toBe('off');
  });
});
