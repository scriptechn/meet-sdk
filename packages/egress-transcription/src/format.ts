import type { TranscriptSegment } from '@scriptechn/meet-protocol';

/**
 * Formats milliseconds as `HH:MM:SS` (e.g. 72000 -> "00:01:12").
 */
export function formatTimestampMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map((n) => String(n).padStart(2, '0')).join(':');
}

/**
 * Formats chronologically sorted segments into readable multi-speaker transcript lines:
 * `[00:01:12] Dr. Sarah (doctor): How are you feeling today?`
 */
export function formatTranscriptFullText(segments: readonly TranscriptSegment[]): string {
  return segments
    .map((seg) => {
      const ts = formatTimestampMs(seg.startMs);
      const speaker = seg.role ? `${seg.displayName} (${seg.role})` : seg.displayName;
      return `[${ts}] ${speaker}: ${seg.text}`;
    })
    .join('\n');
}
