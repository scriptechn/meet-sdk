export type StageLayout = 'empty' | 'solo' | 'duo' | 'grid' | 'spotlight';

/**
 * Picks the stage arrangement:
 * - `spotlight`: someone shares a screen, which takes the stage; everyone else docks in a filmstrip
 * - `duo`: one other person, shown full-bleed with a floating self view
 * - `solo`: you are alone
 * - `grid`: everything else
 */
export function resolveStageLayout(
  tiles: readonly { readonly isLocal: boolean; readonly isScreenShare: boolean }[],
): StageLayout {
  if (tiles.length === 0) return 'empty';
  if (tiles.some((t) => t.isScreenShare)) return 'spotlight';
  if (tiles.length === 1) return 'solo';
  if (tiles.length === 2 && tiles.filter((t) => t.isLocal).length === 1) return 'duo';
  return 'grid';
}

export interface GridTileSize {
  readonly columns: number;
  readonly width: number;
  readonly height: number;
}

/** Largest tile of the given aspect ratio that fits `count` tiles into the container. */
export function computeGridTileSize(
  containerWidth: number,
  containerHeight: number,
  count: number,
  gap = 12,
  aspect = 16 / 9,
): GridTileSize | null {
  if (containerWidth <= 0 || containerHeight <= 0 || count <= 0) return null;

  let best: GridTileSize | null = null;
  for (let columns = 1; columns <= count; columns += 1) {
    const rows = Math.ceil(count / columns);
    const maxWidth = (containerWidth - gap * (columns - 1)) / columns;
    const maxHeight = (containerHeight - gap * (rows - 1)) / rows;
    if (maxWidth <= 0 || maxHeight <= 0) continue;
    const width = Math.floor(Math.min(maxWidth, maxHeight * aspect));
    if (width > (best?.width ?? 0)) {
      best = { columns, width, height: Math.floor(width / aspect) };
    }
  }
  return best;
}
