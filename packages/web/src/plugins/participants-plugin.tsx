import { useState, type ReactNode } from 'react';
import {
  useMeeting,
  useParticipants,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-react-core';

export interface ParticipantsPluginOptions {
  /** Override panel ID (default: `'participants'`). */
  readonly panelId?: string;
  /** Override panel title (default: `'Participants'`). */
  readonly title?: string;
  /** Override toolbar label (default: `'People'`). */
  readonly toolbarLabel?: string;
  /** Override initial panel width (default: `340`). */
  readonly width?: number | string;
  /** Toolbar item sort order (default: `20`). */
  readonly order?: number;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

/**
 * Built-in Participants & Moderation plugin:
 * - Participant roster with role badges and active speaker indicator
 * - Lobby waiting room with Admit / Reject controls (gated by `room:lobby`)
 * - Moderator Mute / Stop Video / Kick controls (gated by `room:moderate`)
 * - Room lock toggle (gated by `room:lock`)
 */
export function createParticipantsPlugin(options: ParticipantsPluginOptions = {}): MeetingPlugin {
  const panelId = options.panelId ?? 'participants';
  const title = options.title ?? 'Participants';
  const toolbarLabel = options.toolbarLabel ?? 'People';
  const width = options.width ?? 340;
  const order = options.order ?? 20;

  function ParticipantsPanel({ ctx }: PluginComponentProps): ReactNode {
    const { locked, lock, unlock } = useMeeting();
    const {
      me,
      participants,
      lobbyPeers,
      activeSpeakerPeerId,
      admitLobbyPeer,
      rejectLobbyPeer,
      mutePeer,
      stopPeerVideo,
      kickPeer,
    } = useParticipants();

    const [busyKey, setBusyKey] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);

    const permissions = me?.permissions ?? ctx.state.me?.permissions ?? [];
    const canLobby = permissions.includes('room:lobby');
    const canModerate = permissions.includes('room:moderate');
    const canLock = permissions.includes('room:lock');

    const runAction = async (key: string, fn: () => Promise<void>) => {
      setBusyKey(key);
      setActionError(null);
      try {
        await fn();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Action failed');
      } finally {
        setBusyKey(null);
      }
    };

    return (
      <div className="meet-participants" data-participants-panel="true">
        {canLock && (
          <div className="meet-participants__lock-bar">
            <div className="meet-participants__lock-info">
              <span className="meet-participants__lock-label">
                {locked ? 'Room is locked' : 'Room is open'}
              </span>
              <span className="meet-participants__lock-hint">
                {locked ? 'New guests wait in lobby' : 'Authorized guests can join directly'}
              </span>
            </div>
            <button
              type="button"
              className={`meet-btn meet-btn--sm ${locked ? 'meet-btn--primary' : 'meet-btn--subtle'}`}
              disabled={busyKey === 'room-lock'}
              data-action="toggle-room-lock"
              onClick={() =>
                void runAction('room-lock', () => (locked ? unlock() : lock()))
              }
            >
              {locked ? 'Unlock' : 'Lock'}
            </button>
          </div>
        )}

        {actionError && (
          <div className="meet-inline-error" role="alert">
            {actionError}
          </div>
        )}

        {canLobby && lobbyPeers.length > 0 && (
          <section className="meet-participants__section" aria-label="Waiting in lobby">
            <div className="meet-participants__section-header">
              <span>Waiting Room</span>
              <span className="meet-pill meet-pill--warning">{lobbyPeers.length}</span>
            </div>
            <ul className="meet-participants__list">
              {lobbyPeers.map((peer) => (
                <li
                  key={peer.peerId}
                  className="meet-participants__item"
                  data-lobby-peer-id={peer.peerId}
                >
                  <div className="meet-participants__identity">
                    <div className="meet-participants__avatar" aria-hidden="true">
                      {getInitials(peer.displayName)}
                    </div>
                    <div className="meet-participants__text">
                      <span className="meet-participants__name">{peer.displayName}</span>
                      {peer.role && <span className="meet-chip">{peer.role}</span>}
                    </div>
                  </div>
                  <div className="meet-participants__actions">
                    <button
                      type="button"
                      className="meet-btn meet-btn--primary meet-btn--xs"
                      disabled={busyKey === `admit:${peer.peerId}`}
                      data-action="lobby-admit"
                      onClick={() =>
                        void runAction(`admit:${peer.peerId}`, () => admitLobbyPeer(peer.peerId))
                      }
                    >
                      Admit
                    </button>
                    <button
                      type="button"
                      className="meet-btn meet-btn--danger meet-btn--xs"
                      disabled={busyKey === `reject:${peer.peerId}`}
                      data-action="lobby-reject"
                      onClick={() =>
                        void runAction(`reject:${peer.peerId}`, () => rejectLobbyPeer(peer.peerId))
                      }
                    >
                      Reject
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="meet-participants__section" aria-label="In this call">
          <div className="meet-participants__section-header">
            <span>In Call</span>
            <span className="meet-pill meet-pill--muted">{participants.length}</span>
          </div>
          <ul className="meet-participants__list">
            {participants.map((peer) => {
              const isMe = peer.peerId === me?.peerId;
              const isSpeaking = peer.peerId === activeSpeakerPeerId;
              return (
                <li
                  key={peer.peerId}
                  className={`meet-participants__item ${isSpeaking ? 'meet-participants__item--speaking' : ''}`}
                  data-participant-peer-id={peer.peerId}
                >
                  <div className="meet-participants__identity">
                    <div className="meet-participants__avatar" aria-hidden="true">
                      {getInitials(peer.displayName)}
                    </div>
                    <div className="meet-participants__text">
                      <span className="meet-participants__name">
                        {peer.displayName}
                        {isMe ? ' (You)' : ''}
                      </span>
                      <div className="meet-participants__tags">
                        {peer.role && <span className="meet-chip">{peer.role}</span>}
                        {isSpeaking && <span className="meet-chip meet-chip--success">Speaking</span>}
                      </div>
                    </div>
                  </div>

                  {canModerate && !isMe && (
                    <div className="meet-participants__actions" data-moderator-controls={peer.peerId}>
                      <button
                        type="button"
                        className="meet-btn meet-btn--subtle meet-btn--xs"
                        disabled={busyKey === `mute:${peer.peerId}`}
                        data-action="moderate-mute"
                        onClick={() =>
                          void runAction(`mute:${peer.peerId}`, () => mutePeer(peer.peerId))
                        }
                      >
                        Mute
                      </button>
                      <button
                        type="button"
                        className="meet-btn meet-btn--subtle meet-btn--xs"
                        disabled={busyKey === `stop-video:${peer.peerId}`}
                        data-action="moderate-stop-video"
                        onClick={() =>
                          void runAction(`stop-video:${peer.peerId}`, () =>
                            stopPeerVideo(peer.peerId),
                          )
                        }
                      >
                        Stop Video
                      </button>
                      <button
                        type="button"
                        className="meet-btn meet-btn--danger meet-btn--xs"
                        disabled={busyKey === `kick:${peer.peerId}`}
                        data-action="moderate-kick"
                        onClick={() =>
                          void runAction(`kick:${peer.peerId}`, () => kickPeer(peer.peerId))
                        }
                      >
                        Kick
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    );
  }

  return {
    id: 'builtin:participants',
    panels: [
      {
        id: panelId,
        title,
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
