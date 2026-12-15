import { useEffect, useState } from 'react';
import type { MeetClient, MeetingConnectionState } from '@scriptechn/meet-client-core';

export interface CallClock {
  readonly startedAt: number;
  readonly endedAt: number | null;
}

// Keyed by client so the timer survives the meeting screen unmounting (e.g. minimised calls).
const clocks = new WeakMap<MeetClient, CallClock>();

const IN_CALL: ReadonlySet<MeetingConnectionState> = new Set(['connected', 'held', 'reconnecting']);

function advance(
  clock: CallClock | null,
  state: MeetingConnectionState,
  now: number,
): CallClock | null {
  if (IN_CALL.has(state)) {
    return clock && clock.endedAt === null ? clock : { startedAt: now, endedAt: null };
  }
  if (state === 'ended') {
    return clock && clock.endedAt === null ? { ...clock, endedAt: now } : clock;
  }
  // Preparing a new call: forget the previous one so its duration can't leak into this summary.
  return null;
}

/** Tracks when the current call connected and ended. */
export function useCallClock(
  client: MeetClient,
  connectionState: MeetingConnectionState,
): CallClock | null {
  const [clock, setClock] = useState<CallClock | null>(() => clocks.get(client) ?? null);
  useEffect(() => {
    const next = advance(clocks.get(client) ?? null, connectionState, Date.now());
    if (next) clocks.set(client, next);
    else clocks.delete(client);
    setClock(next);
  }, [client, connectionState]);
  return clock;
}

/** `MM:SS`, or `H:MM:SS` from one hour. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const tail = `${pad(minutes)}:${pad(total % 60)}`;
  return hours > 0 ? `${hours}:${tail}` : tail;
}
