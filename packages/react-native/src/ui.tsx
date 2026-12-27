import { useState, type ReactNode } from 'react';
import { describeFailure, type BadgeValue } from '@scriptechn/meet-react-core';
import { MeetIcon, isMeetIconName, type MeetIconName } from './icons.js';
import { MotionView, useHardwareBack, useSheetMotion } from './motion.js';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  Text,
  View,
  useRNPrimitives,
  type RNStyle,
} from './rn-primitives.js';
import {
  createThemedStyles,
  directionStyle,
  useMobileMeetTheme,
  type MobileMeetColorTokens,
} from './theme.js';

// Internal building blocks shared by the meeting screen, sheets and built-in plugins.

export const FILL = { position: 'absolute', top: 0, bottom: 0, start: 0, end: 0 } as const;

export function getInitials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  const first = parts[0];
  if (!first) return '?';
  // Array.from keeps surrogate pairs intact for names that start with non-BMP characters.
  const head = (word: string, count: number) => Array.from(word).slice(0, count).join('');
  const last = parts[parts.length - 1]!;
  return (parts.length === 1 ? head(first, 2) : head(first, 1) + head(last, 1)).toUpperCase();
}

export function avatarColors(
  name: string,
  palette: MobileMeetColorTokens['avatars'],
): readonly [string, string] {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  return palette[Math.abs(hash) % palette.length] ?? ['transparent', 'transparent'];
}

export function Avatar({
  name,
  size = 40,
}: {
  readonly name: string;
  readonly size?: number;
}): ReactNode {
  const { tokens } = useMobileMeetTheme();
  const [background, foreground] = avatarColors(name, tokens.colors.avatars);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: background,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text
        style={[
          tokens.typography.headline,
          {
            color: foreground,
            fontSize: Math.round(size * 0.38),
            lineHeight: Math.round(size * 0.48),
          },
        ]}
      >
        {getInitials(name)}
      </Text>
    </View>
  );
}

export function formatBadge(value: BadgeValue): string | null {
  if (value === null || value === undefined || value === false) return null;
  if (value === true) return '';
  if (typeof value === 'number' && value > 99) return '99+';
  return String(value);
}

/** The name of a control with the count its badge shows, for screen readers. */
export function withBadge(label: string, value: BadgeValue): string {
  const text = formatBadge(value);
  return text ? `${label}, ${text}` : label;
}

/** Count pill, or a plain dot when the badge value is `true`. */
export function Badge({
  value,
  style,
}: {
  readonly value: BadgeValue;
  readonly style?: RNStyle;
}): ReactNode {
  const styles = useStyles();
  const text = formatBadge(value);
  if (text === null) return null;
  return (
    <View style={[styles.badge, text === '' && styles.badgeDot, style]}>
      {text !== '' && <Text style={styles.badgeText}>{text}</Text>}
    </View>
  );
}

export type ControlTone = 'neutral' | 'off' | 'active' | 'danger';

export interface ControlButtonProps {
  readonly icon: MeetIconName;
  readonly label: string;
  readonly tone?: ControlTone;
  readonly size?: number;
  readonly badge?: BadgeValue;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly accessibilityState?: Record<string, unknown>;
  readonly onPress: () => void;
  readonly testID?: string;
}

/** Circular control used in the dock, the top bar and the pre-join studio. */
export function ControlButton({
  icon,
  label,
  tone = 'neutral',
  size = 50,
  badge,
  busy = false,
  disabled = false,
  accessibilityState,
  onPress,
  testID,
}: ControlButtonProps): ReactNode {
  const styles = useStyles();
  const { colors } = useMobileMeetTheme().tokens;
  const [fill, iconColor] = {
    neutral: [colors.control, colors.controlIcon],
    off: [colors.controlOff, colors.controlOffIcon],
    active: [colors.accentStrong, colors.onAccent],
    danger: [colors.danger, colors.onDanger],
  }[tone] as [string, string];

  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || busy}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={withBadge(label, badge)}
      accessibilityState={{ disabled, busy, ...accessibilityState }}
      hitSlop={size < 44 ? (44 - size) / 2 : 2}
      style={({ pressed }) => [
        styles.control,
        { width: size, height: size, backgroundColor: fill },
        pressed && (tone === 'neutral' ? styles.controlPressed : styles.pressed),
        pressed && styles.shrink,
        disabled && styles.disabled,
      ]}
    >
      {busy ? (
        <ActivityIndicator size="small" color={iconColor} />
      ) : (
        <MeetIcon name={icon} size={Math.round(size * 0.46)} color={iconColor} />
      )}
      <Badge value={badge} style={styles.controlBadge} />
    </Pressable>
  );
}

export type ActionTone = 'primary' | 'secondary' | 'danger' | 'danger-soft';

export interface ActionButtonProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly tone?: ActionTone;
  readonly compact?: boolean;
  readonly grow?: boolean;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}

/** Text button. `compact` suits rows and banners; the default suits full-width actions. */
export function ActionButton({
  label,
  onPress,
  tone = 'primary',
  compact = false,
  grow = false,
  busy = false,
  disabled = false,
  accessibilityLabel,
  testID,
}: ActionButtonProps): ReactNode {
  const styles = useStyles();
  const { colors } = useMobileMeetTheme().tokens;
  const [fill, textColor] = {
    primary: [colors.accentStrong, colors.onAccent],
    secondary: [colors.control, colors.text],
    danger: [colors.danger, colors.onDanger],
    'danger-soft': [colors.dangerSoft, colors.dangerText],
  }[tone] as [string, string];

  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || busy}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: disabled || busy, busy }}
      hitSlop={compact ? 5 : undefined}
      style={({ pressed }) => [
        styles.action,
        compact && styles.actionCompact,
        grow && styles.grow,
        { backgroundColor: fill },
        pressed && styles.pressed,
        (disabled || busy) && styles.disabled,
      ]}
    >
      <Text
        style={[compact ? styles.actionTextCompact : styles.actionText, { color: textColor }]}
        numberOfLines={1}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** Switch track and thumb. The enclosing row supplies the `switch` role and state. */
export function SwitchTrack({ on }: { readonly on: boolean }): ReactNode {
  const styles = useStyles();
  return (
    <View style={[styles.switchTrack, on && styles.switchTrackOn]}>
      <View style={styles.switchThumb} />
    </View>
  );
}

export type NoticeTone = 'neutral' | 'accent' | 'warning' | 'danger' | 'success';

export function Notice({
  tone = 'neutral',
  children,
  testID,
}: {
  readonly tone?: NoticeTone;
  readonly children: ReactNode;
  readonly testID?: string;
}): ReactNode {
  const styles = useStyles();
  const { colors } = useMobileMeetTheme().tokens;
  const [fill, textColor] = {
    neutral: [colors.surfaceMuted, colors.textMuted],
    accent: [colors.accentSoft, colors.accentText],
    warning: [colors.warningSoft, colors.warningText],
    danger: [colors.dangerSoft, colors.dangerText],
    success: [colors.successSoft, colors.successText],
  }[tone] as [string, string];
  return (
    <View
      style={[styles.notice, { backgroundColor: fill }]}
      testID={testID}
      accessibilityLiveRegion="polite"
      accessibilityRole={tone === 'danger' ? 'alert' : undefined}
    >
      <Text style={[styles.noticeText, { color: textColor }]}>{children}</Text>
    </View>
  );
}

/**
 * Glyph for a plugin panel or toolbar item: a built-in icon name, a host component, a short
 * string such as an emoji, or initials derived from the label.
 */
export function PluginGlyph({
  icon,
  label,
  color,
  size = 20,
}: {
  readonly icon?: unknown;
  readonly label: string;
  readonly color: string;
  readonly size?: number;
}): ReactNode {
  const { tokens } = useMobileMeetTheme();
  if (typeof icon === 'string' && isMeetIconName(icon)) {
    return <MeetIcon name={icon} size={size} color={color} />;
  }
  const text =
    typeof icon === 'string' && icon ? icon : label.length <= 3 ? label : getInitials(label);
  return (
    <Text
      style={[
        tokens.typography.label,
        { color, fontSize: Math.round(size * 0.75), lineHeight: size, minWidth: size },
        { textAlign: 'center' },
      ]}
      numberOfLines={1}
    >
      {text}
    </Text>
  );
}

export interface SheetFrameProps {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly titleTestID?: string;
  readonly closeTestID?: string;
  readonly backdropTestID?: string;
  readonly testID?: string;
  /**
   * - `modal` presents above the app in a native `Modal`.
   * - `inline` fills its parent and unmounts when hidden.
   * - `persistent` fills its parent and stays mounted while hidden.
   */
  readonly host: 'modal' | 'inline' | 'persistent';
  readonly fullHeight?: boolean;
  /** Gives the sheet a fixed height, for content that manages its own scrolling. */
  readonly fixedHeight?: boolean;
  readonly bottomInset?: number;
  readonly headerAccessory?: ReactNode;
  readonly children?: ReactNode;
}

/** Bottom sheet chrome: scrim, grabber, title, close button, drag-to-dismiss and keyboard inset. */
export function SheetFrame({
  visible,
  onClose,
  title,
  titleTestID,
  closeTestID,
  backdropTestID,
  testID,
  host,
  fullHeight = false,
  fixedHeight = false,
  bottomInset,
  headerAccessory,
  children,
}: SheetFrameProps): ReactNode {
  const styles = useStyles();
  const { rtl, tokens, labels } = useMobileMeetTheme();
  const primitives = useRNPrimitives();
  const motion = useSheetMotion(visible, onClose);
  useHardwareBack(visible && host !== 'modal', onClose);

  const persistent = host === 'persistent';
  if (!motion.present && !persistent) return null;

  const Avoider = primitives.KeyboardAvoidingView ?? View;
  // On Android too: an edge-to-edge window doesn't resize for the keyboard. One that does leaves
  // nothing to avoid, so no space is added twice.
  const avoiderProps = primitives.KeyboardAvoidingView ? { behavior: 'padding' as const } : {};

  const body = (
    <View
      testID={testID}
      pointerEvents={visible ? 'auto' : 'none'}
      style={[
        persistent ? styles.sheetHostPersistent : styles.sheetHost,
        directionStyle(rtl),
        !motion.present && styles.hidden,
      ]}
    >
      <MotionView style={[styles.scrim, motion.scrimStyle]} pointerEvents="none" />
      <Avoider style={styles.sheetLayout} pointerEvents="box-none" {...avoiderProps}>
        {visible && (
          <Pressable
            style={styles.sheetDismiss}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={labels.close}
            testID={backdropTestID}
          />
        )}
        <MotionView
          style={[
            styles.sheetCard,
            fixedHeight && styles.sheetCardFixed,
            fullHeight && styles.sheetCardFull,
            { paddingBottom: bottomInset ?? (primitives.Platform?.OS === 'ios' ? 30 : 20) },
            motion.cardStyle,
          ]}
        >
          <View {...motion.panHandlers}>
            <View style={styles.grabber} />
            <View style={styles.sheetHeader}>
              <View style={styles.grow}>
                <Text style={styles.sheetTitle} numberOfLines={1} testID={titleTestID}>
                  {title}
                </Text>
              </View>
              <Pressable
                onPress={onClose}
                testID={closeTestID}
                accessibilityRole="button"
                accessibilityLabel={labels.close}
                hitSlop={8}
                style={({ pressed }) => [styles.sheetClose, pressed && styles.pressed]}
              >
                <MeetIcon name="close" size={14} color={tokens.colors.textMuted} />
              </Pressable>
            </View>
          </View>
          {headerAccessory}
          {children}
        </MotionView>
      </Avoider>
    </View>
  );

  if (host !== 'modal') return body;
  return (
    <Modal
      visible
      transparent
      // The sheet animates itself when `Animated` exists; otherwise let the OS do it.
      animationType={primitives.Animated ? 'none' : 'slide'}
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
      testID={testID ? `${testID}-modal` : undefined}
    >
      {body}
    </Modal>
  );
}

/** Asks before ending the call for everybody, which can't be undone. */
export function EndForAllConfirmation({
  busy,
  onConfirm,
  onCancel,
}: {
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  const styles = useStyles();
  const { labels } = useMobileMeetTheme();
  return (
    <View style={styles.confirmation} testID="mobile-end-for-all-confirmation">
      <Text style={styles.confirmationText} accessibilityLiveRegion="polite">
        {labels.endForAllMessage}
      </Text>
      <ActionButton
        tone="danger"
        label={labels.endForAll}
        busy={busy}
        onPress={onConfirm}
        testID="mobile-end-for-all-confirm-btn"
      />
      <ActionButton
        tone="secondary"
        label={labels.cancel}
        disabled={busy}
        onPress={onCancel}
        testID="mobile-end-for-all-cancel-btn"
      />
    </View>
  );
}

/** Runs async UI actions one at a time and exposes the pending key and last error. */
export function useAsyncAction(): {
  readonly pending: string | null;
  readonly error: string | null;
  readonly setError: (message: string | null) => void;
  readonly run: (
    key: string,
    fallbackMessage: string,
    action: () => Promise<unknown>,
  ) => Promise<void>;
} {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return {
    pending,
    error,
    setError,
    run: async (key, fallbackMessage, action) => {
      setPending(key);
      setError(null);
      try {
        await action();
      } catch (err) {
        setError(describeFailure(err, fallbackMessage));
      } finally {
        setPending(null);
      }
    },
  };
}

const useStyles = createThemedStyles(({ colors, radii, typography, shadows }) => ({
  hidden: { display: 'none' },
  grow: { flex: 1 },
  pressed: { opacity: 0.72 },
  shrink: { transform: [{ scale: 0.95 }] },
  disabled: { opacity: 0.45 },

  control: {
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  controlPressed: { backgroundColor: colors.controlPressed },
  controlBadge: { position: 'absolute', top: -2, end: -3 },

  badge: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 6,
    borderRadius: radii.pill,
    backgroundColor: colors.danger,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeDot: { minWidth: 10, height: 10, paddingHorizontal: 0 },
  badgeText: {
    ...typography.caption,
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700',
    color: colors.onDanger,
    fontVariant: ['tabular-nums'],
  },

  action: {
    minHeight: 52,
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionCompact: { minHeight: 36, paddingHorizontal: 14, paddingVertical: 8 },
  actionText: { ...typography.headline },
  actionTextCompact: { ...typography.label },

  switchTrack: {
    width: 48,
    height: 28,
    padding: 3,
    borderRadius: radii.pill,
    backgroundColor: colors.surfacePressed,
    alignItems: 'flex-start',
  },
  switchTrackOn: { backgroundColor: colors.accent, alignItems: 'flex-end' },
  switchThumb: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: colors.switchThumb,
  },

  confirmation: { gap: 10 },
  confirmationText: { ...typography.body, color: colors.textMuted, marginBottom: 4 },

  notice: { borderRadius: radii.small, paddingHorizontal: 14, paddingVertical: 10 },
  noticeText: { ...typography.footnote, fontWeight: '500' },

  sheetHost: { flex: 1 },
  sheetHostPersistent: { ...FILL, zIndex: 50 },
  scrim: { ...FILL, backgroundColor: colors.scrim },
  sheetLayout: { flex: 1, justifyContent: 'flex-end' },
  sheetDismiss: { flex: 1 },
  sheetCard: {
    ...shadows.sheet,
    backgroundColor: colors.surface,
    borderTopStartRadius: radii.sheet,
    borderTopEndRadius: radii.sheet,
    paddingHorizontal: 20,
    paddingTop: 8,
    maxHeight: '82%',
  },
  sheetCardFixed: { height: '68%' },
  sheetCardFull: { height: '94%', maxHeight: '94%' },
  grabber: {
    width: 36,
    height: 5,
    borderRadius: radii.pill,
    backgroundColor: colors.surfacePressed,
    alignSelf: 'center',
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingTop: 12,
    paddingBottom: 14,
  },
  sheetTitle: { ...typography.title, color: colors.text },
  sheetClose: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
}));
