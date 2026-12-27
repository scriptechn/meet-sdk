import { useRef, useState, type ReactNode } from 'react';
import type { ParticipantSnapshot } from '@scriptechn/meet-protocol';
import {
  useLocalMedia,
  useMeeting,
  useParticipants,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-react-core';
import {
  LockIcon,
  MicIcon,
  MicOffIcon,
  MoreVerticalIcon,
  PhoneOffIcon,
  VideoIcon,
  VideoOffIcon,
} from '../components/Icons.js';
import { formatRole, useMeetUi } from '../components/MeetUi.js';
import { VoiceLevelBars } from '../components/VoiceLevelBars.js';
import { useDismissable } from '../hooks/use-dismissable.js';
import { defaultMeetLabels, formatMeetLabel } from '../theme.js';
import { cx, getInitials } from '../utils.js';

export interface ParticipantsPluginOptions {
  /** Override panel ID (default: `'participants'`). */
  readonly panelId?: string;
  /** Override panel title (default: the `participants` label). */
  readonly title?: string;
  /** Override toolbar label (default: the `people` label). */
  readonly toolbarLabel?: string;
  /** Override initial panel width (default: `340`). */
  readonly width?: number | string;
  /** Toolbar item sort order (default: `20`). */
  readonly order?: number;
}

function Identity({
  peer,
  name,
  speaking = false,
  status,
}: {
  readonly peer: ParticipantSnapshot;
  readonly name: string;
  readonly speaking?: boolean;
  readonly status?: string;
}): ReactNode {
  const { roleLabels } = useMeetUi();
  return (
    <div className="meet-person__identity">
      {peer.avatarUrl ? (
        <img src={peer.avatarUrl} alt="" className="meet-avatar" />
      ) : (
        <span className={cx('meet-avatar', speaking && 'meet-avatar--speaking')} aria-hidden="true">
          {getInitials(peer.displayName)}
        </span>
      )}
      <span className="meet-person__text">
        <bdi className="meet-person__name">{name}</bdi>
        {peer.role && <span className="meet-chip">{formatRole(peer.role, roleLabels)}</span>}
        {status && <span className="meet-person__status">{status}</span>}
      </span>
    </div>
  );
}

/**
 * Built-in Participants & Moderation plugin:
 * - Participant roster with role badges and active speaker indicator
 * - Lobby waiting room with Admit / Decline controls (gated by `room:lobby`)
 * - Moderator mute / stop video / remove menu (gated by `room:moderate`)
 * - Room lock toggle (gated by `room:lock`)
 */
export function createParticipantsPlugin(options: ParticipantsPluginOptions = {}): MeetingPlugin {
  const panelId = options.panelId ?? 'participants';
  const title = options.title ?? defaultMeetLabels.participants;
  const toolbarLabel = options.toolbarLabel ?? defaultMeetLabels.people;
  const width = options.width ?? 340;
  const order = options.order ?? 20;

  function ParticipantsPanel({ ctx }: PluginComponentProps): ReactNode {
    const { labels } = useMeetUi();
    const { locked, lock, unlock } = useMeeting();
    const { micMuted, camOff } = useLocalMedia();
    const {
      me,
      participants,
      lobbyPeers,
      activeSpeakerPeerId,
      remoteStreamsByPeer,
      admitLobbyPeer,
      rejectLobbyPeer,
      mutePeer,
      stopPeerVideo,
      kickPeer,
    } = useParticipants();

    const [busyKey, setBusyKey] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [menuPeerId, setMenuPeerId] = useState<string | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);
    useDismissable(panelRef, menuPeerId, () => setMenuPeerId(null));

    const permissions = me?.permissions ?? ctx.state.me?.permissions ?? [];
    const canLobby = permissions.includes('room:lobby');
    const canModerate = permissions.includes('room:moderate');
    const canLock = permissions.includes('room:lock');

    const runAction = async (key: string, fn: () => Promise<void>) => {
      setBusyKey(key);
      setActionError(null);
      setMenuPeerId(null);
      try {
        await fn();
      } catch {
        setActionError(labels.actionFailed);
      } finally {
        setBusyKey(null);
      }
    };

    const mediaState = (peer: ParticipantSnapshot) => {
      if (peer.peerId === me?.peerId) return { micOff: micMuted, videoOff: camOff };
      const { audio, video } = remoteStreamsByPeer[peer.peerId] ?? {};
      return {
        micOff: !audio || audio.paused || audio.producerPaused,
        videoOff: !video || video.paused || video.producerPaused,
      };
    };

    return (
      <div ref={panelRef} className="meet-participants" data-participants-panel="true">
        {actionError && (
          <div className="meet-inline-error" role="alert">
            {actionError}
          </div>
        )}

        {canLobby && lobbyPeers.length > 0 && (
          <section className="meet-lobby-list" aria-label={labels.waitingRoom}>
            <h3 className="meet-section-title">
              {labels.waitingRoom}
              <span className="meet-badge">{lobbyPeers.length}</span>
            </h3>
            <ul className="meet-person-list">
              {lobbyPeers.map((peer) => (
                <li
                  key={peer.peerId}
                  className={cx('meet-person', peer.away && 'meet-person--away')}
                  data-lobby-peer-id={peer.peerId}
                  data-away={peer.away ? 'true' : undefined}
                >
                  <Identity
                    peer={peer}
                    name={peer.displayName}
                    status={peer.away ? labels.reconnecting : undefined}
                  />
                  <div className="meet-person__actions">
                    <button
                      type="button"
                      className="meet-btn meet-btn--subtle meet-btn--sm"
                      disabled={busyKey !== null}
                      data-action="lobby-reject"
                      onClick={() =>
                        void runAction(`reject:${peer.peerId}`, () => rejectLobbyPeer(peer.peerId))
                      }
                    >
                      {labels.decline}
                    </button>
                    <button
                      type="button"
                      className="meet-btn meet-btn--primary meet-btn--sm"
                      disabled={busyKey !== null || peer.away === true}
                      data-action="lobby-admit"
                      onClick={() =>
                        void runAction(`admit:${peer.peerId}`, () => admitLobbyPeer(peer.peerId))
                      }
                    >
                      {labels.admit}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section aria-label={labels.inCall}>
          <h3 className="meet-section-title">
            {labels.inCall}
            <span className="meet-badge meet-badge--muted">{participants.length}</span>
          </h3>
          <ul className="meet-person-list">
            {participants.map((peer) => {
              const isMe = peer.peerId === me?.peerId;
              const { micOff, videoOff } = mediaState(peer);
              const menuOpen = menuPeerId === peer.peerId;
              return (
                <li
                  key={peer.peerId}
                  className="meet-person"
                  data-participant-peer-id={peer.peerId}
                >
                  <Identity
                    peer={peer}
                    name={
                      isMe
                        ? formatMeetLabel(labels.nameWithYou, { name: peer.displayName })
                        : peer.displayName
                    }
                    speaking={peer.peerId === activeSpeakerPeerId}
                  />
                  <div className="meet-person__media">
                    {!micOff && (
                      <VoiceLevelBars
                        peerId={peer.peerId}
                        muted={micOff}
                        isActiveSpeaker={peer.peerId === activeSpeakerPeerId}
                      />
                    )}
                    {micOff ? (
                      <MicOffIcon size={16} title={labels.microphoneMuted} className="meet-is-off" />
                    ) : (
                      <MicIcon size={16} />
                    )}
                    {videoOff ? (
                      <VideoOffIcon size={16} title={labels.cameraOff} className="meet-is-off" />
                    ) : (
                      <VideoIcon size={16} />
                    )}
                  </div>

                  {canModerate && !isMe && (
                    <div className="meet-person__menu" data-moderator-controls={peer.peerId}>
                      <button
                        type="button"
                        className="meet-icon-btn"
                        aria-label={formatMeetLabel(labels.moderate, { name: peer.displayName })}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        data-popover-trigger
                        onClick={() => setMenuPeerId(menuOpen ? null : peer.peerId)}
                      >
                        <MoreVerticalIcon size={18} />
                      </button>
                      <div
                        className="meet-popover meet-popover--below"
                        role="menu"
                        hidden={!menuOpen}
                        data-popover={menuOpen ? 'moderate' : undefined}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          className="meet-menu-item"
                          disabled={busyKey !== null || micOff}
                          data-action="moderate-mute"
                          onClick={() =>
                            void runAction(`mute:${peer.peerId}`, () => mutePeer(peer.peerId))
                          }
                        >
                          <span className="meet-menu-item__icon">
                            <MicOffIcon size={18} />
                          </span>
                          <span className="meet-menu-item__label">{labels.mutePeer}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="meet-menu-item"
                          disabled={busyKey !== null || videoOff}
                          data-action="moderate-stop-video"
                          onClick={() =>
                            void runAction(`video:${peer.peerId}`, () => stopPeerVideo(peer.peerId))
                          }
                        >
                          <span className="meet-menu-item__icon">
                            <VideoOffIcon size={18} />
                          </span>
                          <span className="meet-menu-item__label">{labels.stopPeerVideo}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="meet-menu-item meet-menu-item--danger"
                          disabled={busyKey !== null}
                          data-action="moderate-kick"
                          onClick={() =>
                            void runAction(`kick:${peer.peerId}`, () => kickPeer(peer.peerId))
                          }
                        >
                          <span className="meet-menu-item__icon">
                            <PhoneOffIcon size={18} />
                          </span>
                          <span className="meet-menu-item__label">{labels.removePeer}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        {canLock && (
          <div className="meet-room-lock">
            <LockIcon size={18} />
            <div className="meet-room-lock__text">
              <strong>{locked ? labels.roomLocked : labels.roomOpen}</strong>
              <span>{locked ? labels.roomLockedHint : labels.roomOpenHint}</span>
            </div>
            <button
              type="button"
              className="meet-btn meet-btn--subtle meet-btn--sm"
              disabled={busyKey === 'room-lock'}
              data-action="toggle-room-lock"
              onClick={() => void runAction('room-lock', () => (locked ? unlock() : lock()))}
            >
              {locked ? labels.unlock : labels.lock}
            </button>
          </div>
        )}
      </div>
    );
  }

  return {
    id: 'builtin:participants',
    panels: [
      {
        id: panelId,
        title,
        icon: 'users',
        width,
        keepMounted: false,
        order,
        component: ParticipantsPanel,
      },
    ],
    toolbar: [
      {
        id: panelId,
        label: toolbarLabel,
        icon: 'users',
        placement: 'primary',
        order,
        active: (ctx) => ctx.commands.activePanelId === panelId,
        badge: (ctx) => {
          const canLobby = Boolean(ctx.state.me?.permissions.includes('room:lobby'));
          const lobbyCount = canLobby ? Object.keys(ctx.state.lobbyPeers).length : 0;
          if (lobbyCount > 0) {
            return `+${lobbyCount}`;
          }
          const count = Object.keys(ctx.state.participants).length;
          return count > 0 ? count : null;
        },
        onPress: (ctx) => ctx.commands.togglePanel(panelId),
      },
    ],
  };
}
