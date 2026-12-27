import { createContext, useContext, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import type { AudioRoute } from '@scriptechn/meet-react-native-callkit';
import {
  PluginSlot,
  useAudioOnly,
  useNetworkQuality,
  usePluginContext,
  usePluginRegistry,
  useRecording,
  type BadgeValue,
  type PluginErrorFallback,
  type ResolvedToolbarItem,
} from '@scriptechn/meet-react-core';
import { formatDuration } from '../call-clock.js';
import { MeetIcon } from '../icons.js';
import { Pulse } from '../motion.js';
import {
  Pressable,
  ScrollView,
  Text,
  View,
  useRNPrimitives,
  type RNStyle,
} from '../rn-primitives.js';
import {
  createThemedStyles,
  useMobileMeetBrand,
  useMobileMeetLabels,
  useMobileMeetTheme,
} from '../theme.js';
import {
  ActionButton,
  Badge,
  ControlButton,
  EndForAllConfirmation,
  PluginGlyph,
  SheetFrame,
  withBadge,
} from '../ui.js';
import { audioRouteIcon, formatAudioRouteLabel } from './AudioRouteSheet.js';
import { resolvePluginLabel } from './MobilePanelSheet.js';

export interface MobileSafeAreaInsets {
  readonly top?: number;
  readonly bottom?: number;
  readonly left?: number;
  readonly right?: number;
}

/**
 * Pads for notches and system bars using a plain `View` + `safeAreaInsets` padding so
 * React Native 0.88+ and `react-native-unistyles@3.9.1` render with zero deprecated
 * `SafeAreaView` warnings. Supply explicit `insets` from `react-native-safe-area-context`
 * or Unistyles `rt.insets`; otherwise falls back to platform status-bar/home-indicator defaults.
 */
export function SafeFrame({
  insets,
  edges = ['top', 'bottom'],
  style,
  testID,
  children,
}: {
  readonly insets?: MobileSafeAreaInsets;
  readonly edges?: readonly ('top' | 'bottom')[];
  readonly style?: RNStyle;
  readonly testID?: string;
  readonly children?: ReactNode;
}): ReactNode {
  const { Platform, StatusBar } = useRNPrimitives();
  const padding = insets
    ? {
        paddingTop: edges.includes('top') ? (insets.top ?? 0) : 0,
        paddingBottom: edges.includes('bottom') ? (insets.bottom ?? 0) : 0,
        paddingLeft: insets.left ?? 0,
        paddingRight: insets.right ?? 0,
      }
    : Platform?.OS === 'android'
      ? {
          paddingTop: edges.includes('top') ? (StatusBar?.currentHeight ?? 0) : 0,
          paddingBottom: edges.includes('bottom') ? 16 : 0,
        }
      : Platform?.OS === 'ios'
        ? {
            paddingTop: edges.includes('top') ? 44 : 0,
            paddingBottom: edges.includes('bottom') ? 20 : 0,
          }
        : null;
  return (
    <View style={[style, padding]} testID={testID} pointerEvents="box-none">
      {children}
    </View>
  );
}

/** Ticks on its own so a running timer never re-renders the stage. */
export function ElapsedTime({
  startedAt,
  style,
}: {
  readonly startedAt: number;
  readonly style?: RNStyle;
}): ReactNode {
  const labels = useMobileMeetLabels();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const formatted = formatDuration(now - startedAt);
  return (
    <Text
      style={style}
      testID="mobile-elapsed-time"
      accessibilityLabel={labels.elapsedTime(formatted)}
    >
      {formatted}
    </Text>
  );
}

/** Off when the host shows the recording itself (`showRecordingChip={false}`). */
export const RecordingChipContext = createContext(true);

/** Compact live indicator. Also used by the recording plugin's `header.end` badge. */
export function RecordingPill({
  pending = false,
  testID,
}: {
  readonly pending?: boolean;
  readonly testID?: string;
}): ReactNode {
  const styles = useStyles();
  const labels = useMobileMeetLabels();
  if (!useContext(RecordingChipContext)) return null;
  return (
    <View
      style={styles.recPill}
      testID={testID}
      accessible
      accessibilityLabel={pending ? labels.recordingConsentTitle : labels.recordingActiveNotice}
    >
      {pending ? <View style={styles.recDot} /> : <Pulse style={styles.recDot} />}
      <Text style={styles.recText}>
        {pending ? labels.recordingPendingBadge : labels.recordingBadge}
      </Text>
    </View>
  );
}

export interface MobileNetworkBadgeProps {
  readonly onPress?: () => void;
  readonly testID?: string;
}

/**
 * Isolated leaf network-quality & Data Saver badge.
 *
 * Subscribes ONLY to `useNetworkQuality()` and `useAudioOnly()` so periodic stats polls never re-render the top
 * bar, stage, or any `<RTCVideoView />`. Hidden when the connection is healthy and
 * video is on.
 */
export function MobileNetworkBadge({
  onPress,
  testID = 'mobile-network-badge',
}: MobileNetworkBadgeProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const quality = useNetworkQuality();
  const { active: audioOnly } = useAudioOnly();
  const noVideo = audioOnly || quality.lowDataMode;

  if (quality.level === 'good' && !noVideo) {
    return null;
  }

  const isPoor = !noVideo && quality.level === 'poor';
  const badgeText = audioOnly
    ? labels.audioOnly
    : quality.lowDataMode
      ? labels.lowDataModeShort
      : isPoor
        ? labels.networkPoor
        : labels.networkConstrained;
  const toneStyle = isPoor ? styles.netPillPoor : styles.netPillWarn;
  const fgColor = isPoor ? tokens.colors.dangerText : tokens.colors.warningText;
  const detailParts: string[] = [badgeText];
  if (quality.rttMs !== null) detailParts.push(`${Math.round(quality.rttMs)} ms`);
  if (quality.packetLossPct !== null && quality.packetLossPct > 0) {
    detailParts.push(`${quality.packetLossPct.toFixed(1)}%`);
  }
  const a11yLabel = detailParts.join(', ');

  const content = (
    <>
      <MeetIcon name="signal" size={12} color={fgColor} />
      <Text style={[styles.netPillText, { color: fgColor }]} numberOfLines={1}>
        {badgeText}
      </Text>
    </>
  );

  if (onPress) {
    return (
      <Pressable
        onPress={onPress}
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={a11yLabel}
        hitSlop={4}
        style={({ pressed }) => [styles.netPill, toneStyle, pressed && styles.actionPillPressed]}
      >
        {content}
      </Pressable>
    );
  }

  return (
    <View style={[styles.netPill, toneStyle]} testID={testID} accessible accessibilityLabel={a11yLabel}>
      {content}
    </View>
  );
}

/** Makes room for the network badge: a phone has no width for both, and the chat says it too. */
function EncryptionPill(): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const quality = useNetworkQuality();
  const { active: audioOnly } = useAudioOnly();
  if (quality.level !== 'good' || quality.lowDataMode || audioOnly) return null;
  return (
    <View
      style={styles.shield}
      testID="mobile-encryption-pill"
      accessible
      accessibilityLabel={labels.encryptedHint}
    >
      <MeetIcon name="shield" size={12} color={tokens.colors.successText} />
      <Text style={styles.shieldText} numberOfLines={1}>
        {labels.encrypted}
      </Text>
    </View>
  );
}

export interface MobileLowDataBannerProps {
  readonly onResumeVideo: () => void | Promise<void>;
  readonly testID?: string;
}

/**
 * Isolated leaf stage banner displayed while the call has no video, because the network is too weak
 * for it (the SDK's audio-only mode) or because Data Saver is on, offering a
 * 1-tap "Resume video" action without re-rendering `<MeetingStage />` or video surfaces.
 */
export function MobileLowDataBanner({
  onResumeVideo,
  testID = 'mobile-low-data-banner',
}: MobileLowDataBannerProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const { lowDataMode } = useNetworkQuality();
  const audioOnly = useAudioOnly();
  const [resuming, setResuming] = useState(false);

  if (!lowDataMode && !audioOnly.active) return null;

  const handleResume = () => {
    setResuming(true);
    void Promise.resolve(onResumeVideo()).finally(() => setResuming(false));
  };

  return (
    <View
      style={styles.lowDataBanner}
      testID={testID}
      accessibilityLiveRegion="polite"
    >
      <View style={styles.lowDataInfo}>
        <MeetIcon name="signal" size={15} color={tokens.colors.warningText} />
        <Text style={styles.lowDataText} numberOfLines={2}>
          {!audioOnly.active
            ? labels.lowDataModeBanner
            : audioOnly.reason === 'network'
              ? labels.audioOnlyBanner
              : labels.audioOnly}
        </Text>
      </View>
      <ActionButton
        compact
        tone="secondary"
        label={labels.resumeVideo}
        busy={resuming}
        onPress={handleResume}
        testID="mobile-low-data-resume-btn"
      />
    </View>
  );
}

interface SlotErrorProps {
  readonly pluginErrorFallback: PluginErrorFallback;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
}

export interface MeetingTopBarProps extends SlotErrorProps {
  readonly title: string;
  /** Replaces the timer while the call is connecting, reconnecting or held. */
  readonly statusText: string | null;
  readonly startedAt: number | null;
  readonly encrypted: boolean;
  readonly currentRoute?: AudioRoute;
  readonly onOpenAudio: () => void;
  readonly onOpenTools?: () => void;
  /** Active effective stage layout (`'gallery'` or `'speaker'`). */
  readonly effectiveLayout?: 'gallery' | 'speaker';
  /** Shows the Gallery / Speaker toggle button when 2+ participants are in the call. */
  readonly showLayoutToggle?: boolean;
  readonly onToggleLayout?: () => void;
}

export function MeetingTopBar({
  title,
  statusText,
  startedAt,
  encrypted,
  currentRoute,
  onOpenAudio,
  onOpenTools,
  effectiveLayout = 'speaker',
  showLayoutToggle = false,
  onToggleLayout,
  pluginErrorFallback,
  onPluginError,
}: MeetingTopBarProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const brand = useMobileMeetBrand();
  const registry = usePluginRegistry();
  const { recording } = useRecording();

  // People must always be able to see that they are being recorded, even when the host
  // ships without the built-in recording plugin.
  const needsOwnRecPill =
    recording.status === 'recording' &&
    !registry.getSlot('header.end').some((entry) => entry.id === 'recording-header-badge');

  return (
    <View style={styles.topBar} testID="mobile-top-bar">
      <View style={styles.slotRow} testID="slot-header-start">
        <PluginSlot
          slotId="header.start"
          fallback={pluginErrorFallback}
          onError={onPluginError}
        />
        {brand.logo}
      </View>

      <View style={styles.topCenter} testID="slot-header-center">
        <Text style={styles.topTitle} numberOfLines={1} accessibilityRole="header">
          {title}
        </Text>
        <View style={styles.topMeta}>
          {statusText ? (
            <Text style={styles.topStatus} numberOfLines={1} accessibilityLiveRegion="polite">
              {statusText}
            </Text>
          ) : (
            startedAt !== null && <ElapsedTime startedAt={startedAt} style={styles.topStatus} />
          )}
          {encrypted && !statusText && <EncryptionPill />}
          <MobileNetworkBadge onPress={onOpenTools} />
        </View>
        <PluginSlot
          slotId="header.center"
          fallback={pluginErrorFallback}
          onError={onPluginError}
        />
      </View>

      <View style={styles.slotRow} testID="slot-header-end">
        {needsOwnRecPill && <RecordingPill testID="mobile-recording-fallback-pill" />}
        <PluginSlot slotId="header.end" fallback={pluginErrorFallback} onError={onPluginError} />
        {showLayoutToggle && onToggleLayout && (
          <ControlButton
            icon={effectiveLayout === 'gallery' ? 'focus' : 'grid'}
            label={
              effectiveLayout === 'gallery' ? labels.switchToSpeaker : labels.switchToGallery
            }
            accessibilityState={{ selected: effectiveLayout === 'gallery' }}
            size={38}
            onPress={onToggleLayout}
            testID="mobile-header-layout-toggle"
          />
        )}
        <ControlButton
          icon={audioRouteIcon(currentRoute?.kind)}
          label={
            currentRoute
              ? `${labels.chooseAudioOutput}, ${formatAudioRouteLabel(currentRoute, labels)}`
              : labels.chooseAudioOutput
          }
          size={38}
          onPress={onOpenAudio}
          testID="mobile-header-audio-route"
        />
      </View>
    </View>
  );
}

/** Sums numeric badges; any other badge (such as a live recording) shows as a plain dot. */
export function summarizeBadges(items: readonly ResolvedToolbarItem[]): BadgeValue {
  let total = 0;
  let dot = false;
  for (const { badgeValue } of items) {
    if (typeof badgeValue === 'number') total += badgeValue;
    else if (badgeValue) dot = true;
  }
  return total > 0 ? total : dot || null;
}

/** Labelled pills for `primary` plugin actions, floating just above the dock. */
function PrimaryPluginActions(): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const ctx = usePluginContext();
  const { toolbar } = usePluginRegistry();
  if (toolbar.primary.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.actions}
      contentContainerStyle={styles.actionsContent}
      testID="mobile-primary-actions"
    >
      {toolbar.primary.map((item) => {
        const label = resolvePluginLabel(item, labels);
        const color = item.isActive ? tokens.colors.onAccent : tokens.colors.glassText;
        return (
          <Pressable
            key={`${item.pluginId}:${item.id}`}
            disabled={item.isDisabled}
            onPress={() => {
              void item.onPress(ctx);
            }}
            testID={`mobile-toolbar-plugin-${item.id}`}
            accessibilityRole="button"
            accessibilityLabel={withBadge(label, item.badgeValue)}
            accessibilityState={{ selected: item.isActive, disabled: item.isDisabled }}
            style={({ pressed }) => [
              styles.actionPill,
              item.isActive && styles.actionPillActive,
              pressed && styles.actionPillPressed,
              item.isDisabled && styles.actionPillDisabled,
            ]}
          >
            {item.icon !== undefined && (
              <PluginGlyph icon={item.icon} label={label} color={color} size={17} />
            )}
            <Text style={[styles.actionText, { color }]} numberOfLines={1}>
              {label}
            </Text>
            <Badge value={item.badgeValue} />
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

export interface MeetingDockProps {
  readonly micMuted: boolean;
  readonly camOff: boolean;
  readonly noiseSuppressionEnabled: boolean;
  readonly currentRoute?: AudioRoute;
  readonly pending: ReadonlySet<string>;
  readonly onToggleMic: () => void;
  readonly onToggleCam: () => void;
  readonly onToggleNoiseSuppression: () => void;
  readonly onOpenAudio: () => void;
  readonly onOpenTools: () => void;
  readonly onEndCall: () => void;
}

export function MeetingDock({
  micMuted,
  camOff,
  noiseSuppressionEnabled,
  currentRoute,
  pending,
  onToggleMic,
  onToggleCam,
  onToggleNoiseSuppression,
  onOpenAudio,
  onOpenTools,
  onEndCall,
}: MeetingDockProps): ReactNode {
  const styles = useStyles();
  const labels = useMobileMeetLabels();
  const { toolbar } = usePluginRegistry();
  // Six 50pt controls need 320pt; step down to the 44pt minimum target on narrower phones.
  const [narrow, setNarrow] = useState(false);
  const size = narrow ? 44 : 50;

  return (
    <View style={styles.bottomStack} pointerEvents="box-none">
      <PrimaryPluginActions />
      <View
        style={styles.dock}
        testID="mobile-toolbar"
        onLayout={(event) => setNarrow(event.nativeEvent.layout.width < 330)}
      >
        <ControlButton
          size={size}
          icon={micMuted ? 'mic-off' : 'mic'}
          label={micMuted ? labels.unmuteMic : labels.muteMic}
          tone={micMuted ? 'off' : 'neutral'}
          busy={pending.has('mic')}
          onPress={onToggleMic}
          testID="mobile-toolbar-mic"
        />
        <ControlButton
          size={size}
          icon={camOff ? 'camera-off' : 'camera'}
          label={camOff ? labels.startCamera : labels.stopCamera}
          tone={camOff ? 'off' : 'neutral'}
          busy={pending.has('cam')}
          onPress={onToggleCam}
          testID="mobile-toolbar-cam"
        />
        <ControlButton
          size={size}
          icon="waveform"
          label={labels.toggleNoiseSuppression}
          tone={noiseSuppressionEnabled ? 'active' : 'neutral'}
          accessibilityState={{ selected: noiseSuppressionEnabled }}
          busy={pending.has('noise')}
          onPress={onToggleNoiseSuppression}
          testID="mobile-toolbar-noise-suppression"
        />
        <ControlButton
          size={size}
          icon={audioRouteIcon(currentRoute?.kind)}
          label={
            currentRoute
              ? `${labels.chooseAudioOutput}, ${formatAudioRouteLabel(currentRoute, labels)}`
              : labels.chooseAudioOutput
          }
          onPress={onOpenAudio}
          testID="mobile-toolbar-audio-route"
        />
        <ControlButton
          size={size}
          icon="more"
          label={labels.moreTools}
          badge={summarizeBadges(toolbar.overflow)}
          onPress={onOpenTools}
          testID="mobile-toolbar-overflow"
        />
        <ControlButton
          size={size}
          icon="end-call"
          label={labels.endCall}
          tone="danger"
          busy={pending.has('leave')}
          onPress={onEndCall}
          testID="mobile-toolbar-end-call"
        />
      </View>
    </View>
  );
}

export interface EndCallSheetProps {
  readonly visible: boolean;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onLeave: () => void;
  readonly onEndForAll: () => void;
  readonly bottomInset?: number;
}

/** Shown by the end-call button to those who may close the room: leave alone, or end it for all. */
export function EndCallSheet({
  visible,
  busy,
  onClose,
  onLeave,
  onEndForAll,
  bottomInset,
}: EndCallSheetProps): ReactNode {
  const styles = useStyles();
  const labels = useMobileMeetLabels();
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!visible) setConfirming(false);
  }, [visible]);

  return (
    <SheetFrame
      host="modal"
      visible={visible}
      onClose={onClose}
      title={confirming ? labels.endForAll : labels.endCall}
      bottomInset={bottomInset}
      testID="mobile-end-call-sheet"
      closeTestID="mobile-end-call-sheet-close"
      backdropTestID="mobile-end-call-sheet-backdrop"
    >
      {confirming ? (
        <EndForAllConfirmation
          busy={busy}
          onConfirm={onEndForAll}
          onCancel={() => setConfirming(false)}
        />
      ) : (
        <View style={styles.endCallChoices}>
          <ActionButton
            tone="secondary"
            label={labels.leaveCall}
            onPress={onLeave}
            testID="mobile-leave-call-btn"
          />
          <ActionButton
            tone="danger-soft"
            label={labels.endForAll}
            onPress={() => setConfirming(true)}
            testID="mobile-end-for-all-btn"
          />
        </View>
      )}
    </SheetFrame>
  );
}

const useStyles = createThemedStyles(({ colors, radii, typography, shadows }) => ({
  topBar: {
    ...shadows.floating,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 56,
    marginHorizontal: 12,
    marginTop: 6,
    paddingStart: 16,
    paddingEnd: 9,
    paddingVertical: 8,
    borderRadius: 28,
    borderWidth: 1,
    borderColor: colors.glassBorder,
    backgroundColor: colors.glass,
  },
  slotRow: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 },
  topCenter: { flex: 1, gap: 1 },
  topTitle: { ...typography.label, fontSize: 15, color: colors.glassText },
  topMeta: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  topStatus: {
    ...typography.caption,
    color: colors.glassTextMuted,
    fontVariant: ['tabular-nums'],
    flexShrink: 0,
  },
  shield: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 1,
    paddingHorizontal: 7,
    paddingVertical: 1,
    borderRadius: radii.pill,
    backgroundColor: colors.successSoft,
  },
  shieldText: {
    ...typography.caption,
    fontSize: 11,
    lineHeight: 15,
    color: colors.successText,
    flexShrink: 1,
  },

  recPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radii.pill,
    backgroundColor: colors.danger,
  },
  recDot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: colors.onDanger },
  recText: { ...typography.caption, fontSize: 11, fontWeight: '700', color: colors.onDanger },

  netPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 1,
    paddingHorizontal: 7,
    paddingVertical: 1,
    borderRadius: radii.pill,
  },
  netPillWarn: { backgroundColor: colors.warningSoft },
  netPillPoor: { backgroundColor: colors.dangerSoft },
  netPillText: {
    ...typography.caption,
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '600',
    flexShrink: 1,
  },

  lowDataBanner: {
    ...shadows.floating,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingStart: 14,
    paddingEnd: 10,
    paddingVertical: 9,
    borderRadius: radii.medium,
    backgroundColor: colors.warningSoft,
  },
  lowDataInfo: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 },
  lowDataText: { ...typography.footnote, fontWeight: '600', color: colors.warningText, flex: 1 },

  endCallChoices: { gap: 10 },

  bottomStack: { gap: 10, paddingHorizontal: 12, paddingBottom: 8 },
  actions: { flexGrow: 0, marginHorizontal: -12 },
  actionsContent: {
    flexDirection: 'row',
    flexGrow: 1,
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 12,
  },
  actionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.glassBorder,
    backgroundColor: colors.glass,
  },
  actionPillActive: { backgroundColor: colors.accentStrong, borderColor: colors.accentStrong },
  actionPillPressed: { opacity: 0.75 },
  actionPillDisabled: { opacity: 0.45 },
  actionText: { ...typography.label },

  dock: {
    ...shadows.floating,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    alignSelf: 'center',
    width: '100%',
    maxWidth: 420,
    padding: 9,
    borderRadius: 36,
    borderWidth: 1,
    borderColor: colors.glassBorder,
    backgroundColor: colors.glass,
  },
}));
