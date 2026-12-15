export type StageLayout = 'empty' | 'solo' | 'duo' | 'grid' | 'spotlight';

export type StageLayoutMode = 'auto' | 'gallery' | 'speaker';

export interface StageLayoutTile {
  readonly key?: string;
  readonly peerId?: string;
  readonly isLocal: boolean;
  readonly isScreenShare: boolean;
  readonly isActiveSpeaker?: boolean;
}

export interface ResolveStageLayoutOptions {
  readonly mode?: StageLayoutMode;
  readonly pinnedKey?: string | null;
}

/**
 * Picks the stage arrangement:
 * - `'gallery'` mode: forces equal-sized grid tiles for all participants (even 1:1 side-by-side)
 * - `'speaker'` mode: hero spotlight with everyone else in a filmstrip (when 2+ tiles)
 * - `'auto'` mode (default):
 *   - `spotlight`: someone is pinned or shares a screen
 *   - `duo`: one other person, shown full-bleed with a floating self view
 *   - `solo`: you are alone
 *   - `grid`: everything else (3+ participants or multiple remotes)
 */
export function resolveStageLayout(
  tiles: readonly StageLayoutTile[],
  modeOrOptions: StageLayoutMode | ResolveStageLayoutOptions = 'auto',
): StageLayout {
  if (tiles.length === 0) return 'empty';

  const options: ResolveStageLayoutOptions =
    typeof modeOrOptions === 'string' ? { mode: modeOrOptions } : modeOrOptions;
  const mode = options.mode ?? 'auto';
  const hasPin = Boolean(
    options.pinnedKey && tiles.some((tile) => tile.key === options.pinnedKey),
  );

  if (mode === 'gallery') {
    return 'grid';
  }

  if (mode === 'speaker') {
    return tiles.length === 1 ? 'solo' : 'spotlight';
  }

  if (hasPin || tiles.some((t) => t.isScreenShare)) return 'spotlight';
  if (tiles.length === 1) return 'solo';
  if (tiles.length === 2 && tiles.filter((t) => t.isLocal).length === 1) return 'duo';
  return 'grid';
}

/**
 * Picks the hero spotlight tile key:
 * 1. Explicitly pinned tile (when still present)
 * 2. Active screen share (remote preferred over local)
 * 3. Current active speaker
 * 4. Optional previous active speaker key (avoids jumping on brief pauses)
 * 5. First remote participant, falling back to the first tile
 */
export function resolveSpotlightKey<T extends StageLayoutTile & { readonly key: string }>(
  tiles: readonly T[],
  pinnedKey?: string | null,
  fallbackSpeakerKey?: string | null,
): string | undefined {
  if (tiles.length === 0) return undefined;

  if (pinnedKey) {
    const pinned = tiles.find((t) => t.key === pinnedKey);
    if (pinned) return pinned.key;
  }

  const screen =
    tiles.find((t) => t.isScreenShare && !t.isLocal) ??
    tiles.find((t) => t.isScreenShare);
  if (screen) return screen.key;

  const activeSpeaker = tiles.find((t) => t.isActiveSpeaker && !t.isScreenShare);
  if (activeSpeaker) return activeSpeaker.key;

  if (fallbackSpeakerKey) {
    const remembered = tiles.find(
      (t) => t.key === fallbackSpeakerKey && !t.isScreenShare,
    );
    if (remembered) return remembered.key;
  }

  return (tiles.find((t) => !t.isLocal && !t.isScreenShare) ?? tiles[0])?.key;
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
