import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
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
import {
  MeetingInternalContext,
  useConsumerScore,
  type PluginErrorFallback,
} from '@scriptechn/meet-react-core';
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
  computePortraitStripFrames,
  computeScreenShareFrames,
  pickSpeakerHero,
  pickVisiblePeers,
  resolveEffectiveLayoutMode,
  type MobileStageLayoutMode,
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
  /** Stage presentation mode: `'auto'` (default), `'gallery'`, or `'speaker'`. */
  readonly layoutMode?: MobileStageLayoutMode;
  /** Currently pinned participant id (focuses them in Speaker mode). */
  readonly pinnedPeerId?: string | null;
  /** Called when the user pins or unpins a participant tile. */
  readonly onTogglePinPeer?: (peerId: string) => void;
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

interface StripSlot {
  readonly index: number;
  readonly start: `${number}%`;
  readonly width: `${number}%`;
}

type Placement =
  | { readonly kind: 'full' }
  | { readonly kind: 'self-view' }
  | { readonly kind: 'cell'; readonly frame: StageFrame }
  | { readonly kind: 'strip'; readonly slot: StripSlot };

const FULL: Placement = { kind: 'full' };
const SELF_VIEW: Placement = { kind: 'self-view' };
const HIDDEN_DIMS = { width: 0, height: 0, visible: false } as const;
const STRIP_PORTRAIT_HEIGHT = 112;
const STRIP_LANDSCAPE_WIDTH = 116;
const STRIP_LANDSCAPE_HEIGHT = 84;
const STRIP_LANDSCAPE_GAP = 8;

const VARIANTS: Readonly<Record<Placement['kind'], MobileVideoTileVariant>> = {
  full: 'immersive',
  'self-view': 'floating',
  cell: 'grid',
  strip: 'grid',
};

/** Subscribes to one consumer's score, so a quality change re-renders that tile and no other. */
function ScoredVideoTile(props: MobileVideoTileProps): ReactNode {
  const networkScore = useConsumerScore(props.consumerId ?? undefined);
  return <MobileVideoTile {...props} networkScore={networkScore} />;
}

/**
 * Isolated leaf that tells `MeetClient` which remote peer currently owns focus so mediasoup
 * boosts their downlink video priority without subscribing `MeetingStage` to meeting context.
 */
function PreferredVideoPeerReporter({ peerId }: { readonly peerId: string | null }): ReactNode {
  const internal = useContext(MeetingInternalContext);
  const client = internal?.client ?? null;
  const lastSentRef = useRef<string | null>(null);

  useEffect(() => {
    if (!client) return;
    if (lastSentRef.current === peerId) return;
    lastSentRef.current = peerId;
    void client.setPreferredVideoPeer(peerId).catch(() => undefined);
  }, [client, peerId]);

  useEffect(
    () => () => {
      if (client && lastSentRef.current !== null) {
        lastSentRef.current = null;
        void client.setPreferredVideoPeer(null).catch(() => undefined);
      }
    },
    [client],
  );

  return null;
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
  layoutMode = 'auto',
  pinnedPeerId = null,
  onTogglePinPeer,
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

  useEffect(() => {
    if (layoutMode === 'gallery') setSwapped(false);
  }, [layoutMode]);

  const handleLayout = useCallback((event: RNLayoutEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setLandscape(width > height);
  }, []);

  const pinHandlerRef = useRef(onTogglePinPeer);
  pinHandlerRef.current = onTogglePinPeer;
  const pinnedPeerIdRef = useRef(pinnedPeerId);
  pinnedPeerIdRef.current = pinnedPeerId;
  const myIdRef = useRef(me?.peerId ?? null);
  myIdRef.current = me?.peerId ?? null;

  const tilePinHandlers = useRef(new Map<string, () => void>());
  const getTilePinHandler = useCallback((peerId: string): (() => void) => {
    let fn = tilePinHandlers.current.get(peerId);
    if (!fn) {
      fn = () => pinHandlerRef.current?.(peerId);
      tilePinHandlers.current.set(peerId, fn);
    }
    return fn;
  }, []);

  const toggleSwap = useCallback(() => {
    const currentPin = pinnedPeerIdRef.current;
    if (currentPin) {
      const wasSelfPrimary = currentPin === myIdRef.current;
      pinHandlerRef.current?.(currentPin);
      setSwapped(!wasSelfPrimary);
      return;
    }
    setSwapped((value) => !value);
  }, []);

  const sharer = useMemo(
    () => remoteParticipants.find((peer) => remoteStreamsByPeer[peer.peerId]?.screen) ?? null,
    [remoteParticipants, remoteStreamsByPeer],
  );
  const screen = sharer ? remoteStreamsByPeer[sharer.peerId]?.screen : undefined;

  const layout = useMemo(() => {
    const placements = new Map<string, Placement>();
    const myId = me?.peerId;
    const remoteCount = remoteParticipants.length;
    const effectiveMode = resolveEffectiveLayoutMode(layoutMode, remoteCount, Boolean(screen));
    const pinnedRemote =
      pinnedPeerId && remoteParticipants.some((peer) => peer.peerId === pinnedPeerId)
        ? pinnedPeerId
        : null;
    const activeRemoteSpeaker =
      activeSpeakerPeerId &&
      remoteParticipants.some((peer) => peer.peerId === activeSpeakerPeerId)
        ? activeSpeakerPeerId
        : null;

    if (screen && effectiveMode !== 'gallery') {
      const tiles = me ? [me, ...remoteParticipants] : remoteParticipants;
      const overflows = tiles.length > MAX_STRIP_CELLS;
      const picked = pickVisiblePeers(
        tiles,
        overflows ? MAX_STRIP_CELLS - 1 : MAX_STRIP_CELLS,
        pinnedPeerId ?? activeSpeakerPeerId,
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
        stripMoreSlot: null as StripSlot | null,
        immersive: false,
        hasStrip: false,
        focusedPeerId: sharer?.peerId ?? pinnedRemote ?? activeRemoteSpeaker,
      };
    }

    if (remoteCount === 0) {
      if (myId) placements.set(myId, FULL);
      return {
        placements,
        hidden: [] as readonly ParticipantSnapshot[],
        hero: null,
        moreFrame: null,
        stripMoreSlot: null as StripSlot | null,
        immersive: true,
        hasStrip: false,
        focusedPeerId: null as string | null,
      };
    }

    if (effectiveMode === 'speaker') {
      if (remoteCount === 1) {
        const remote = remoteParticipants[0]!;
        const selfIsPrimary =
          pinnedPeerId === myId
            ? true
            : pinnedPeerId === remote.peerId
              ? false
              : swapped;
        placements.set(remote.peerId, selfIsPrimary && myId ? SELF_VIEW : FULL);
        if (myId) placements.set(myId, selfIsPrimary ? FULL : SELF_VIEW);
        return {
          placements,
          hidden: [] as readonly ParticipantSnapshot[],
          hero: null,
          moreFrame: null,
          stripMoreSlot: null as StripSlot | null,
          immersive: true,
          hasStrip: false,
          focusedPeerId: selfIsPrimary ? null : remote.peerId,
        };
      }

      const heroPeer = pickSpeakerHero(
        remoteParticipants,
        me,
        pinnedPeerId,
        activeSpeakerPeerId,
      );
      if (heroPeer) placements.set(heroPeer.peerId, FULL);
      const focusedPeerId =
        heroPeer && heroPeer.peerId !== myId ? heroPeer.peerId : activeRemoteSpeaker;
      const others = [
        ...(me && me.peerId !== heroPeer?.peerId ? [me] : []),
        ...remoteParticipants.filter((peer) => peer.peerId !== heroPeer?.peerId),
      ];
      if (others.length === 1) {
        placements.set(others[0]!.peerId, SELF_VIEW);
        return {
          placements,
          hidden: [] as readonly ParticipantSnapshot[],
          hero: null,
          moreFrame: null,
          stripMoreSlot: null as StripSlot | null,
          immersive: true,
          hasStrip: false,
          focusedPeerId,
        };
      }

      const overflows = others.length > MAX_STRIP_CELLS;
      const picked = pickVisiblePeers(
        others,
        overflows ? MAX_STRIP_CELLS - 1 : MAX_STRIP_CELLS,
        activeSpeakerPeerId,
      );
      const stripCount = picked.visible.length + (overflows ? 1 : 0);
      const stripFrames = computePortraitStripFrames(stripCount);
      picked.visible.forEach((peer, index) => {
        const slotFrame = stripFrames[index]!;
        placements.set(peer.peerId, {
          kind: 'strip',
          slot: { index, start: slotFrame.start, width: slotFrame.width },
        });
      });
      const lastSlotFrame = overflows ? stripFrames[stripCount - 1]! : null;
      const stripMoreSlot: StripSlot | null = lastSlotFrame
        ? { index: stripCount - 1, start: lastSlotFrame.start, width: lastSlotFrame.width }
        : null;
      return {
        placements,
        hidden: picked.hidden,
        hero: null,
        moreFrame: null,
        stripMoreSlot,
        immersive: true,
        hasStrip: stripCount > 0,
        focusedPeerId,
      };
    }

    // Gallery mode: explicit 'gallery' puts everyone (even 1:1!) in equal grid frames;
    // 'auto' with 3 people keeps self floating and switches to all-in-grid at 4+.
    const selfInGrid = layoutMode === 'gallery' || remoteCount > 2;
    const overflows = remoteCount + (me && selfInGrid ? 1 : 0) > MAX_GRID_CELLS;
    // When the grid overflows, two cells are reserved: the local tile and "+N more".
    const reserved = overflows ? (me ? 2 : 1) : 0;
    const picked = pickVisiblePeers(
      remoteParticipants,
      MAX_GRID_CELLS - reserved,
      pinnedPeerId ?? activeSpeakerPeerId,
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
      stripMoreSlot: null as StripSlot | null,
      immersive: false,
      hasStrip: false,
      focusedPeerId: pinnedRemote ?? activeRemoteSpeaker,
    };
  }, [
    me,
    remoteParticipants,
    sharer,
    screen,
    layoutMode,
    pinnedPeerId,
    activeSpeakerPeerId,
    landscape,
    swapped,
  ]);

  const canSwap = layout.immersive && !layout.hasStrip && remoteParticipants.length === 1;
  const canPin = Boolean(onTogglePinPeer) && remoteParticipants.length >= 1;

  const stripSlotStyle = (slot: StripSlot) =>
    landscape
      ? {
          end: 14,
          width: STRIP_LANDSCAPE_WIDTH,
          height: STRIP_LANDSCAPE_HEIGHT,
          top: insetTop + 12 + slot.index * (STRIP_LANDSCAPE_HEIGHT + STRIP_LANDSCAPE_GAP),
        }
      : {
          bottom: insetBottom + 8,
          height: STRIP_PORTRAIT_HEIGHT,
          start: slot.start,
          width: slot.width,
        };

  const renderPeer = (peer: ParticipantSnapshot, isLocal: boolean): ReactNode => {
    const placement = layout.placements.get(peer.peerId);
    if (!placement) return null;
    const streams = isLocal ? undefined : remoteStreamsByPeer[peer.peerId];
    const consumerId = streams?.video?.consumerId ?? null;
    const floating = placement.kind === 'self-view';
    const immersive = placement.kind === 'full';
    const strip = placement.kind === 'strip';
    const isPinned = pinnedPeerId === peer.peerId;
    const displayName = isLocal ? labels.you : peer.displayName;
    const pinHandler = canPin ? getTilePinHandler(peer.peerId) : undefined;

    const tileOnPress =
      floating && canSwap
        ? toggleSwap
        : placement.kind === 'cell' || strip
          ? pinHandler
          : undefined;
    const tilePressLabel =
      floating && canSwap
        ? labels.swapViews
        : isPinned
          ? labels.unpinParticipant(displayName)
          : labels.pinParticipant(displayName);
    const heroInsetBottom =
      immersive && layout.hasStrip && !landscape
        ? insetBottom + STRIP_PORTRAIT_HEIGHT + 12
        : immersive
          ? insetBottom
          : 0;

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
          strip && [styles.stripCell, stripSlotStyle(placement.slot)],
        ]}
      >
        <ScoredVideoTile
          peer={peer}
          videoTrack={isLocal ? localTrack : (streams?.video?.track ?? null)}
          videoStream={isLocal ? localStream : (streams?.video?.stream ?? null)}
          consumerId={consumerId}
          isLocal={isLocal}
          isActiveSpeaker={activeSpeakerPeerId === peer.peerId && peer.away !== true}
          away={!isLocal && peer.away === true}
          paused={Boolean(streams?.video && (streams.video.paused || streams.video.producerPaused))}
          isAudioMuted={
            isLocal
              ? micMuted
              : !streams?.audio || streams.audio.producerPaused || streams.audio.paused
          }
          isPinned={isPinned}
          variant={VARIANTS[placement.kind]}
          zOrder={floating || strip ? 1 : 0}
          insetTop={immersive ? insetTop : 0}
          insetBottom={heroInsetBottom}
          onPress={tileOnPress}
          pressLabel={tilePressLabel}
          onTogglePin={!floating && !strip ? pinHandler : undefined}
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
      <PreferredVideoPeerReporter peerId={layout.focusedPeerId} />

      {sharer && screen && layout.hero && (
        <View key={`screen:${sharer.peerId}`} style={[styles.cell, layout.hero]}>
          <ScoredVideoTile
            peer={sharer}
            videoTrack={screen.track}
            videoStream={screen.stream}
            consumerId={screen.consumerId}
            isScreenShare
            away={sharer.away === true}
            paused={screen.paused || screen.producerPaused}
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

      {layout.stripMoreSlot && (
        <View style={[styles.stripCell, stripSlotStyle(layout.stripMoreSlot)]}>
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

const useStyles = createThemedStyles(({ colors, radii, typography, shadows }) => ({
  cell: { position: 'absolute', padding: 4 },
  full: { ...FILL },
  selfView: { position: 'absolute', end: 14, width: 104, height: 148, zIndex: 10 },
  stripCell: { ...shadows.floating, position: 'absolute', padding: 4, zIndex: 10 },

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
  waitingTitle: { ...typography.headline, color: colors.mediaText, textAlign: 'center' },
  waitingText: { ...typography.footnote, color: colors.mediaText, textAlign: 'center' },
}));
