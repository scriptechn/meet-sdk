import { useCallback, useEffect, useState, type RefObject } from 'react';

export function useFullscreen(ref: RefObject<HTMLElement | null>): {
  readonly supported: boolean;
  readonly active: boolean;
  toggle(): void;
} {
  const [supported, setSupported] = useState(false);
  const [active, setActive] = useState(false);

  useEffect(() => {
    setSupported(document.fullscreenEnabled === true);
    const sync = () => setActive(document.fullscreenElement === ref.current && ref.current !== null);
    sync();
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, [ref]);

  const toggle = useCallback(() => {
    const change =
      document.fullscreenElement === ref.current
        ? document.exitFullscreen()
        : ref.current?.requestFullscreen();
    void change?.catch(() => {
      // Blocked by the embedding page (e.g. an iframe without allow="fullscreen")
    });
  }, [ref]);

  return { supported, active, toggle };
}
