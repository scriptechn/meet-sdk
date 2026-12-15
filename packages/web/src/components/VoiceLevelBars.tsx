import { memo, useCallback, type CSSProperties, type ReactNode } from 'react';
import { useMeetSelector } from '@scriptechn/meet-react-core';
import { cx } from '../utils.js';
import { useMeetLabels } from './MeetUi.js';

export interface VoiceLevelBarsProps {
  readonly peerId: string;
  readonly muted?: boolean;
  /** Optional active-speaker hint used when live audio level telemetry is zero/absent. */
  readonly isActiveSpeaker?: boolean;
  readonly className?: string;
}

const BAR_WEIGHTS = [0.72, 1.0, 0.8] as const;
const ACTIVE_LEVEL_THRESHOLD = 0.04;

/**
 * Fine-grained selector subscribing ONLY to a single peer's live audio level (`0..1`).
 * Never triggers parent component re-renders on rapid volume ticks.
 */
export function usePeerAudioLevel(peerId: string | undefined): number {
  const selector = useCallback(
    (state: unknown): number => {
      if (!peerId) return 0;
      const raw = (state as { audioLevels?: Readonly<Record<string, number>> }).audioLevels?.[
        peerId
      ];
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
      return Math.min(1, Math.max(0, raw));
    },
    [peerId],
  );
  return useMeetSelector(selector);
}

/**
 * Isolated leaf 3-bar volume equalizer.
 * Subscribes only to its own `peerId` in `audioLevels`, so high-frequency level ticks
 * never re-render `<VideoTile>`, `<video>`, or surrounding participant rows.
 */
export const VoiceLevelBars = memo(function VoiceLevelBars({
  peerId,
  muted = false,
  isActiveSpeaker = false,
  className,
}: VoiceLevelBarsProps): ReactNode {
  const labels = useMeetLabels();
  const level = usePeerAudioLevel(muted ? undefined : peerId);

  if (muted) return null;

  const hasLiveLevel = level >= ACTIVE_LEVEL_THRESHOLD;
  const active = hasLiveLevel || isActiveSpeaker;
  const pulseFallback = isActiveSpeaker && !hasLiveLevel;

  return (
    <span
      className={cx(
        'meet-voice-bars',
        active && 'meet-voice-bars--active',
        pulseFallback && 'meet-voice-bars--pulse',
        className,
      )}
      role={active ? 'img' : undefined}
      aria-label={active ? labels.speaking : undefined}
      aria-hidden={active ? undefined : true}
      data-voice-bars={peerId}
      data-voice-active={active ? 'true' : 'false'}
      data-voice-level={level.toFixed(2)}
    >
      {BAR_WEIGHTS.map((weight, index) => {
        const scale = hasLiveLevel ? Math.min(1, 0.24 + level * weight * 0.86) : 0.24;
        const barStyle: CSSProperties | undefined = pulseFallback
          ? undefined
          : { transform: `scaleY(${scale.toFixed(3)})` };
        return <i key={index} style={barStyle} />;
      })}
    </span>
  );
});
