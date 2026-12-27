import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import type {
  MediaEngineAdapter,
  MediaStreamLike,
  MediaTrackLike,
} from '@scriptechn/meet-client-core';
import type { ParticipantSnapshot } from '@scriptechn/meet-protocol';
import type { AudioRoute } from '@scriptechn/meet-react-native-callkit';
import {
  PluginSlot,
  type PluginErrorFallback,
  type SlotId,
} from '@scriptechn/meet-react-core';
import { formatDuration, type CallClock } from '../call-clock.js';
import { MeetIcon } from '../icons.js';
import { ScrollView, Text, View } from '../rn-primitives.js';
import {
  createThemedStyles,
  directionStyle,
  useMobileMeetBrand,
  useMobileMeetTheme,
} from '../theme.js';
import { ActionButton, ControlButton, FILL, Notice } from '../ui.js';
import { audioRouteIcon, formatAudioRouteLabel } from './AudioRouteSheet.js';
import { SafeFrame, type MobileSafeAreaInsets } from './MeetingChrome.js';
import {
  MobileVideoTile,
  type MobileVideoRenderParams,
  type NitroRTCVideoViewProps,
} from './MobileVideoTile.js';

/** Part of the pre-join screen, without its buttons, that the camera preview takes. */
const PREVIEW_SHARE = 0.46;

export type PreviewMediaAdapter = Pick<MediaEngineAdapter, 'getUserMedia' | 'requestPermissions'>;

interface PhaseSlotProps {
  readonly insets?: MobileSafeAreaInsets;
  readonly pluginErrorFallback: PluginErrorFallback;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  readonly testID: string;
}

/** Shared frame for the non-call phases: brand, scrolling content and a pinned action footer. */
function PhaseFrame({
  insets,
  testID,
  centered = false,
  footer,
  onViewportHeight,
  children,
}: {
  readonly insets?: MobileSafeAreaInsets;
  readonly testID: string;
  readonly centered?: boolean;
  readonly footer?: ReactNode;
  /** Told how much shows without scrolling. */
  readonly onViewportHeight?: (height: number) => void;
  readonly children: ReactNode;
}): ReactNode {
  const styles = useStyles();
  const { rtl } = useMobileMeetTheme();
  const brand = useMobileMeetBrand();
  return (
    <SafeFrame insets={insets} testID={testID} style={[styles.screen, directionStyle(rtl)]}>
      <ScrollView
        style={styles.fill}
        contentContainerStyle={[styles.content, centered && styles.contentCentered]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        onLayout={
          onViewportHeight && ((event) => onViewportHeight(event.nativeEvent.layout.height))
        }
      >
        {(brand.logo || brand.name) && (
          <View style={[styles.brand, centered && styles.brandCentered]} testID="mobile-brand">
            {brand.logo}
            {brand.name && <Text style={styles.brandName}>{brand.name}</Text>}
          </View>
        )}
        {children}
      </ScrollView>
      {footer && <View style={styles.footer}>{footer}</View>}
    </SafeFrame>
  );
}

function PhaseSlot({
  slotId,
  testID,
  pluginErrorFallback,
  onPluginError,
  extra,
}: Pick<PhaseSlotProps, 'pluginErrorFallback' | 'onPluginError' | 'testID'> & {
  readonly slotId: SlotId;
  readonly extra?: MobileDeviceChoices;
}): ReactNode {
  const styles = useStyles();
  return (
    <View style={styles.slot} testID={testID}>
      <PluginSlot
        slotId={slotId}
        extra={extra}
        fallback={pluginErrorFallback}
        onError={onPluginError}
      />
    </View>
  );
}

/**
 * How the switches stand, given to plugins in `prejoin.content` and `lobby.content` as `extra`.
 */
export interface MobileDeviceChoices {
  readonly micOn: boolean;
  readonly camOn: boolean;
  readonly setMicOn: (on: boolean) => void;
  readonly setCamOn: (on: boolean) => void;
}

/** The person's own picture before the call. */
function usePreviewSelf(): ParticipantSnapshot {
  const { labels } = useMobileMeetTheme();
  return useMemo<ParticipantSnapshot>(
    () => ({
      peerId: 'prejoin-preview',
      participantId: 'prejoin-preview',
      displayName: labels.you,
      role: '',
      permissions: [],
      joinedAt: 0,
    }),
    [labels.you],
  );
}

interface PreviewState {
  readonly stream: MediaStreamLike | null;
  readonly track: MediaTrackLike | null;
  readonly failed: boolean;
}

const NO_PREVIEW: PreviewState = { stream: null, track: null, failed: false };

/**
 * Captures a camera-only preview while the pre-join screen is open. `MeetClient` can't publish
 * before it joins, so the preview owns its own track and stops it as soon as it is turned off
 * or the screen moves on, releasing the camera for the call.
 */
function useCameraPreview(adapter: PreviewMediaAdapter | undefined, enabled: boolean): PreviewState {
  const [preview, setPreview] = useState<PreviewState>(NO_PREVIEW);
  useEffect(() => {
    if (!adapter || !enabled) return;
    let active = true;
    let stream: MediaStreamLike | null = null;
    const stop = () => stream?.getTracks().forEach((track) => track.stop());

    adapter.getUserMedia({ video: { facingMode: 'user' } }).then(
      (captured) => {
        stream = captured;
        if (!active) {
          stop();
          return;
        }
        setPreview({ stream, track: captured.getVideoTracks()[0] ?? null, failed: false });
      },
      () => {
        if (active) setPreview({ ...NO_PREVIEW, failed: true });
      },
    );
    return () => {
      active = false;
      stop();
      setPreview(NO_PREVIEW);
    };
  }, [adapter, enabled]);
  return preview;
}

export interface PrejoinViewProps extends PhaseSlotProps {
  readonly title: string;
  readonly devices: MobileDeviceChoices;
  readonly noiseSuppressionEnabled: boolean;
  readonly joining: boolean;
  readonly error: string | null;
  readonly previewAdapter?: PreviewMediaAdapter;
  readonly onToggleNoiseSuppression: () => void;
  /** Omitted when the host drives joining itself. */
  readonly onJoin?: () => void;
  /** Omitted when the host provides its own way back. */
  readonly onCancel?: () => void;
  readonly renderVideo?: (params: MobileVideoRenderParams) => ReactNode;
  readonly videoViewComponent?: ComponentType<NitroRTCVideoViewProps>;
}

export function PrejoinView({
  title,
  devices,
  noiseSuppressionEnabled,
  joining,
  error,
  previewAdapter,
  onToggleNoiseSuppression,
  onJoin,
  onCancel,
  renderVideo,
  videoViewComponent,
  insets,
  pluginErrorFallback,
  onPluginError,
  testID,
}: PrejoinViewProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const { micOn, camOn, setMicOn, setCamOn } = devices;
  const preview = useCameraPreview(previewAdapter, camOn);
  const self = usePreviewSelf();
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  // Leaves room under it for the host's content and for errors, also on a short phone
  const previewHeight = Math.round(
    Math.min(340, Math.max(200, (viewportHeight ?? 560) * PREVIEW_SHARE)),
  );

  const slateText = !camOn
    ? labels.prejoinCameraOff
    : preview.failed
      ? labels.prejoinCameraUnavailable
      : previewAdapter
        ? null
        : labels.prejoinCameraPending;

  return (
    <PhaseFrame
      insets={insets}
      testID={testID}
      onViewportHeight={setViewportHeight}
      footer={
        (onJoin || onCancel || error) && (
          <View style={styles.footerStack}>
            {/* Down here, because the content above may be scrolled away from its end */}
            {error && (
              <Notice tone="danger" testID="mobile-prejoin-error">
                {error}
              </Notice>
            )}
            {onJoin && (
              <ActionButton
                label={joining ? labels.joining : labels.join}
                busy={joining}
                onPress={onJoin}
                testID="mobile-prejoin-join-btn"
              />
            )}
            {onCancel && (
              <ActionButton
                tone="secondary"
                label={labels.cancelJoin}
                disabled={joining}
                onPress={onCancel}
                testID="mobile-prejoin-cancel-btn"
              />
            )}
          </View>
        )
      }
    >
      <View style={styles.heading}>
        <Text style={styles.title} accessibilityRole="header">
          {title}
        </Text>
        <Text style={styles.subtitle}>{labels.prejoinSubtitle}</Text>
      </View>

      <View style={[styles.preview, { height: previewHeight }]} testID="mobile-prejoin-preview">
        {preview.track ? (
          <MobileVideoTile
            peer={self}
            videoTrack={preview.track}
            videoStream={preview.stream}
            isLocal
            isAudioMuted={!micOn}
            variant="immersive"
            insetBottom={80}
            style={styles.previewTile}
            renderVideo={renderVideo}
            videoViewComponent={videoViewComponent}
            slotErrorFallback={pluginErrorFallback}
            onPluginError={onPluginError}
            testID="mobile-prejoin-preview-tile"
          />
        ) : (
          <View style={styles.previewSlate}>
            <MeetIcon
              name={camOn ? 'camera' : 'camera-off'}
              size={34}
              color={tokens.colors.textMuted}
            />
            {slateText && <Text style={styles.previewText}>{slateText}</Text>}
          </View>
        )}
        <View style={styles.previewControls} pointerEvents="box-none">
          <View style={styles.previewDock}>
            <ControlButton
              icon={micOn ? 'mic' : 'mic-off'}
              label={micOn ? labels.muteMic : labels.unmuteMic}
              tone={micOn ? 'neutral' : 'off'}
              onPress={() => setMicOn(!micOn)}
              testID="mobile-prejoin-mic"
            />
            <ControlButton
              icon={camOn ? 'camera' : 'camera-off'}
              label={camOn ? labels.stopCamera : labels.startCamera}
              tone={camOn ? 'neutral' : 'off'}
              onPress={() => setCamOn(!camOn)}
              testID="mobile-prejoin-cam"
            />
            <ControlButton
              icon="waveform"
              label={labels.toggleNoiseSuppression}
              tone={noiseSuppressionEnabled ? 'active' : 'neutral'}
              accessibilityState={{ selected: noiseSuppressionEnabled }}
              onPress={onToggleNoiseSuppression}
              testID="mobile-prejoin-noise-suppression"
            />
          </View>
        </View>
      </View>

      <Text style={styles.noiseHint}>
        {noiseSuppressionEnabled ? labels.noiseSuppressionOn : labels.noiseSuppressionOff}
      </Text>

      <PhaseSlot
        slotId="prejoin.content"
        testID="slot-prejoin-content"
        extra={devices}
        pluginErrorFallback={pluginErrorFallback}
        onPluginError={onPluginError}
      />
    </PhaseFrame>
  );
}

export interface LobbyViewProps extends PhaseSlotProps {
  readonly title: string;
  readonly devices: MobileDeviceChoices;
  /** The line is down. The person keeps their place while it comes back. */
  readonly reconnecting?: boolean;
  readonly leaving?: boolean;
  readonly error?: string | null;
  readonly previewAdapter?: PreviewMediaAdapter;
  readonly currentRoute?: AudioRoute;
  readonly onOpenAudio: () => void;
  readonly onLeave: () => void;
  readonly renderVideo?: (params: MobileVideoRenderParams) => ReactNode;
  readonly videoViewComponent?: ComponentType<NitroRTCVideoViewProps>;
}

/**
 * Waiting room. Shows the person's own camera, blurred, and the switches their call will start
 * with. Nothing is sent before they are let in: the picture comes from a preview of its own.
 */
export function LobbyView({
  title,
  devices,
  reconnecting = false,
  leaving = false,
  error = null,
  previewAdapter,
  currentRoute,
  onOpenAudio,
  onLeave,
  renderVideo,
  videoViewComponent,
  insets,
  pluginErrorFallback,
  onPluginError,
  testID,
}: LobbyViewProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const { micOn, camOn, setMicOn, setCamOn } = devices;
  const preview = useCameraPreview(previewAdapter, camOn);
  const self = usePreviewSelf();

  // Asked while they wait. Otherwise the question covers the call the moment it starts.
  useEffect(() => {
    if (micOn) previewAdapter?.requestPermissions?.({ audio: true }).catch(() => undefined);
  }, [micOn, previewAdapter]);

  return (
    <PhaseFrame
      centered
      insets={insets}
      testID={testID}
      footer={
        <ActionButton
          tone="secondary"
          label={labels.leaveLobby}
          busy={leaving}
          onPress={onLeave}
          testID="mobile-lobby-leave-btn"
        />
      }
    >
      {reconnecting && (
        <Notice tone="warning" testID="mobile-lobby-reconnecting">
          {labels.lobbyReconnecting}
        </Notice>
      )}
      {error && (
        <Notice tone="danger" testID="mobile-lobby-error">
          {error}
        </Notice>
      )}
      {preview.track ? (
        <View style={styles.lobbyPreview} testID="mobile-lobby-preview">
          <MobileVideoTile
            peer={self}
            videoTrack={preview.track}
            videoStream={preview.stream}
            isLocal
            blurred
            isAudioMuted={!micOn}
            style={styles.previewTile}
            renderVideo={renderVideo}
            videoViewComponent={videoViewComponent}
            slotErrorFallback={pluginErrorFallback}
            onPluginError={onPluginError}
            testID="mobile-lobby-preview-tile"
          />
        </View>
      ) : (
        <View style={styles.emblem}>
          <MeetIcon name="clock" size={30} color={tokens.colors.accentText} />
        </View>
      )}
      <View style={[styles.heading, styles.headingCentered]}>
        <Text style={[styles.title, styles.centerText]} accessibilityRole="header">
          {labels.lobbyTitle}
        </Text>
        <Text style={[styles.subtitle, styles.centerText]}>{labels.lobbyMessage(title)}</Text>
      </View>
      <View style={[styles.previewDock, styles.lobbyDock]}>
        <ControlButton
          icon={micOn ? 'mic' : 'mic-off'}
          label={micOn ? labels.muteMic : labels.unmuteMic}
          tone={micOn ? 'neutral' : 'off'}
          onPress={() => setMicOn(!micOn)}
          testID="mobile-lobby-mic"
        />
        <ControlButton
          icon={camOn ? 'camera' : 'camera-off'}
          label={camOn ? labels.stopCamera : labels.startCamera}
          tone={camOn ? 'neutral' : 'off'}
          onPress={() => setCamOn(!camOn)}
          testID="mobile-lobby-cam"
        />
        <ControlButton
          icon={audioRouteIcon(currentRoute?.kind)}
          label={
            currentRoute
              ? `${labels.chooseAudioOutput}, ${formatAudioRouteLabel(currentRoute, labels)}`
              : labels.chooseAudioOutput
          }
          onPress={onOpenAudio}
          testID="mobile-lobby-audio-route"
        />
      </View>
      {camOn && preview.failed && (
        <Text style={[styles.noiseHint, styles.lobbyHint]}>{labels.prejoinCameraUnavailable}</Text>
      )}
      <PhaseSlot
        slotId="lobby.content"
        testID="slot-lobby-content"
        extra={devices}
        pluginErrorFallback={pluginErrorFallback}
        onPluginError={onPluginError}
      />
    </PhaseFrame>
  );
}

export interface PostCallViewProps extends PhaseSlotProps {
  readonly title: string;
  readonly clock: CallClock | null;
  readonly endedReason: string | null;
  readonly errorMessage: string | null;
  readonly rejoining: boolean;
  readonly rejoinError: string | null;
  readonly onRejoin?: () => void;
  readonly onDone?: () => void;
}

export function PostCallView({
  title,
  clock,
  endedReason,
  errorMessage,
  rejoining,
  rejoinError,
  onRejoin,
  onDone,
  insets,
  pluginErrorFallback,
  onPluginError,
  testID,
}: PostCallViewProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const { colors } = tokens;
  const failed = errorMessage !== null;
  const message =
    errorMessage ?? (endedReason ? labels.endedReason(endedReason) : null) ?? labels.endedMessage;
  const durationMs = clock ? (clock.endedAt ?? clock.startedAt) - clock.startedAt : null;

  const handleRejoin = useCallback(() => onRejoin?.(), [onRejoin]);

  return (
    <PhaseFrame
      centered
      insets={insets}
      testID={testID}
      footer={
        (onRejoin || onDone || rejoinError) && (
          <View style={styles.footerStack}>
            {rejoinError && (
              <Notice tone="danger" testID="mobile-postcall-error">
                {rejoinError}
              </Notice>
            )}
            {onDone && (
              <ActionButton label={labels.done} onPress={onDone} testID="mobile-postcall-done-btn" />
            )}
            {onRejoin && (
              <ActionButton
                tone={onDone ? 'secondary' : 'primary'}
                label={rejoining ? labels.joining : labels.rejoin}
                busy={rejoining}
                onPress={handleRejoin}
                testID="mobile-postcall-rejoin-btn"
              />
            )}
          </View>
        )
      }
    >
      <View style={[styles.emblem, failed ? styles.emblemFailed : styles.emblemDone]}>
        <MeetIcon
          name={failed ? 'close' : 'check'}
          size={30}
          color={failed ? colors.dangerText : colors.successText}
        />
      </View>
      <View style={[styles.heading, styles.headingCentered]}>
        <Text style={[styles.title, styles.centerText]} accessibilityRole="header">
          {failed ? labels.endedWithErrorTitle : labels.endedTitle}
        </Text>
        <Text style={[styles.subtitle, styles.centerText]}>{message}</Text>
      </View>

      <View style={styles.summary} testID="mobile-postcall-summary">
        <Text style={styles.summaryTitle} numberOfLines={2}>
          {title}
        </Text>
        {durationMs !== null && (
          <View style={styles.summaryRow}>
            <Text style={styles.summaryLabel}>{labels.duration}</Text>
            <Text style={styles.summaryValue} testID="mobile-postcall-duration">
              {formatDuration(durationMs)}
            </Text>
          </View>
        )}
      </View>

      <PhaseSlot
        slotId="postcall"
        testID="slot-postcall"
        pluginErrorFallback={pluginErrorFallback}
        onPluginError={onPluginError}
      />
    </PhaseFrame>
  );
}

const useStyles = createThemedStyles(({ colors, radii, typography, shadows }) => ({
  fill: { flex: 1 },
  screen: { flex: 1, backgroundColor: colors.canvas },
  content: {
    flexGrow: 1,
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: 24,
    gap: 18,
  },
  contentCentered: { justifyContent: 'center' },
  footer: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 16,
  },
  footerStack: { gap: 10 },

  brand: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandCentered: { justifyContent: 'center' },
  brandName: { ...typography.headline, fontWeight: '700', color: colors.text },

  heading: { gap: 4 },
  headingCentered: { alignItems: 'center' },
  title: { ...typography.display, color: colors.text },
  subtitle: { ...typography.body, color: colors.textMuted },
  centerText: { textAlign: 'center' },

  preview: {
    borderRadius: radii.sheet,
    overflow: 'hidden',
    backgroundColor: colors.stage,
  },
  previewTile: { minHeight: 0 },
  previewSlate: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 32,
    paddingBottom: 72,
  },
  previewText: { ...typography.label, color: colors.textMuted, textAlign: 'center' },
  previewControls: { ...FILL, justifyContent: 'flex-end', alignItems: 'center', padding: 14 },
  previewDock: {
    flexDirection: 'row',
    gap: 12,
    padding: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.glass,
    borderWidth: 1,
    borderColor: colors.glassBorder,
  },
  noiseHint: {
    ...typography.footnote,
    color: colors.textMuted,
    textAlign: 'center',
    marginTop: -6,
  },

  lobbyPreview: {
    alignSelf: 'center',
    width: 132,
    height: 176,
    borderRadius: radii.large,
    overflow: 'hidden',
    backgroundColor: colors.stage,
  },
  lobbyDock: { alignSelf: 'center' },
  lobbyHint: { marginTop: 0 },

  slot: { gap: 12 },

  emblem: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignSelf: 'center',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accentSoft,
  },
  emblemDone: { backgroundColor: colors.successSoft },
  emblemFailed: { backgroundColor: colors.dangerSoft },

  summary: {
    ...shadows.floating,
    shadowOpacity: shadows.floating.shadowOpacity / 2,
    elevation: 3,
    padding: 18,
    gap: 12,
    borderRadius: radii.large,
    backgroundColor: colors.surface,
  },
  summaryTitle: { ...typography.headline, color: colors.text },
  summaryRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
  },
  summaryLabel: { ...typography.body, color: colors.textMuted },
  summaryValue: { ...typography.headline, color: colors.text, fontVariant: ['tabular-nums'] },
}));
