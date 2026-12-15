import {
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
  createStyleSheet,
  loadOptionalModule,
  type RNLayoutEvent,
  type RNStyle,
} from '../rn-primitives.js';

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
}

export interface MobileTileSlotExtra {
  readonly peer: ParticipantSnapshot;
  readonly consumerId: string | null;
  readonly isLocal: boolean;
  readonly isScreenShare: boolean;
  readonly isActiveSpeaker: boolean;
  readonly isAudioMuted: boolean;
  readonly networkScore?: number;
}

export type NetworkQualityLevel = 'good' | 'fair' | 'poor' | 'unknown';

/**
 * Maps a mediasoup consumer score (0..10) to a concise signal quality bucket.
 */
export function computeNetworkQualityLevel(score: number | undefined): NetworkQualityLevel {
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
  /** Mediasoup consumer score (0-10) for signal quality indicator. */
  readonly networkScore?: number;
  readonly mirror?: boolean;
  readonly objectFit?: 'cover' | 'contain';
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
  readonly onPress?: () => void;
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

function getInitials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

function networkQualityColor(level: NetworkQualityLevel): string {
  switch (level) {
    case 'good':
      return '#22c55e';
    case 'fair':
      return '#f59e0b';
    case 'poor':
      return '#ef4444';
    case 'unknown':
      return '#94a3b8';
  }
}

function networkQualityBars(level: NetworkQualityLevel): string {
  switch (level) {
    case 'good':
      return '|||';
    case 'fair':
      return '||';
    case 'poor':
      return '|';
    case 'unknown':
      return '';
  }
}

/**
 * Mobile video tile powered by `@scriptechn/react-native-nitro-webrtc-view`'s
 * `<RTCVideoView trackId={...} mirror={...} objectFit={...} />` (or a custom
 * `renderVideo` escape hatch for `react-native-webrtc`).
 *
 * Automatically measures tile dimensions via `onLayout` and calls `useViewportLayer`
 * so mediasoup selects the bandwidth-optimal simulcast spatial layer on mobile networks.
 * Renders `tile.badge`, `tile.overlay`, and `tile.menu` plugin slots inside `PluginErrorBoundary`.
 */
export function MobileVideoTile({
  peer,
  videoTrack = null,
  videoStream = null,
  consumerId = null,
  isLocal = false,
  isScreenShare = false,
  isActiveSpeaker = false,
  isAudioMuted = false,
  networkScore,
  mirror,
  objectFit,
  visible = true,
  renderVideo,
  videoViewComponent,
  slotErrorFallback,
  onPluginError,
  style,
  onPress,
  testID,
}: MobileVideoTileProps): ReactNode {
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

  // Automatic mobile simulcast spatial layer selection (saves cellular bandwidth)
  useViewportLayer(isLocal ? null : consumerId, viewportDims);

  const effectiveMirror = mirror ?? Boolean(isLocal && !isScreenShare);
  const effectiveObjectFit = objectFit ?? (isScreenShare ? 'contain' : 'cover');
  const activeTrack = videoTrack ?? videoStream?.getVideoTracks()[0] ?? null;
  const hasLiveVideo = Boolean(activeTrack && activeTrack.readyState !== 'ended');
  const qualityLevel = computeNetworkQualityLevel(networkScore);

  const slotExtra = useMemo<MobileTileSlotExtra>(
    () => ({
      peer,
      consumerId,
      isLocal,
      isScreenShare,
      isActiveSpeaker,
      isAudioMuted,
      networkScore,
    }),
    [peer, consumerId, isLocal, isScreenShare, isActiveSpeaker, isAudioMuted, networkScore],
  );

  const NitroVideoView = resolveNitroVideoView(videoViewComponent);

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
    });
  } else if (hasLiveVideo && activeTrack && NitroVideoView) {
    videoSurface = (
      <NitroVideoView
        trackId={activeTrack.id}
        mirror={effectiveMirror}
        objectFit={effectiveObjectFit}
        style={styles.videoSurface}
        testID={`nitro-video-${peer.peerId}`}
      />
    );
  } else if (hasLiveVideo && activeTrack) {
    videoSurface = (
      <View
        style={styles.videoFallbackPlaceholder}
        testID={`video-track-placeholder-${activeTrack.id}`}
      >
        <Text style={styles.videoFallbackLabel}>
          {isScreenShare ? 'Screen Share' : peer.displayName}
        </Text>
      </View>
    );
  } else {
    videoSurface = (
      <View style={styles.avatarPlaceholder} testID={`tile-avatar-${peer.peerId}`}>
        <View style={styles.avatarCircle}>
          <Text style={styles.avatarInitials}>{getInitials(peer.displayName)}</Text>
        </View>
      </View>
    );
  }

  const content = (
    <View
      onLayout={handleLayout}
      testID={testID ?? `mobile-video-tile-${peer.peerId}`}
      style={[
        styles.tile,
        isActiveSpeaker && styles.tileActiveSpeaker,
        style,
      ]}
    >
      {videoSurface}

      {/* Top row: tile.badge slot (left) + network quality & tile.menu (right) */}
      <View style={styles.topRow} pointerEvents="box-none">
        <View style={styles.badgeContainer} testID={`tile-badge-slot-${peer.peerId}`}>
          <PluginSlot<MobileTileSlotExtra>
            slotId="tile.badge"
            extra={slotExtra}
            fallback={slotErrorFallback}
            onError={onPluginError}
          />
        </View>

        <View style={styles.topRightRow}>
          {qualityLevel !== 'unknown' && (
            <View
              style={styles.networkBadge}
              testID={`tile-network-quality-${peer.peerId}`}
              accessibilityLabel={`Network quality ${qualityLevel}`}
            >
              <Text style={[styles.networkText, { color: networkQualityColor(qualityLevel) }]}>
                {networkQualityBars(qualityLevel)}
              </Text>
            </View>
          )}
          <View style={styles.menuContainer} testID={`tile-menu-slot-${peer.peerId}`}>
            <PluginSlot<MobileTileSlotExtra>
              slotId="tile.menu"
              extra={slotExtra}
              fallback={slotErrorFallback}
              onError={onPluginError}
            />
          </View>
        </View>
      </View>

      {/* Center / arbitrary overlay slot */}
      <View
        style={styles.overlayContainer}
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

      {/* Bottom nameplate + mic muted status */}
      <View style={styles.bottomBar}>
        <Text style={styles.nameText} numberOfLines={1}>
          {peer.displayName}
          {isLocal ? ' (You)' : ''}
          {isScreenShare ? ' • Screen' : ''}
        </Text>
        {isAudioMuted && (
          <View style={styles.mutedPill} testID={`tile-muted-${peer.peerId}`}>
            <Text style={styles.mutedPillText}>Muted</Text>
          </View>
        )}
      </View>
    </View>
  );

  if (onPress) {
    return (
      <Pressable onPress={onPress} style={styles.pressableWrapper}>
        {content}
      </Pressable>
    );
  }

  return content;
}

const styles = createStyleSheet({
  pressableWrapper: {
    flex: 1,
  },
  tile: {
    position: 'relative',
    flex: 1,
    minHeight: 140,
    backgroundColor: '#0f172a',
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: '#1e293b',
  },
  tileActiveSpeaker: {
    borderColor: '#38bdf8',
  },
  videoSurface: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  videoFallbackPlaceholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1e293b',
  },
  videoFallbackLabel: {
    color: '#e2e8f0',
    fontSize: 13,
    fontWeight: '600',
  },
  avatarPlaceholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#111827',
  },
  avatarCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: '#334155',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitials: {
    color: '#f8fafc',
    fontSize: 20,
    fontWeight: '700',
  },
  topRow: {
    position: 'absolute',
    top: 8,
    left: 8,
    right: 8,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  badgeContainer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    flexShrink: 1,
  },
  topRightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  networkBadge: {
    backgroundColor: 'rgba(15, 23, 42, 0.78)',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  networkText: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1,
  },
  menuContainer: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  overlayContainer: {
    position: 'absolute',
    top: 36,
    left: 8,
    right: 8,
    bottom: 36,
    justifyContent: 'center',
    alignItems: 'center',
  },
  bottomBar: {
    position: 'absolute',
    left: 8,
    right: 8,
    bottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: 'rgba(15, 23, 42, 0.72)',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
    gap: 8,
  },
  nameText: {
    color: '#f8fafc',
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1,
  },
  mutedPill: {
    backgroundColor: 'rgba(239, 68, 68, 0.85)',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  mutedPillText: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '700',
  },
});
