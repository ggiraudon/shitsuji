import { useEffect, useState } from 'react';

/** The breakpoint at which the desktop can sit beside the chat (S67). */
export const SPLIT_MIN_WIDTH = 1280;
export const SPLIT_QUERY = `(min-width: ${SPLIT_MIN_WIDTH}px)`;

/** True on a screen wide enough for the side-by-side layout; no toggle is offered below it. */
export function useWideScreen(query = SPLIT_QUERY): boolean {
  const [wide, setWide] = useState(
    () => typeof window.matchMedia === 'function' && window.matchMedia(query).matches,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(query);
    const update = () => setWide(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);

  return wide;
}
