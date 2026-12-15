import { useState, type ReactNode } from 'react';
import type {
  MeetingPlugin,
  PluginComponentProps,
  ToolbarPlacement,
} from '@scriptechn/meet-react-core';
import {
  Pressable,
  ScrollView,
  Text,
  View,
  createStyleSheet,
} from '../rn-primitives.js';

export interface MobileParticipantsPluginOptions {
  readonly id?: string;
  readonly panelId?: string;
  readonly title?: string;
  readonly placement?: ToolbarPlacement;
  readonly toolbarOrder?: number;
  readonly panelOrder?: number;
  /** Show a top banner alerting moderators when lobby peers await admission (default: true). */
  readonly showLobbyBanner?: boolean;
}

/**
 * Built-in mobile Participants, Waiting Lobby, and Moderator Controls plugin.
 *
 * Strictly capability-driven via `ctx.state.me?.permissions`:
 * - `room:lobby` -> Waiting lobby admit / reject + waiting room alert banner
 * - `room:lock` -> Lock / Unlock room toggle
 * - `room:moderate` -> Mute mic, stop camera, kick remote participant
 * - `room:close` -> Close room for all participants
 */
export function createMobileParticipantsPlugin(
  options: MobileParticipantsPluginOptions = {},
): MeetingPlugin {
  const pluginId = options.id ?? 'meet.mobile.participants';
  const panelId = options.panelId ?? 'participants';
  const title = options.title ?? 'Participants';
  const placement: ToolbarPlacement = options.placement ?? 'overflow';
  const toolbarOrder = options.toolbarOrder ?? 20;
  const panelOrder = options.panelOrder ?? 20;
  const showLobbyBanner = options.showLobbyBanner ?? true;

  function LobbyWaitingBanner({ ctx }: PluginComponentProps): ReactNode {
    const lobbyPeers = Object.values(ctx.state.lobbyPeers);
    if (lobbyPeers.length === 0) {
      return null;
    }

    return (
      <View style={styles.lobbyBanner} testID="mobile-lobby-waiting-banner">
        <Text style={styles.lobbyBannerText}>
          {lobbyPeers.length === 1
            ? `${lobbyPeers[0]!.displayName} is waiting in the lobby`
            : `${lobbyPeers.length} participants are waiting in the lobby`}
        </Text>
        <Pressable
          onPress={() => ctx.commands.openPanel(panelId)}
          style={styles.lobbyBannerBtn}
          testID="mobile-lobby-banner-review-btn"
        >
          <Text style={styles.lobbyBannerBtnText}>Review</Text>
        </Pressable>
      </View>
    );
  }

  function MobileParticipantsPanel({ ctx }: PluginComponentProps): ReactNode {
    const [busyKey, setBusyKey] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);

    const me = ctx.state.me;
    const permissions = me?.permissions ?? [];
    const canManageLobby = permissions.includes('room:lobby');
    const canLockRoom = permissions.includes('room:lock');
    const canModerate = permissions.includes('room:moderate');
    const canCloseRoom = permissions.includes('room:close');

    const participants = Object.values(ctx.state.participants).sort(
      (a, b) => a.joinedAt - b.joinedAt,
    );
    const lobbyPeers = Object.values(ctx.state.lobbyPeers).sort(
      (a, b) => a.joinedAt - b.joinedAt,
    );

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
      <View style={styles.container} testID="mobile-participants-panel">
        {actionError && (
          <View style={styles.errorBanner} testID="mobile-participants-error">
            <Text style={styles.errorText}>{actionError}</Text>
          </View>
        )}

        {/* Room Lock / Close moderator header */}
        {(canLockRoom || canCloseRoom) && (
          <View style={styles.roomActionsRow}>
            {canLockRoom && (
              <Pressable
                disabled={busyKey !== null}
                onPress={() => {
                  void runAction('lock', () =>
                    ctx.state.locked ? ctx.commands.unlockRoom() : ctx.commands.lockRoom(),
                  );
                }}
                testID="mobile-participants-lock-btn"
                style={[styles.roomActionBtn, ctx.state.locked && styles.roomActionBtnActive]}
              >
                <Text style={styles.roomActionText}>
                  {ctx.state.locked ? 'Unlock Room' : 'Lock Room'}
                </Text>
              </Pressable>
            )}
            {canCloseRoom && (
              <Pressable
                disabled={busyKey !== null}
                onPress={() => {
                  void runAction('close-room', () => ctx.commands.closeRoom());
                }}
                testID="mobile-participants-close-room-btn"
                style={styles.closeRoomBtn}
              >
                <Text style={styles.closeRoomText}>End Room for All</Text>
              </Pressable>
            )}
          </View>
        )}

        <ScrollView style={styles.scrollArea} contentContainerStyle={styles.scrollContent}>
          {/* Waiting Lobby section */}
          {canManageLobby && lobbyPeers.length > 0 && (
            <View style={styles.section} testID="mobile-participants-lobby-section">
              <Text style={styles.sectionHeader}>WAITING IN LOBBY ({lobbyPeers.length})</Text>
              {lobbyPeers.map((peer) => (
                <View
                  key={peer.peerId}
                  testID={`mobile-lobby-peer-${peer.peerId}`}
                  style={styles.peerRow}
                >
                  <View style={styles.peerMeta}>
                    <Text style={styles.peerName}>{peer.displayName}</Text>
                    {peer.role ? <Text style={styles.peerRole}>{peer.role}</Text> : null}
                  </View>
                  <View style={styles.actionGroup}>
                    <Pressable
                      disabled={busyKey !== null}
                      onPress={() => {
                        void runAction(`admit:${peer.peerId}`, () =>
                          ctx.commands.admitLobbyPeer(peer.peerId),
                        );
                      }}
                      testID={`mobile-lobby-admit-${peer.peerId}`}
                      style={styles.admitBtn}
                    >
                      <Text style={styles.admitBtnText}>Admit</Text>
                    </Pressable>
                    <Pressable
                      disabled={busyKey !== null}
                      onPress={() => {
                        void runAction(`reject:${peer.peerId}`, () =>
                          ctx.commands.rejectLobbyPeer(peer.peerId),
                        );
                      }}
                      testID={`mobile-lobby-reject-${peer.peerId}`}
                      style={styles.rejectBtn}
                    >
                      <Text style={styles.rejectBtnText}>Decline</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          )}

          {/* Active Participants */}
          <View style={styles.section}>
            <Text style={styles.sectionHeader}>IN CALL ({participants.length})</Text>
            {participants.map((peer) => {
              const isMe = peer.peerId === me?.peerId;
              const isSpeaker = ctx.state.activeSpeakerPeerId === peer.peerId;
              return (
                <View
                  key={peer.peerId}
                  testID={`mobile-participant-${peer.peerId}`}
                  style={[styles.peerRow, isSpeaker && styles.peerRowSpeaking]}
                >
                  <View style={styles.peerMeta}>
                    <Text style={styles.peerName}>
                      {peer.displayName}
                      {isMe ? ' (You)' : ''}
                    </Text>
                    <Text style={styles.peerRole}>
                      {[peer.role, isSpeaker ? 'Speaking' : null].filter(Boolean).join(' • ') ||
                        'Participant'}
                    </Text>
                  </View>

                  {canModerate && !isMe && (
                    <View
                      style={styles.actionGroup}
                      testID={`mobile-moderator-controls-${peer.peerId}`}
                    >
                      <Pressable
                        disabled={busyKey !== null}
                        onPress={() => {
                          void runAction(`mute:${peer.peerId}`, () =>
                            ctx.commands.mutePeer(peer.peerId),
                          );
                        }}
                        testID={`mobile-mod-mute-${peer.peerId}`}
                        style={styles.modBtn}
                      >
                        <Text style={styles.modBtnText}>Mute</Text>
                      </Pressable>
                      <Pressable
                        disabled={busyKey !== null}
                        onPress={() => {
                          void runAction(`video:${peer.peerId}`, () =>
                            ctx.commands.stopPeerVideo(peer.peerId),
                          );
                        }}
                        testID={`mobile-mod-stop-video-${peer.peerId}`}
                        style={styles.modBtn}
                      >
                        <Text style={styles.modBtnText}>Cam Off</Text>
                      </Pressable>
                      <Pressable
                        disabled={busyKey !== null}
                        onPress={() => {
                          void runAction(`kick:${peer.peerId}`, () =>
                            ctx.commands.kickPeer(peer.peerId),
                          );
                        }}
                        testID={`mobile-mod-kick-${peer.peerId}`}
                        style={styles.kickBtn}
                      >
                        <Text style={styles.kickBtnText}>Kick</Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        </ScrollView>
      </View>
    );
  }

  return {
    id: pluginId,
    panels: [
      {
        id: panelId,
        title,
        order: panelOrder,
        keepMounted: false,
        component: MobileParticipantsPanel,
        badge: (ctx) => {
          const count = Object.keys(ctx.state.participants).length;
          const lobby = Object.keys(ctx.state.lobbyPeers).length;
          const canLobby = Boolean(ctx.state.me?.permissions.includes('room:lobby'));
          if (canLobby && lobby > 0) {
            return `${count} (+${lobby})`;
          }
          return count > 0 ? count : null;
        },
      },
    ],
    toolbar: [
      {
        id: `${panelId}-toggle`,
        label: title,
        placement,
        order: toolbarOrder,
        active: (ctx) => ctx.commands.activePanelId === panelId,
        badge: (ctx) => {
          const lobby = Object.keys(ctx.state.lobbyPeers).length;
          const canLobby = Boolean(ctx.state.me?.permissions.includes('room:lobby'));
          if (canLobby && lobby > 0) {
            return `+${lobby}`;
          }
          return Object.keys(ctx.state.participants).length || null;
        },
        onPress: (ctx) => {
          ctx.commands.togglePanel(panelId);
        },
      },
    ],
    ...(showLobbyBanner
      ? {
          slots: {
            'banner.top': [
              {
                id: 'lobby-waiting-banner',
                order: 20,
                component: LobbyWaitingBanner,
                visible: (ctx) =>
                  Boolean(ctx.state.me?.permissions.includes('room:lobby')) &&
                  Object.keys(ctx.state.lobbyPeers).length > 0,
              },
            ],
          },
        }
      : {}),
  };
}

const styles = createStyleSheet({
  container: {
    flex: 1,
    gap: 10,
  },
  errorBanner: {
    backgroundColor: '#450a0a',
    borderRadius: 8,
    padding: 8,
  },
  errorText: {
    color: '#fecaca',
    fontSize: 12,
  },
  lobbyBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#1e3a5f',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 10,
  },
  lobbyBannerText: {
    color: '#e0f2fe',
    fontSize: 12,
    fontWeight: '600',
    flex: 1,
  },
  lobbyBannerBtn: {
    backgroundColor: '#0284c7',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  lobbyBannerBtnText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700',
  },
  roomActionsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  roomActionBtn: {
    flex: 1,
    backgroundColor: '#1e293b',
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#334155',
  },
  roomActionBtnActive: {
    borderColor: '#f59e0b',
    backgroundColor: '#451a03',
  },
  roomActionText: {
    color: '#f8fafc',
    fontSize: 12,
    fontWeight: '700',
  },
  closeRoomBtn: {
    backgroundColor: '#7f1d1d',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    alignItems: 'center',
  },
  closeRoomText: {
    color: '#fecaca',
    fontSize: 12,
    fontWeight: '700',
  },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    gap: 16,
  },
  section: {
    gap: 8,
  },
  sectionHeader: {
    color: '#94a3b8',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.7,
  },
  peerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#1e293b',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  peerRowSpeaking: {
    borderColor: '#38bdf8',
  },
  peerMeta: {
    flex: 1,
  },
  peerName: {
    color: '#f8fafc',
    fontSize: 14,
    fontWeight: '600',
  },
  peerRole: {
    color: '#94a3b8',
    fontSize: 11,
    marginTop: 2,
  },
  actionGroup: {
    flexDirection: 'row',
    gap: 6,
  },
  admitBtn: {
    backgroundColor: '#15803d',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  admitBtnText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700',
  },
  rejectBtn: {
    backgroundColor: '#7f1d1d',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  rejectBtnText: {
    color: '#fecaca',
    fontSize: 12,
    fontWeight: '700',
  },
  modBtn: {
    backgroundColor: '#334155',
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  modBtnText: {
    color: '#f8fafc',
    fontSize: 11,
    fontWeight: '600',
  },
  kickBtn: {
    backgroundColor: '#7f1d1d',
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  kickBtnText: {
    color: '#fecaca',
    fontSize: 11,
    fontWeight: '700',
  },
});
