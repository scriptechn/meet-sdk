import type { ResolvedToolbarItem } from '@scriptechn/meet-react-core';

const ICON_BUTTON = 44;
const GAP = 6;
const CHEVRON = 24;
const DOCK_PADDING = 16;
const DIVIDER = 13;
const STAGE_MARGIN = 24;

/** Below this stage width the dock drops device chevrons and moves screen share into the menu. */
export const COMPACT_DOCK_WIDTH = 520;

function itemWidth(item: ResolvedToolbarItem): number {
  // Items without an icon show their label as text
  return (item.icon || item.component ? ICON_BUTTON : 28 + item.label.length * 7.5) + GAP;
}

/**
 * Splits primary toolbar items into those that fit the dock and those that fold into the
 * overflow menu. Order is preserved, so plugins with a lower `order` stay visible longest.
 */
export function fitToolbarItems(
  items: readonly ResolvedToolbarItem[],
  stageWidth: number | null,
  hasScreenShare: boolean,
  leaveWidth: number = ICON_BUTTON,
): {
  readonly visible: readonly ResolvedToolbarItem[];
  readonly folded: readonly ResolvedToolbarItem[];
} {
  if (stageWidth === null) return { visible: items, folded: [] };

  const compact = stageWidth < COMPACT_DOCK_WIDTH;
  const button = ICON_BUTTON + GAP;
  let remaining =
    stageWidth -
    STAGE_MARGIN -
    DOCK_PADDING -
    2 * DIVIDER -
    3 * button - // mic, camera, more
    (leaveWidth + GAP) -
    (compact ? 0 : 2 * CHEVRON + (hasScreenShare ? button : 0));

  let count = 0;
  for (const item of items) {
    remaining -= itemWidth(item);
    if (remaining < 0) break;
    count += 1;
  }
  return { visible: items.slice(0, count), folded: items.slice(count) };
}
