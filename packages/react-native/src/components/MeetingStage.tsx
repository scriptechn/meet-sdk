import {
  memo,
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import type {
  MediaStreamLike,
  MediaTrackLike,
  PeerRemoteStreams,
} from '@scriptechn/meet-client-core';
import type { ParticipantSnapshot } from '@scriptechn/meet-protocol';
import { useConsumerScore, type PluginErrorFallback } from '@scriptechn/meet-react-core';
import { Pressable, Text, View, type RNLayoutEvent } from '../rn-primitives.js';
import { createThemedStyles, useMobileMeetLabels } from '../theme.js';
import { FILL } from '../ui.js';
import {
  MobileVideoTile,
  TileViewportReporter,
  type MobileVideoRenderParams,
  type MobileVideoTileProps,
  type MobileVideoTileVariant,
  type NitroRTCVideoViewProps,
} from './MobileVideoTile.js';
import {
  MAX_GRID_CELLS,
  MAX_STRIP_CELLS,
  computeGridFrames,
  computeScreenShareFrames,
  pickVisiblePeers,
  type StageFrame,
} from './stage-layout.js';

export interface MeetingStageProps {
  readonly me: ParticipantSnapshot | null;
  readonly remoteParticipants: readonly ParticipantSnapshot[];
  readonly remoteStreamsByPeer: Readonly<Record<string, PeerRemoteStreams>>;
  readonly activeSpeakerPeerId: string | null;
  readonly localTrack: MediaTrackLike | null;
  readonly localStream: MediaStreamLike | null;
  readonly micMuted: boolean;
  /** Shows the waiting card while nobody else is here. Off while still connecting. */
  readonly showWaiting: boolean;
  /** Height of the floating chrome that overlaps the stage. */
  readonly insetTop: number;
  readonly insetBottom: number;
  readonly onShowParticipants?: () => void;
  readonly renderVideo?: (params: MobileVideoRenderParams) => ReactNode;
  readonly videoViewComponent?: ComponentType<NitroRTCVideoViewProps>;
  readonly slotErrorFallback?: PluginErrorFallback;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
}

type Placement =
  | { readonly kind: 'full' }
  | { readonly kind: 'self-view' }
  | { readonly kind: 'cell'; readonly frame: StageFrame };

const FULL: Placement = { kind: 'full' };
const SELF_VIEW: Placement = { kind: 'self-view' };
const HIDDEN_DIMS = { width: 0, height: 0, visible: false } as const;

const VARIANTS: Readonly<Record<Placement['kind'], MobileVideoTileVariant>> = {
  full: 'immersive',
  'self-view': 'floating',
  cell: 'grid',
};

/** Subscribes to one consumer's score, so a quality change re-renders that tile and no other. */
function ScoredVideoTile(props: MobileVideoTileProps): ReactNode {
  const networkScore = useConsumerScore(props.consumerId ?? undefined);
  return <MobileVideoTile {...props} networkScore={networkScore} />;
}

/**
 * Video stage. Every tile is an absolutely positioned sibling keyed by participant, so
 * switching layouts (1:1, swap, grid, screen share) only restyles tiles and never remounts
 * a native video surface.
 *
 * - Alone: self-view fills the screen behind a waiting card.
 * - 1:1: the other person fills the screen with a floating self-view. Tap it to swap.
 * - 3 people: 2-up with a floating self-view.
 * - 4 or more: everyone shares an adaptive grid.
 */
export const MeetingStage = memo(function MeetingStage({
  me,
  remoteParticipants,
  remoteStreamsByPeer,
  activeSpeakerPeerId,
  localTrack,
  localStream,
  micMuted,
  showWaiting,
  insetTop,
  insetBottom,
  onShowParticipants,
  renderVideo,
  videoViewComponent,
  slotErrorFallback,
  onPluginError,
}: MeetingStageProps): ReactNode {
  const styles = useStyles();
  const labels = useMobileMeetLabels();
  const [landscape, setLandscape] = useState(false);
  const [swapped, setSwapped] = useState(false);

  const handleLayout = useCallback((event: RNLayoutEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setLandscape(width > height);
  }, []);
  const toggleSwap = useCallback(() => setSwapped((value) => !value), []);

  const sharer = useMemo(
    () => remoteParticipants.find((peer) => remoteStreamsByPeer[peer.peerId]?.screen) ?? null,
    [remoteParticipants, remoteStreamsByPeer],
  );
  const screen = sharer ? remoteStreamsByPeer[sharer.peerId]?.screen : undefined;

  const layout = useMemo(() => {
    const placements = new Map<string, Placement>();
    const myId = me?.peerId;
    const remoteCount = remoteParticipants.length;

    if (screen) {
      const tiles = me ? [me, ...remoteParticipants] : remoteParticipants;
      const overflows = tiles.length > MAX_STRIP_CELLS;
      const picked = pickVisiblePeers(
        tiles,
        overflows ? MAX_STRIP_CELLS - 1 : MAX_STRIP_CELLS,
        activeSpeakerPeerId,
      );
      const cellCount = picked.visible.length + (overflows ? 1 : 0);
      const frames = computeScreenShareFrames(cellCount, landscape);
      picked.visible.forEach((peer, i) =>
        placements.set(peer.peerId, { kind: 'cell', frame: frames.strip[i]! }),
      );
      return {
        placements,
        hidden: picked.hidden,
        hero: frames.hero,
        moreFrame: overflows ? frames.strip[cellCount - 1]! : null,
        immersive: false,
      };
    }

    if (remoteCount <= 1) {
      const remote = remoteParticipants[0];
      const selfIsPrimary = !remote || swapped;
      if (remote) placements.set(remote.peerId, selfIsPrimary && myId ? SELF_VIEW : FULL);
      if (myId) placements.set(myId, selfIsPrimary ? FULL : SELF_VIEW);
      return { placements, hidden: [], hero: null, moreFrame: null, immersive: true };
    }

    const selfInGrid = remoteCount > 2;
    const overflows = remoteCount + (me && selfInGrid ? 1 : 0) > MAX_GRID_CELLS;
    // When the grid overflows, two cells are reserved: the local tile and "+N more".
    const reserved = overflows ? (me ? 2 : 1) : 0;
    const picked = pickVisiblePeers(
      remoteParticipants,
      MAX_GRID_CELLS - reserved,
      activeSpeakerPeerId,
    );
    const shown = me && selfInGrid ? [...picked.visible, me] : picked.visible;
    const cellCount = shown.length + (overflows ? 1 : 0);
    const frames = computeGridFrames(cellCount, landscape);
    shown.forEach((peer, i) => placements.set(peer.peerId, { kind: 'cell', frame: frames[i]! }));
    if (myId && !selfInGrid) placements.set(myId, SELF_VIEW);
    return {
      placements,
      hidden: picked.hidden,
      hero: null,
      moreFrame: overflows ? frames[cellCount - 1]! : null,
      immersive: false,
    };
  }, [me, remoteParticipants, screen, activeSpeakerPeerId, landscape, swapped]);

  const canSwap = layout.immersive && remoteParticipants.length === 1;

  const renderPeer = (peer: ParticipantSnapshot, isLocal: boolean): ReactNode => {
    const placement = layout.placements.get(peer.peerId);
    if (!placement) return null;
    const streams = isLocal ? undefined : remoteStreamsByPeer[peer.peerId];
    const consumerId = streams?.video?.consumerId ?? null;
    const floating = placement.kind === 'self-view';
    const immersive = placement.kind === 'full';
    return (
      <View
        key={peer.peerId}
        pointerEvents="box-none"
        testID={`stage-${placement.kind}-${peer.peerId}`}
        style={[
          placement.kind === 'cell' && [styles.cell, placement.frame],
          immersive && styles.full,
          floating && styles.selfView,
          floating && { top: layout.immersive ? insetTop + 12 : 12 },
        ]}
      >
        <ScoredVideoTile
          peer={peer}
          videoTrack={isLocal ? localTrack : (streams?.video?.track ?? null)}
          videoStream={isLocal ? localStream : (streams?.video?.stream ?? null)}
          consumerId={consumerId}
          isLocal={isLocal}
          isActiveSpeaker={activeSpeakerPeerId === peer.peerId}
          isAudioMuted={
            isLocal
              ? micMuted
              : !streams?.audio || streams.audio.producerPaused || streams.audio.paused
          }
          variant={VARIANTS[placement.kind]}
          insetTop={immersive ? insetTop : 0}
          insetBottom={immersive ? insetBottom : 0}
          onPress={floating && canSwap ? toggleSwap : undefined}
          pressLabel={labels.swapViews}
          renderVideo={renderVideo}
          videoViewComponent={videoViewComponent}
          slotErrorFallback={slotErrorFallback}
          onPluginError={onPluginError}
          testID={isLocal ? 'mobile-local-pip-tile' : undefined}
        />
      </View>
    );
  };

  return (
    <View
      style={[
        FILL,
        !layout.immersive && {
          top: insetTop + 6,
          bottom: insetBottom + 6,
          start: 8,
          end: 8,
        },
      ]}
      pointerEvents="box-none"
      onLayout={handleLayout}
      testID="mobile-stage"
    >
      {sharer && screen && layout.hero && (
        <View key={`screen:${sharer.peerId}`} style={[styles.cell, layout.hero]}>
          <ScoredVideoTile
            peer={sharer}
            videoTrack={screen.track}
            videoStream={screen.stream}
            consumerId={screen.consumerId}
            isScreenShare
            renderVideo={renderVideo}
            videoViewComponent={videoViewComponent}
            slotErrorFallback={slotErrorFallback}
            onPluginError={onPluginError}
            testID={`mobile-screen-share-${sharer.peerId}`}
          />
        </View>
      )}

      {remoteParticipants.map((peer) => renderPeer(peer, false))}
      {me && renderPeer(me, true)}

      {layout.moreFrame && (
        <View style={[styles.cell, layout.moreFrame]}>
          <Pressable
            style={({ pressed }) => [styles.more, pressed && styles.morePressed]}
            onPress={onShowParticipants}
            disabled={!onShowParticipants}
            accessibilityRole="button"
            accessibilityLabel={labels.moreParticipants(layout.hidden.length)}
            testID="mobile-stage-more-participants"
          >
            <Text style={styles.moreText}>{labels.moreParticipants(layout.hidden.length)}</Text>
          </Pressable>
        </View>
      )}

      {/* Drop hidden participants to the lowest layer instead of leaving the last one running. */}
      {layout.hidden.map((peer) => {
        const consumerId = remoteStreamsByPeer[peer.peerId]?.video?.consumerId;
        return consumerId ? (
          <TileViewportReporter key={consumerId} consumerId={consumerId} dims={HIDDEN_DIMS} />
        ) : null;
      })}

      {showWaiting && remoteParticipants.length === 0 && (
        <View
          style={[styles.waiting, { top: insetTop + 16 }]}
          pointerEvents="none"
          testID="mobile-waiting-for-peers"
        >
          <Text style={styles.waitingTitle}>{labels.waitingTitle}</Text>
          <Text style={styles.waitingText}>{labels.waitingMessage}</Text>
        </View>
      )}
    </View>
  );
});

const useStyles = createThemedStyles(({ colors, radii, typography }) => ({
  cell: { position: 'absolute', padding: 4 },
  full: { ...FILL },
  selfView: { position: 'absolute', end: 14, width: 104, height: 148, zIndex: 10 },

  more: {
    flex: 1,
    borderRadius: radii.tile,
    backgroundColor: colors.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  morePressed: { backgroundColor: colors.surfacePressed },
  moreText: { ...typography.headline, color: colors.text },

  waiting: {
    position: 'absolute',
    alignSelf: 'center',
    maxWidth: 300,
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: radii.large,
    backgroundColor: colors.mediaGlass,
    alignItems: 'center',
    gap: 2,
  },
  waitingTitle: { ...typography.headline, color: colors.mediaText },
  waitingText: { ...typography.footnote, color: colors.mediaText, textAlign: 'center' },
}));
