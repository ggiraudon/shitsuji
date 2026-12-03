import { useEffect, useState } from 'react';

/** Where this device remembers the side-by-side desktop choice (S67). */
export const DOCK_STORAGE_KEY = 'shitsuji.computer.docked';

function readPreference(): boolean {
  try {
    return window.localStorage.getItem(DOCK_STORAGE_KEY) === 'on';
  } catch {
    // Private browsing or a storage policy can refuse localStorage; the dock still works this visit.
    return false;
  }
}

/**
 * The per-device dock choice. localStorage is guarded: a browser that refuses it still gets a
 * toggle, just without the memory.
 */
export function useDockPreference(): [boolean, (next: boolean) => void] {
  const [docked, setDocked] = useState(readPreference);

  useEffect(() => {
    try {
      window.localStorage.setItem(DOCK_STORAGE_KEY, docked ? 'on' : 'off');
    } catch {
      // Remembering is a convenience; the layout must not break without it.
    }
  }, [docked]);

  return [docked, setDocked];
}
