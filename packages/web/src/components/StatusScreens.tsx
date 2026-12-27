import type { ReactNode } from 'react';
import type { MeetingErrorState } from '@scriptechn/meet-client-core';
import { PluginSlot, describeMeetingError } from '@scriptechn/meet-react-core';
import { formatMeetLabel, type MeetLabels } from '../theme.js';
import { formatDuration } from '../utils.js';
import { BrandMark, PoweredBy } from './Brand.js';
import { useMeetLabels } from './MeetUi.js';
import { WebPluginErrorFallback } from './PluginErrorFallback.js';

export function LobbyScreen({
  title,
  roomId,
  onLeave,
}: {
  readonly title?: string;
  readonly roomId: string | null;
  readonly onLeave: () => void;
}): ReactNode {
  const labels = useMeetLabels();
  return (
    <div className="meet-card meet-card--center" data-slot-container="lobby">
      <BrandMark showName />
      <div className="meet-lobby__pulse" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <div role="status">
        <h1 className="meet-title">{title ?? labels.lobbyTitle}</h1>
        <p className="meet-subtitle">
          {formatMeetLabel(labels.lobbySubtitle, {
            room: title ?? roomId ?? labels.lobbyFallbackRoom,
          })}
        </p>
      </div>
      <div className="meet-slot" data-slot="lobby.content">
        <PluginSlot slotId="lobby.content" fallback={WebPluginErrorFallback} />
      </div>
      <button type="button" className="meet-btn meet-btn--subtle" onClick={onLeave}>
        {labels.leaveLobby}
      </button>
    </div>
  );
}

/** Reason codes from the client, and the sentences the meeting server sends for moderator actions. */
const REASON_LABELS: Readonly<Record<string, keyof MeetLabels>> = {
  user_left: 'endedLeft',
  room_closed: 'endedClosed',
  'room closed by moderator': 'endedClosed',
  kicked: 'endedRemoved',
  'kicked by moderator': 'endedRemoved',
  lobby_rejected: 'endedLobbyRejected',
  reconnect_exhausted: 'endedConnectionLost',
  replaced: 'endedReplaced',
  room_full: 'joinRoomFull',
  room_locked: 'joinRoomLocked',
};

/** Why joining failed, when the SDK's error has a label of its own; otherwise the general one. */
export function joinFailureLabel(err: unknown, labels: MeetLabels): string {
  const code = (err as { readonly code?: unknown } | null)?.code;
  const known = typeof code === 'string' ? REASON_LABELS[code.toLowerCase()] : undefined;
  return known ? labels[known] : labels.joinFailed;
}

function describeEnd(
  error: MeetingErrorState | null,
  reason: string | null,
  labels: MeetLabels,
  failedToJoin: boolean,
): string {
  const known = reason ? REASON_LABELS[reason.toLowerCase()] : undefined;
  if (known) return labels[known];
  if (error) {
    return describeMeetingError(
      error,
      failedToJoin ? labels.joinFailed : labels.endedConnectionLost,
    );
  }
  // Custom reasons sent by the host's server are shown as written
  return reason ? reason.replace(/_/g, ' ') : labels.endedLeft;
}

export function PostCallScreen({
  title,
  error,
  reason,
  durationSeconds,
  connected,
  onRejoin,
}: {
  readonly title?: string;
  readonly error: MeetingErrorState | null;
  readonly reason: string | null;
  /** `null` when there is no length to show. */
  readonly durationSeconds: number | null;
  /** Whether the call ever connected. */
  readonly connected: boolean;
  readonly onRejoin?: () => void;
}): ReactNode {
  const labels = useMeetLabels();
  const failedToJoin = error !== null && !connected;
  return (
    <div className="meet-postcall" data-slot-container="postcall">
      <div className="meet-card">
        <BrandMark showName />
        <div>
          <h1 className="meet-title">{failedToJoin ? labels.endedFailedTitle : labels.endedTitle}</h1>
          <p className="meet-subtitle">{describeEnd(error, reason, labels, failedToJoin)}</p>
        </div>
        {(title || durationSeconds !== null) && (
          <dl className="meet-summary">
            {title && (
              <div>
                <dt>{labels.meeting}</dt>
                <dd>{title}</dd>
              </div>
            )}
            {durationSeconds !== null && (
              <div>
                <dt>{labels.duration}</dt>
                <dd data-call-duration={durationSeconds}>{formatDuration(durationSeconds)}</dd>
              </div>
            )}
          </dl>
        )}
        {onRejoin && (
          <button
            type="button"
            className="meet-btn meet-btn--primary"
            data-action="rejoin"
            onClick={onRejoin}
          >
            {labels.rejoin}
          </button>
        )}
      </div>
      <div className="meet-slot" data-slot="postcall">
        <PluginSlot slotId="postcall" fallback={WebPluginErrorFallback} />
      </div>
      <PoweredBy />
    </div>
  );
}
