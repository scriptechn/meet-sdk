/** Stage presentation preference: automatic default, equal gallery grid, or focused speaker. */
export type MobileStageLayoutMode = 'auto' | 'gallery' | 'speaker';

/** Percentage-based frame inside the stage. `start` mirrors automatically in RTL layouts. */
export type StageFrame = {
  readonly start: `${number}%`;
  readonly top: `${number}%`;
  readonly width: `${number}%`;
  readonly height: `${number}%`;
};

const pct = (value: number): `${number}%` => `${Number(value.toFixed(4))}%`;

const frame = (start: number, top: number, width: number, height: number): StageFrame => ({
  start: pct(start),
  top: pct(top),
  width: pct(width),
  height: pct(height),
});

/** Most tiles shown at once. Further participants collapse into a "+N more" cell. */
export const MAX_GRID_CELLS = 6;
export const MAX_STRIP_CELLS = 3;

/**
 * Adaptive grid: 2-up for two tiles, 2x2 for three or four (a third tile spans its row),
 * then 2x3 in portrait or 3x2 in landscape.
 */
export function computeGridFrames(count: number, landscape: boolean): readonly StageFrame[] {
  if (count <= 0) return [];
  const columns = count === 1 ? 1 : count === 2 ? (landscape ? 2 : 1) : count <= 4 || !landscape ? 2 : 3;
  const rows = Math.ceil(count / columns);
  return Array.from({ length: count }, (_, index) => {
    const row = Math.floor(index / columns);
    const inRow = row === rows - 1 ? count - row * columns : columns;
    const width = 100 / inRow;
    return frame((index - row * columns) * width, (row * 100) / rows, width, 100 / rows);
  });
}

/** Shared screen as the hero, with participants in a strip below (portrait) or beside it. */
export function computeScreenShareFrames(
  stripCount: number,
  landscape: boolean,
): { readonly hero: StageFrame; readonly strip: readonly StageFrame[] } {
  if (stripCount <= 0) return { hero: frame(0, 0, 100, 100), strip: [] };
  const heroShare = landscape ? 74 : 72;
  const cell = 100 / stripCount;
  return {
    hero: landscape ? frame(0, 0, heroShare, 100) : frame(0, 0, 100, heroShare),
    strip: Array.from({ length: stripCount }, (_, index) =>
      landscape
        ? frame(heroShare, index * cell, 100 - heroShare, cell)
        : frame(index * cell, heroShare, cell, 100 - heroShare),
    ),
  };
}

/**
 * Resolves `'auto'` into the concrete stage view: Speaker/Focus for 1:1 calls or active screen
 * shares, and Gallery grid for 3+ participant calls.
 */
export function resolveEffectiveLayoutMode(
  mode: MobileStageLayoutMode,
  remoteCount: number,
  hasScreenShare = false,
): 'gallery' | 'speaker' {
  if (mode === 'gallery') return 'gallery';
  if (mode === 'speaker') return 'speaker';
  if (hasScreenShare || remoteCount <= 1) return 'speaker';
  return 'gallery';
}

/**
 * Picks the hero participant for Speaker/Focus mode:
 * 1. Explicitly pinned participant (including self) when still present.
 * 2. Active remote speaker when speaking.
 * 3. First remote participant, else local participant.
 */
export function pickSpeakerHero<T extends { readonly peerId: string }>(
  remotePeers: readonly T[],
  localPeer: T | null,
  pinnedPeerId: string | null,
  activeSpeakerPeerId: string | null,
): T | null {
  const all = localPeer ? [...remotePeers, localPeer] : remotePeers;
  if (pinnedPeerId) {
    const pinned = all.find((peer) => peer.peerId === pinnedPeerId);
    if (pinned) return pinned;
  }
  if (activeSpeakerPeerId) {
    const speaker = remotePeers.find((peer) => peer.peerId === activeSpeakerPeerId);
    if (speaker) return speaker;
  }
  return remotePeers[0] ?? localPeer ?? null;
}

/**
 * Computes percentage-based horizontal frames for a floating participant strip in portrait
 * Speaker/Focus mode, centered with a light outer margin.
 */
export function computePortraitStripFrames(
  count: number,
): readonly { readonly start: `${number}%`; readonly width: `${number}%` }[] {
  if (count <= 0) return [];
  const margin = 3;
  const usable = 100 - margin * 2;
  const cellWidth = usable / count;
  return Array.from({ length: count }, (_, index) => ({
    start: pct(margin + index * cellWidth),
    width: pct(cellWidth),
  }));
}

/**
 * Picks which participants get a tile when there are more than `capacity`. Join order is kept,
 * and the active speaker takes the last cell if they would otherwise be hidden.
 */
export function pickVisiblePeers<T extends { readonly peerId: string }>(
  peers: readonly T[],
  capacity: number,
  activeSpeakerPeerId: string | null,
): { readonly visible: readonly T[]; readonly hidden: readonly T[] } {
  if (peers.length <= capacity) return { visible: peers, hidden: [] };
  const visible = peers.slice(0, capacity);
  const speaker = peers.find((peer) => peer.peerId === activeSpeakerPeerId);
  if (speaker && capacity > 0 && !visible.includes(speaker)) {
    visible[capacity - 1] = speaker;
  }
  return { visible, hidden: peers.filter((peer) => !visible.includes(peer)) };
}
