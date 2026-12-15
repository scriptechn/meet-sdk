import { memo, useCallback, type ReactNode } from 'react';
import type { MeetClientState } from '@scriptechn/meet-client-core';
import { useMeetSelector } from '@scriptechn/meet-react-core';
import { View } from '../rn-primitives.js';
import { createThemedStyles, useMobileMeetTheme } from '../theme.js';

export interface MobileVoiceBarsProps {
  readonly peerId: string;
  readonly muted?: boolean;
  /** `'media'` sits on dark translucent tile pills; `'surface'` sits on themed sheet rows. */
  readonly tone?: 'media' | 'surface';
  /** Maximum height of the center bar in points (default: `14`). */
  readonly size?: number;
  readonly testID?: string;
}

const ACTIVE_THRESHOLD = 0.02;
const BAR_WEIGHTS = [0.65, 1, 0.78] as const;

/** Computes heights for the 3 voice equalizer bars from a normalized `[0, 1]` audio level. */
export function computeVoiceBarHeights(
  level: number,
  muted: boolean,
  size = 14,
): readonly [number, number, number] {
  const minHeight = Math.max(3, Math.round(size * 0.22));
  if (muted || !Number.isFinite(level) || level <= ACTIVE_THRESHOLD) {
    return [minHeight, minHeight, minHeight];
  }
  const clamped = Math.min(1, Math.max(0, level));
  // Mild curve keeps typical conversational speech levels visibly responsive.
  const shaped = Math.pow(clamped, 0.75);
  const span = Math.max(0, size - minHeight);
  return [
    Math.round(minHeight + span * shaped * BAR_WEIGHTS[0]),
    Math.round(minHeight + span * shaped * BAR_WEIGHTS[1]),
    Math.round(minHeight + span * shaped * BAR_WEIGHTS[2]),
  ];
}

/**
 * Isolated 3-bar audio equalizer leaf. Subscribes strictly to a single peer's scalar audio level
 * via `useMeetSelector`, so rapid audio-level ticks only re-render these 3 tiny bars and never
 * re-render `MobileVideoTile` or `<RTCVideoView />`.
 */
function MobileVoiceBarsInner({
  peerId,
  muted = false,
  tone = 'media',
  size = 14,
  testID,
}: MobileVoiceBarsProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const selectLevel = useCallback(
    (state: MeetClientState): number =>
      peerId
        ? ((state as { audioLevels?: Readonly<Record<string, number>> }).audioLevels?.[peerId] ?? 0)
        : 0,
    [peerId],
  );
  const rawLevel = useMeetSelector(selectLevel);
  const effectiveLevel =
    muted || !Number.isFinite(rawLevel) ? 0 : Math.min(1, Math.max(0, rawLevel));
  const active = effectiveLevel > ACTIVE_THRESHOLD;
  const heights = computeVoiceBarHeights(effectiveLevel, muted, size);
  const barWidth = Math.max(2.5, Number((size * 0.2).toFixed(1)));
  const resolvedTestId = testID ?? `mobile-voice-bars-${peerId}`;
  const inactiveColor =
    tone === 'media' ? tokens.colors.mediaSignalEmpty : tokens.colors.textMuted;
  const barColor = active ? tokens.colors.activeSpeaker : inactiveColor;
  const percent = Math.round(effectiveLevel * 100);

  return (
    <View
      style={[styles.container, { height: size }]}
      testID={resolvedTestId}
      accessible
      accessibilityLabel={muted ? labels.muted : active ? labels.speaking : undefined}
      accessibilityValue={{ min: 0, max: 100, now: percent }}
    >
      {heights.map((height, index) => (
        <View
          key={index}
          testID={`${resolvedTestId}-bar-${index}`}
          style={[
            styles.bar,
            {
              width: barWidth,
              height,
              borderRadius: barWidth / 2,
              backgroundColor: barColor,
              opacity: active ? 1 : tone === 'surface' ? 0.35 : 0.85,
            },
          ]}
        />
      ))}
    </View>
  );
}

export const MobileVoiceBars = memo(MobileVoiceBarsInner);
MobileVoiceBars.displayName = 'MobileVoiceBars';

const useStyles = createThemedStyles(() => ({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    flexShrink: 0,
  },
  bar: {
    flexShrink: 0,
  },
}));
