import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE = 'button:not(:disabled), select:not(:disabled), input:not(:disabled), [tabindex="0"]';

/**
 * Behaviour for the `[data-popover]` inside `anchorRef`, identified by `openKey` (`null` = closed):
 * closes on Escape and on presses outside the popover and its `[data-popover-trigger]`, moves focus
 * in on open and back to the trigger on Escape, and supports arrow keys inside `role="menu"`.
 */
export function useDismissable(
  anchorRef: RefObject<HTMLElement | null>,
  openKey: string | null,
  onClose: () => void,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const anchor = anchorRef.current;
    if (openKey === null || !anchor) return;

    const trigger = document.activeElement as HTMLElement | null;
    const popover = anchor.querySelector<HTMLElement>('[data-popover]');
    popover?.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true });

    const handlePointerDown = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      const inside = target?.closest?.('[data-popover], [data-popover-trigger]');
      if (!inside || !anchor.contains(inside)) onCloseRef.current();
    };

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        onCloseRef.current();
        if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        return;
      }
      if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
      const menu = anchor.querySelector<HTMLElement>('[data-popover][role="menu"]');
      if (!menu?.contains(document.activeElement)) return;
      const items = Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')).filter(
        (item) => !item.hasAttribute('disabled'),
      );
      if (items.length === 0) return;
      ev.preventDefault();
      const index = items.indexOf(document.activeElement as HTMLElement);
      const step = ev.key === 'ArrowDown' ? 1 : -1;
      items[(index + step + items.length) % items.length]?.focus();
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    anchor.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      anchor.removeEventListener('keydown', handleKeyDown);
    };
  }, [anchorRef, openKey]);
}
