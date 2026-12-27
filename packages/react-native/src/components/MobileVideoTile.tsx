import {
  memo,
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import type { MediaStreamLike, MediaTrackLike } from '@scriptechn/meet-client-core';
import type { ParticipantSnapshot } from '@scriptechn/meet-protocol';
import {
  PluginSlot,
  useViewportLayer,
  type PluginErrorFallback,
} from '@scriptechn/meet-react-core';
import {
  Pressable,
  Text,
  View,
  loadOptionalModule,
  type RNLayoutEvent,
  type RNStyle,
} from '../rn-primitives.js';
import { MeetIcon } from '../icons.js';
import { createThemedStyles, useMobileMeetTheme } from '../theme.js';
import { Avatar, FILL } from '../ui.js';
import { MobileVoiceBars } from './MobileVoiceBars.js';

/**
 * Prop contract for `@scriptechn/react-native-nitro-webrtc-view`'s `<RTCVideoView />`.
 */
export interface NitroRTCVideoViewProps {
  readonly trackId: string;
  readonly mirror?: boolean;
  readonly objectFit?: 'cover' | 'contain';
  readonly zOrder?: number;
  readonly style?: RNStyle;
  readonly testID?: string;
}

export interface MobileVideoRenderParams {
  readonly track: MediaTrackLike | null;
  readonly stream: MediaStreamLike | null;
  readonly trackId: string | null;
  readonly mirror: boolean;
  readonly objectFit: 'cover' | 'contain';
  readonly isLocal: boolean;
  readonly isScreenShare: boolean;
  /** Stacking hint for native surfaces: `1` for a floating self-view, otherwise `0`. */
  readonly zOrder?: number;
}

/**
 * - `grid`: rounded tile in a multi-party layout.
 * - `immersive`: edge-to-edge tile with no corner radius and an active-speaker highlight.
 * - `floating`: small self-view card with a hairline border and shadow.
 */
export type MobileVideoTileVariant = 'grid' | 'immersive' | 'floating';

export interface MobileTileSlotExtra {
  readonly peer: ParticipantSnapshot;
  readonly consumerId: string | null;
  readonly isLocal: boolean;
  readonly isScreenShare: boolean;
  readonly isActiveSpeaker: boolean;
  readonly isAudioMuted: boolean;
  readonly isPinned?: boolean;
  readonly networkScore?: number;
  /** Lets slot plugins render a compact form inside the small floating self-view. */
  readonly variant?: MobileVideoTileVariant;
}

export type TileSignalQualityLevel = 'good' | 'fair' | 'poor' | 'unknown';

/**
 * Maps a mediasoup consumer score (0..10) to a concise signal quality bucket.
 */
export function computeNetworkQualityLevel(score: number | undefined): TileSignalQualityLevel {
  if (score === undefined || Number.isNaN(score)) {
    return 'unknown';
  }
  if (score >= 7) return 'good';
  if (score >= 4) return 'fair';
  return 'poor';
}

export interface MobileVideoTileProps {
  readonly peer: ParticipantSnapshot;
  readonly videoTrack?: MediaTrackLike | null;
  readonly videoStream?: MediaStreamLike | null;
  /** Remote video consumer ID (passed to `useViewportLayer` for automatic simulcast layer selection). */
  readonly consumerId?: string | null;
  readonly isLocal?: boolean;
  readonly isScreenShare?: boolean;
  readonly isActiveSpeaker?: boolean;
  readonly isAudioMuted?: boolean;
  readonly isPinned?: boolean;
  /** Incoming video is paused, for example by Data Saver: shows who it is instead of a still picture. */
  readonly paused?: boolean;
  /** This person's connection dropped and may come back: says so instead of a still picture. */
  readonly away?: boolean;
  /** Blurs the picture. Meant for a small self-view, such as in the waiting room. */
  readonly blurred?: boolean;
  /** Mediasoup consumer score (0-10) for signal quality indicator. */
  readonly networkScore?: number;
  readonly mirror?: boolean;
  readonly objectFit?: 'cover' | 'contain';
  /** Native video surface stacking order override (defaults to `1` for floating, `0` otherwise). */
  readonly zOrder?: number;
  /** Whether the tile is currently visible on screen (default: true). */
  readonly visible?: boolean;
  /**
   * Custom video surface renderer (e.g. fallback `react-native-webrtc`'s
   * `<RTCView streamURL={stream.toURL()} />`). Overrides default Nitro `<RTCVideoView />`.
   */
  readonly renderVideo?: (params: MobileVideoRenderParams) => ReactNode;
  /** Optional explicit `<RTCVideoView />` component (defaults to `@scriptechn/react-native-nitro-webrtc-view`). */
  readonly videoViewComponent?: ComponentType<NitroRTCVideoViewProps>;
  /** Custom fallback rendered when a `tile.badge`, `tile.overlay`, or `tile.menu` plugin throws. */
  readonly slotErrorFallback?: PluginErrorFallback;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  readonly style?: RNStyle;
  readonly variant?: MobileVideoTileVariant;
  /** Space kept clear at the top and bottom of an `immersive` tile for overlaid controls. */
  readonly insetTop?: number;
  readonly insetBottom?: number;
  readonly onPress?: () => void;
  /** Accessible name for the tile's press action (defaults to the participant's name). */
  readonly pressLabel?: string;
  /** When supplied, shows a pin / unpin badge in the tile chrome. */
  readonly onTogglePin?: () => void;
  readonly testID?: string;
}

let cachedNitroVideoView: ComponentType<NitroRTCVideoViewProps> | null | undefined;

function resolveNitroVideoView(
  override?: ComponentType<NitroRTCVideoViewProps>,
): ComponentType<NitroRTCVideoViewProps> | null {
  if (override) {
    return override;
  }
  if (cachedNitroVideoView !== undefined) {
    return cachedNitroVideoView;
  }
  const mod = loadOptionalModule<{
    RTCVideoView?: ComponentType<NitroRTCVideoViewProps>;
    default?: ComponentType<NitroRTCVideoViewProps>;
  }>('@scriptechn/react-native-nitro-webrtc-view');
  cachedNitroVideoView = mod?.RTCVideoView ?? mod?.default ?? null;
  return cachedNitroVideoView;
}

/** How much smaller a blurred picture is drawn before it is enlarged. */
const BLUR_SCALE = 14;

const QUALITY_DOTS: Readonly<Record<TileSignalQualityLevel, number>> = {
  good: 3,
  fair: 2,
  poor: 1,
  unknown: 0,
};

/** Three dots, filled by signal level. Colour reinforces the count but never replaces it. */
function NetworkQualityDots({
  level,
  testID,
}: {
  readonly level: TileSignalQualityLevel;
  readonly testID: string;
}): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const { colors } = tokens;
  const filled = {
    good: colors.mediaSignalGood,
    fair: colors.mediaSignalFair,
    poor: colors.mediaSignalPoor,
    unknown: colors.mediaSignalEmpty,
  }[level];
  return (
    <View
      style={styles.quality}
      testID={testID}
      accessible
      accessibilityLabel={labels.networkQuality(level)}
    >
      {[0, 1, 2].map((dot) => (
        <View
          key={dot}
          style={[
            styles.qualityDot,
            dot < QUALITY_DOTS[level] && { backgroundColor: filled },
          ]}
        />
      ))}
    </View>
  );
}

interface TileDims {
  readonly width: number;
  readonly height: number;
  readonly visible: boolean;
}

/**
 * Reports tile size to the simulcast layer selector. `useViewportLayer` reads the meeting
 * context, so it lives in this leaf: otherwise opening a panel would re-render every video
 * surface and defeat `React.memo` on the tile.
 */
export function TileViewportReporter({
  consumerId,
  dims,
}: {
  readonly consumerId: string | null;
  readonly dims: TileDims | null;
}): ReactNode {
  useViewportLayer(consumerId, dims);
  return null;
}

/** Isolates `<RTCVideoView />` so chrome updates (speaking ring, pin, score) never re-render it. */
const MemoNitroVideoSurface = memo(function MemoNitroVideoSurface({
  Component,
  trackId,
  mirror,
  objectFit,
  zOrder,
  peerId,
}: {
  readonly Component: ComponentType<NitroRTCVideoViewProps>;
  readonly trackId: string;
  readonly mirror: boolean;
  readonly objectFit: 'cover' | 'contain';
  readonly zOrder: number;
  readonly peerId: string;
}): ReactNode {
  return (
    <Component
      trackId={trackId}
      mirror={mirror}
      objectFit={objectFit}
      zOrder={zOrder}
      style={FILL}
      testID={`nitro-video-${peerId}`}
    />
  );
});

function MobileVideoTileInner({
  peer,
  videoTrack = null,
  videoStream = null,
  consumerId = null,
  isLocal = false,
  isScreenShare = false,
  isActiveSpeaker = false,
  isAudioMuted = false,
  isPinned = false,
  paused = false,
  away = false,
  blurred = false,
  networkScore,
  mirror,
  objectFit,
  zOrder: zOrderProp,
  visible = true,
  renderVideo,
  videoViewComponent,
  slotErrorFallback,
  onPluginError,
  style,
  variant = 'grid',
  insetTop = 0,
  insetBottom = 0,
  onPress,
  pressLabel,
  onTogglePin,
  testID,
}: MobileVideoTileProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const [layout, setLayout] = useState<{ width: number; height: number } | null>(null);

  const handleLayout = useCallback((event: RNLayoutEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setLayout((prev) => {
      if (prev && prev.width === nextWidth && prev.height === nextHeight) {
        return prev;
      }
      return { width: nextWidth, height: nextHeight };
    });
  }, []);

  const viewportDims = useMemo(
    () => (layout ? { width: layout.width, height: layout.height, visible } : null),
    [layout, visible],
  );

  const floating = variant === 'floating';
  const effectiveMirror = mirror ?? Boolean(isLocal && !isScreenShare);
  const effectiveObjectFit = objectFit ?? (isScreenShare ? 'contain' : 'cover');
  const zOrder = zOrderProp ?? (floating ? 1 : 0);
  const activeTrack = videoTrack ?? videoStream?.getVideoTracks()[0] ?? null;
  const hasLiveVideo =
    Boolean(activeTrack && activeTrack.readyState !== 'ended') && !paused && !away;
  const qualityLevel = away ? 'unknown' : computeNetworkQualityLevel(networkScore);

  const slotExtra = useMemo<MobileTileSlotExtra>(
    () => ({
      peer,
      consumerId,
      isLocal,
      isScreenShare,
      isActiveSpeaker,
      isAudioMuted,
      isPinned,
      networkScore,
      variant,
    }),
    [
      peer,
      consumerId,
      isLocal,
      isScreenShare,
      isActiveSpeaker,
      isAudioMuted,
      isPinned,
      networkScore,
      variant,
    ],
  );

  const NitroVideoView = resolveNitroVideoView(videoViewComponent);
  const slateStatus = away ? labels.participantAway : paused ? labels.videoPaused : null;

  let videoSurface: ReactNode;
  if (hasLiveVideo && renderVideo) {
    videoSurface = renderVideo({
      track: activeTrack,
      stream: videoStream,
      trackId: activeTrack?.id ?? null,
      mirror: effectiveMirror,
      objectFit: effectiveObjectFit,
      isLocal,
      isScreenShare,
      zOrder,
    });
  } else if (hasLiveVideo && activeTrack && NitroVideoView) {
    videoSurface = (
      <MemoNitroVideoSurface
        Component={NitroVideoView}
        trackId={activeTrack.id}
        mirror={effectiveMirror}
        objectFit={effectiveObjectFit}
        zOrder={zOrder}
        peerId={peer.peerId}
      />
    );
  } else if (hasLiveVideo && activeTrack) {
    videoSurface = (
      <View style={styles.slate} testID={`video-track-placeholder-${activeTrack.id}`}>
        <Text style={styles.slateText}>
          {isScreenShare ? labels.screenShare : peer.displayName}
        </Text>
      </View>
    );
  } else {
    // Scale the avatar with the tile so it suits both a phone-sized stage and a thumbnail.
    const shortSide = layout ? Math.min(layout.width, layout.height) : floating ? 104 : 180;
    const avatarSize = Math.round(Math.min(112, Math.max(40, shortSide * 0.42)));
    videoSurface = (
      <View
        style={styles.slate}
        testID={`tile-avatar-${peer.peerId}`}
        accessible
        accessibilityLiveRegion={away ? 'polite' : 'none'}
        accessibilityLabel={`${peer.displayName}, ${slateStatus ?? labels.cameraOff}`}
      >
        <Avatar name={peer.displayName} size={avatarSize} />
        {slateStatus && (
          <Text style={styles.slateStatus} numberOfLines={2}>
            {slateStatus}
          </Text>
        )}
      </View>
    );
  }
  if (blurred && hasLiveVideo) {
    // Drawn tiny and enlarged, which every phone does alike. Nothing until the size is known, so
    // the sharp picture never shows.
    videoSurface = layout ? (
      <View
        style={{
          position: 'absolute',
          width: layout.width / BLUR_SCALE,
          height: layout.height / BLUR_SCALE,
          start: (layout.width - layout.width / BLUR_SCALE) / 2,
          top: (layout.height - layout.height / BLUR_SCALE) / 2,
          transform: [{ scale: BLUR_SCALE }],
        }}
      >
        {videoSurface}
      </View>
    ) : null;
  }

  const edge = variant === 'immersive' ? 16 : floating ? 6 : 10;
  const displayName = isLocal ? labels.you : peer.displayName;
  const showPinButton = Boolean(onTogglePin && !isScreenShare && !floating);

  return (
    <View
      onLayout={handleLayout}
      testID={testID ?? `mobile-video-tile-${peer.peerId}`}
      style={[
        styles.tile,
        variant === 'immersive' && styles.tileImmersive,
        floating && styles.tileFloating,
        style,
      ]}
    >
      <TileViewportReporter consumerId={isLocal ? null : consumerId} dims={viewportDims} />

      {/* Clips the video to the corner radius without clipping the tile's own shadow. */}
      <View
        style={[
          styles.surface,
          variant === 'immersive' && styles.surfaceImmersive,
          floating && styles.surfaceFloating,
        ]}
      >
        {videoSurface}
      </View>

      {/* Sits under the plugin slots so their own controls stay tappable. */}
      {onPress && (
        <Pressable
          onPress={onPress}
          style={FILL}
          accessibilityRole="button"
          accessibilityLabel={pressLabel ?? peer.displayName}
          testID={`tile-press-${peer.peerId}`}
        />
      )}

      {variant !== 'immersive' ? (
        <View
          pointerEvents="none"
          testID={isActiveSpeaker ? `tile-speaking-${peer.peerId}` : undefined}
          style={[
            styles.ring,
            floating && styles.ringFloating,
            isActiveSpeaker && styles.ringSpeaking,
          ]}
        />
      ) : (
        isActiveSpeaker && (
          <View
            pointerEvents="none"
            testID={`tile-speaking-${peer.peerId}`}
            style={styles.ringImmersiveSpeaking}
          />
        )
      )}

      <View
        style={[styles.topRow, { top: edge + insetTop, start: edge, end: edge }]}
        pointerEvents="box-none"
      >
        <View
          style={styles.badges}
          pointerEvents="box-none"
          testID={`tile-badge-slot-${peer.peerId}`}
        >
          <PluginSlot<MobileTileSlotExtra>
            slotId="tile.badge"
            extra={slotExtra}
            fallback={slotErrorFallback}
            onError={onPluginError}
          />
        </View>
        <View
          style={styles.menu}
          pointerEvents="box-none"
          testID={`tile-menu-slot-${peer.peerId}`}
        >
          {showPinButton && (
            <Pressable
              onPress={onTogglePin}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={
                isPinned
                  ? labels.unpinParticipant(displayName)
                  : labels.pinParticipant(displayName)
              }
              accessibilityState={{ selected: isPinned }}
              testID={`tile-pin-${peer.peerId}`}
              style={({ pressed }) => [
                styles.pinBadge,
                isPinned && styles.pinBadgeActive,
                pressed && styles.pinBadgePressed,
              ]}
            >
              <MeetIcon
                name="pin"
                size={12}
                color={isPinned ? tokens.colors.onAccent : tokens.colors.mediaText}
              />
              {isPinned && <Text style={styles.pinBadgeText}>{labels.pinned}</Text>}
            </Pressable>
          )}
          <PluginSlot<MobileTileSlotExtra>
            slotId="tile.menu"
            extra={slotExtra}
            fallback={slotErrorFallback}
            onError={onPluginError}
          />
        </View>
      </View>

      <View
        style={[styles.overlay, { top: 36 + insetTop, bottom: 36 + insetBottom }]}
        pointerEvents="box-none"
        testID={`tile-overlay-slot-${peer.peerId}`}
      >
        <PluginSlot<MobileTileSlotExtra>
          slotId="tile.overlay"
          extra={slotExtra}
          fallback={slotErrorFallback}
          onError={onPluginError}
        />
      </View>

      <View
        style={[styles.bottomRow, { bottom: edge + insetBottom, start: edge, end: edge }]}
        pointerEvents="none"
      >
        {floating ? (
          away ? null : isAudioMuted ? (
            <View
              style={styles.mutedDisc}
              testID={`tile-muted-${peer.peerId}`}
              accessibilityLabel={labels.muted}
            >
              <MeetIcon name="mic-off" size={13} color={tokens.colors.mediaText} />
            </View>
          ) : (
            !isScreenShare && (
              <View style={styles.floatingVoicePill}>
                <MobileVoiceBars peerId={peer.peerId} muted={false} tone="media" size={12} />
              </View>
            )
          )
        ) : (
          <View
            style={[styles.namePill, isActiveSpeaker && styles.namePillSpeaking]}
            testID={`tile-name-pill-${peer.peerId}`}
          >
            {isAudioMuted && !away && (
              <View testID={`tile-muted-${peer.peerId}`} accessibilityLabel={labels.muted}>
                <MeetIcon name="mic-off" size={13} color={tokens.colors.mediaText} />
              </View>
            )}
            <Text style={styles.nameText} numberOfLines={1}>
              {displayName}
              {isScreenShare ? ` · ${labels.screenShareSuffix}` : ''}
            </Text>
            {!isScreenShare && !away && (
              <MobileVoiceBars peerId={peer.peerId} muted={isAudioMuted} tone="media" size={13} />
            )}
            {qualityLevel !== 'unknown' && (
              <NetworkQualityDots
                level={qualityLevel}
                testID={`tile-network-quality-${peer.peerId}`}
              />
            )}
          </View>
        )}
      </View>
    </View>
  );
}

/**
 * Mobile video tile powered by `@scriptechn/react-native-nitro-webrtc-view`'s
 * `<RTCVideoView trackId={...} mirror={...} objectFit={...} />` (or a custom
 * `renderVideo` escape hatch for `react-native-webrtc`).
 *
 * - Measures itself via `onLayout` and drives `useViewportLayer`, so mediasoup sends the
 *   smallest simulcast layer that fills the tile.
 * - Renders `tile.badge`, `tile.overlay` and `tile.menu` slots inside `PluginErrorBoundary`.
 * - Wrapped in `React.memo` and does not subscribe to meeting state, so chat, upload and
 *   recording updates never re-render the video surface. Keep `renderVideo`,
 *   `slotErrorFallback`, `onPress` and `style` referentially stable to benefit.
 */
export const MobileVideoTile = memo(MobileVideoTileInner);
MobileVideoTile.displayName = 'MobileVideoTile';

const useStyles = createThemedStyles(({ colors, radii, typography, shadows }) => ({
  tile: {
    position: 'relative',
    flex: 1,
    borderRadius: radii.tile,
    backgroundColor: colors.stage,
  },
  tileImmersive: { borderRadius: 0 },
  tileFloating: { ...shadows.floating, borderRadius: radii.selfView },
  surface: { ...FILL, borderRadius: radii.tile, overflow: 'hidden', backgroundColor: colors.stage },
  surfaceImmersive: { borderRadius: 0 },
  surfaceFloating: { borderRadius: radii.selfView },

  ring: { ...FILL, borderRadius: radii.tile, borderWidth: 1, borderColor: colors.hairline },
  ringFloating: { borderRadius: radii.selfView, borderColor: colors.mediaHairline },
  ringSpeaking: { borderWidth: 3, borderColor: colors.activeSpeaker },
  ringImmersiveSpeaking: { ...FILL, borderRadius: 0, borderWidth: 3, borderColor: colors.activeSpeaker },

  slate: {
    ...FILL,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.stage,
  },
  slateStatus: {
    ...typography.caption,
    color: colors.text,
    textAlign: 'center',
    marginTop: 8,
    paddingHorizontal: 6,
  },
  slateText: { ...typography.label, color: colors.text },

  topRow: {
    position: 'absolute',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 8,
  },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, flexShrink: 1 },
  menu: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pinBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minWidth: 28,
    height: 28,
    paddingHorizontal: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.mediaGlass,
  },
  pinBadgeActive: {
    backgroundColor: colors.accentStrong,
  },
  pinBadgePressed: { opacity: 0.78 },
  pinBadgeText: {
    ...typography.caption,
    fontSize: 11,
    fontWeight: '600',
    color: colors.onAccent,
  },
  overlay: {
    position: 'absolute',
    start: 8,
    end: 8,
    justifyContent: 'center',
    alignItems: 'center',
  },
  bottomRow: { position: 'absolute', flexDirection: 'row' },

  namePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    maxWidth: '100%',
    minHeight: 28,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.pill,
    borderWidth: 1.5,
    borderColor: 'transparent',
    backgroundColor: colors.mediaGlass,
  },
  namePillSpeaking: {
    borderColor: colors.activeSpeaker,
  },
  nameText: { ...typography.caption, fontWeight: '600', color: colors.mediaText, flexShrink: 1 },
  mutedDisc: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.mediaGlass,
  },
  floatingVoicePill: {
    height: 22,
    paddingHorizontal: 7,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.mediaGlass,
  },

  quality: { flexDirection: 'row', alignItems: 'center', gap: 2.5, marginStart: 2 },
  qualityDot: {
    width: 4.5,
    height: 4.5,
    borderRadius: 2.25,
    backgroundColor: colors.mediaSignalEmpty,
  },
}));
