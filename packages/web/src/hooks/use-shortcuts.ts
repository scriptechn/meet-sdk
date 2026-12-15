import { useEffect, useRef } from 'react';

export type MeetShortcut = 'mic' | 'camera' | 'chat' | 'participants';

const SHORTCUT_KEYS: Readonly<Record<string, MeetShortcut>> = {
  m: 'mic',
  v: 'camera',
  c: 'chat',
  p: 'participants',
};

export interface ShortcutEventLike {
  readonly key: string;
  readonly code?: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly repeat?: boolean;
  readonly defaultPrevented?: boolean;
  readonly target?: unknown;
}

function isTypingTarget(target: unknown): boolean {
  const el = target as { tagName?: unknown; isContentEditable?: unknown } | null | undefined;
  if (!el || typeof el.tagName !== 'string') return false;
  return (
    el.isContentEditable === true || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName.toUpperCase())
  );
}

/** Maps a key press to a meeting shortcut, or `null` while the user is typing or using a modifier. */
export function resolveShortcut(ev: ShortcutEventLike): MeetShortcut | null {
  if (ev.defaultPrevented || ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return null;
  if (isTypingTarget(ev.target)) return null;
  // Arabic, Cyrillic and other layouts report their own letters in `key`, so fall back to `code`
  const key = /^[a-z]$/i.test(ev.key)
    ? ev.key.toLowerCase()
    : (/^Key([A-Z])$/.exec(ev.code ?? '')?.[1]?.toLowerCase() ?? '');
  return SHORTCUT_KEYS[key] ?? null;
}

export type ShortcutHandlers = Partial<Record<MeetShortcut, (() => void) | undefined>>;

export function useShortcuts(enabled: boolean, handlers: ShortcutHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (ev: KeyboardEvent) => {
      // Shadow DOM retargets `ev.target`, so read the innermost element
      const target = ev.composedPath()[0] ?? ev.target;
      const shortcut = resolveShortcut({
        key: ev.key,
        code: ev.code,
        ctrlKey: ev.ctrlKey,
        metaKey: ev.metaKey,
        altKey: ev.altKey,
        repeat: ev.repeat,
        defaultPrevented: ev.defaultPrevented,
        target,
      });
      const handler = shortcut ? handlersRef.current[shortcut] : undefined;
      if (!handler) return;
      ev.preventDefault();
      handler();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [enabled]);
}
