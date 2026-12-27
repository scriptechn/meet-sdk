import { useState, type ReactNode } from 'react';
import type { ParticipantSnapshot } from '@scriptechn/meet-protocol';
import {
  useLocalMedia,
  useMeeting,
  useParticipants,
  type MeetingPlugin,
  type MeetingPluginContext,
  type PanelDef,
  type PluginComponentProps,
  type ToolbarItemDef,
  type ToolbarPlacement,
} from '@scriptechn/meet-react-core';
import type { LocalizedByLabel } from '../components/MobilePanelSheet.js';
import { MobileVoiceBars } from '../components/MobileVoiceBars.js';
import { MeetIcon } from '../icons.js';
import { ScrollView, Text, View } from '../rn-primitives.js';
import { DEFAULT_MOBILE_MEET_LABELS, createThemedStyles, useMobileMeetTheme } from '../theme.js';
import {
  ActionButton,
  Avatar,
  ControlButton,
  EndForAllConfirmation,
  Notice,
  useAsyncAction,
} from '../ui.js';

export interface MobileParticipantsPluginOptions {
  readonly id?: string;
  readonly panelId?: string;
  /** Fixed title. Omit it to follow `labels.participantsTitle` from the active theme. */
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
 * Strictly capability-driven via the local participant's permissions:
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
  const title = options.title ?? DEFAULT_MOBILE_MEET_LABELS.participantsTitle;
  const labelKey = options.title === undefined ? 'participantsTitle' : undefined;
  const placement: ToolbarPlacement = options.placement ?? 'overflow';
  const toolbarOrder = options.toolbarOrder ?? 20;
  const panelOrder = options.panelOrder ?? 20;
  const showLobbyBanner = options.showLobbyBanner ?? true;

  /** People waiting, for those who can admit them. A headcount isn't something to act on. */
  const countWaiting = (ctx: MeetingPluginContext): number | null => {
    if (!ctx.state.me?.permissions.includes('room:lobby')) return null;
    return Object.keys(ctx.state.lobbyPeers).length || null;
  };

  function LobbyWaitingBanner({ ctx }: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const { tokens, labels } = useMobileMeetTheme();
    const { lobbyPeers } = useParticipants();
    const first = lobbyPeers[0];
    if (!first) return null;

    return (
      <View
        style={styles.lobbyBanner}
        testID="mobile-lobby-waiting-banner"
        accessibilityLiveRegion="polite"
      >
        <MeetIcon name="people" size={20} color={tokens.colors.accentText} />
        <Text style={styles.lobbyBannerText} numberOfLines={2}>
          {lobbyPeers.length === 1
            ? labels.lobbyOneWaiting(first.displayName)
            : labels.lobbyManyWaiting(lobbyPeers.length)}
        </Text>
        <ActionButton
          compact
          label={labels.review}
          onPress={() => ctx.commands.openPanel(panelId)}
          testID="mobile-lobby-banner-review-btn"
        />
      </View>
    );
  }

  function PersonRow({
    peer,
    name,
    detail,
    speaking = false,
    showVoiceBars = false,
    isAudioMuted = false,
    testID,
    children,
  }: {
    readonly peer: ParticipantSnapshot;
    readonly name: string;
    readonly detail: string;
    readonly speaking?: boolean;
    readonly showVoiceBars?: boolean;
    readonly isAudioMuted?: boolean;
    readonly testID: string;
    readonly children?: ReactNode;
  }): ReactNode {
    const styles = useStyles();
    return (
      <View testID={testID} style={styles.person}>
        <View style={[styles.avatarRing, speaking && styles.avatarRingSpeaking]}>
          <Avatar name={peer.displayName} size={40} />
        </View>
        <View style={styles.personInfo}>
          <View style={styles.personNameRow}>
            <Text style={styles.personName} numberOfLines={1}>
              {name}
            </Text>
            {showVoiceBars && (
              <MobileVoiceBars
                peerId={peer.peerId}
                muted={isAudioMuted}
                tone="surface"
                size={13}
                testID={`mobile-participant-voice-bars-${peer.peerId}`}
              />
            )}
          </View>
          <Text
            style={[styles.personDetail, speaking && styles.personDetailSpeaking]}
            numberOfLines={1}
          >
            {detail}
          </Text>
        </View>
        {children}
      </View>
    );
  }

  function MobileParticipantsPanel({ ctx }: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const { labels } = useMobileMeetTheme();
    const { pending, error, run } = useAsyncAction();
    const [confirmingEnd, setConfirmingEnd] = useState(false);

    const { me, participants, lobbyPeers, activeSpeakerPeerId, remoteStreamsByPeer } =
      useParticipants();
    const { micMuted } = useLocalMedia();
    const { locked } = useMeeting();
    const permissions = me?.permissions ?? [];
    const canManageLobby = permissions.includes('room:lobby');
    const canLockRoom = permissions.includes('room:lock');
    const canModerate = permissions.includes('room:moderate');
    const canCloseRoom = permissions.includes('room:close');

    const busy = pending !== null;
    const act = (key: string, action: () => Promise<void>) => () => {
      void run(key, labels.actionFailed, action);
    };
    const roleOf = (peer: ParticipantSnapshot) =>
      peer.role ? labels.roleName(peer.role) : labels.participantFallbackRole;

    return (
      <View style={styles.container} testID="mobile-participants-panel">
        {error && (
          <Notice tone="danger" testID="mobile-participants-error">
            {error}
          </Notice>
        )}

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          {canManageLobby && lobbyPeers.length > 0 && (
            <View testID="mobile-participants-lobby-section">
              <Text style={styles.sectionTitle}>{labels.inLobby(lobbyPeers.length)}</Text>
              {lobbyPeers.map((peer) => (
                <PersonRow
                  key={peer.peerId}
                  peer={peer}
                  name={peer.displayName}
                  detail={peer.away ? labels.reconnecting : roleOf(peer)}
                  testID={`mobile-lobby-peer-${peer.peerId}`}
                >
                  <View style={styles.actions}>
                    <ActionButton
                      compact
                      tone="secondary"
                      label={labels.decline}
                      accessibilityLabel={`${labels.decline}, ${peer.displayName}`}
                      disabled={busy}
                      onPress={act(`reject:${peer.peerId}`, () =>
                        ctx.commands.rejectLobbyPeer(peer.peerId),
                      )}
                      testID={`mobile-lobby-reject-${peer.peerId}`}
                    />
                    <ActionButton
                      compact
                      label={labels.admit}
                      accessibilityLabel={`${labels.admit}, ${peer.displayName}`}
                      disabled={busy || peer.away === true}
                      onPress={act(`admit:${peer.peerId}`, () =>
                        ctx.commands.admitLobbyPeer(peer.peerId),
                      )}
                      testID={`mobile-lobby-admit-${peer.peerId}`}
                    />
                  </View>
                </PersonRow>
              ))}
            </View>
          )}

          <View>
            <Text style={styles.sectionTitle}>{labels.inCall(participants.length)}</Text>
            {participants.map((peer) => {
              const isMe = peer.peerId === me?.peerId;
              const speaking = activeSpeakerPeerId === peer.peerId;
              const streams = isMe ? undefined : remoteStreamsByPeer[peer.peerId];
              const isAudioMuted = isMe
                ? micMuted
                : !streams?.audio || streams.audio.producerPaused || streams.audio.paused;
              return (
                <PersonRow
                  key={peer.peerId}
                  peer={peer}
                  name={isMe ? `${peer.displayName} (${labels.you})` : peer.displayName}
                  detail={speaking ? `${roleOf(peer)} · ${labels.speaking}` : roleOf(peer)}
                  speaking={speaking}
                  showVoiceBars
                  isAudioMuted={isAudioMuted}
                  testID={`mobile-participant-${peer.peerId}`}
                >
                  {canModerate && !isMe && (
                    <View
                      style={styles.actions}
                      testID={`mobile-moderator-controls-${peer.peerId}`}
                    >
                      <ControlButton
                        icon="mic-off"
                        size={38}
                        label={`${labels.moderateMute}, ${peer.displayName}`}
                        disabled={busy}
                        onPress={act(`mute:${peer.peerId}`, () =>
                          ctx.commands.mutePeer(peer.peerId),
                        )}
                        testID={`mobile-mod-mute-${peer.peerId}`}
                      />
                      <ControlButton
                        icon="camera-off"
                        size={38}
                        label={`${labels.moderateStopVideo}, ${peer.displayName}`}
                        disabled={busy}
                        onPress={act(`video:${peer.peerId}`, () =>
                          ctx.commands.stopPeerVideo(peer.peerId),
                        )}
                        testID={`mobile-mod-stop-video-${peer.peerId}`}
                      />
                      <ActionButton
                        compact
                        tone="danger-soft"
                        label={labels.moderateRemove}
                        accessibilityLabel={`${labels.moderateRemove}, ${peer.displayName}`}
                        disabled={busy}
                        onPress={act(`kick:${peer.peerId}`, () =>
                          ctx.commands.kickPeer(peer.peerId),
                        )}
                        testID={`mobile-mod-kick-${peer.peerId}`}
                      />
                    </View>
                  )}
                </PersonRow>
              );
            })}
          </View>
        </ScrollView>

        {canCloseRoom && confirmingEnd && (
          <EndForAllConfirmation
            busy={pending === 'close-room'}
            onConfirm={() => {
              void run('close-room', labels.actionFailed, () => ctx.commands.closeRoom()).finally(
                () => setConfirmingEnd(false),
              );
            }}
            onCancel={() => setConfirmingEnd(false)}
          />
        )}

        {(canLockRoom || canCloseRoom) && !(canCloseRoom && confirmingEnd) && (
          <View style={styles.roomActions}>
            {canLockRoom && (
              <ActionButton
                compact
                grow
                tone="secondary"
                label={locked ? labels.unlockRoom : labels.lockRoom}
                disabled={busy}
                onPress={act('lock', () =>
                  locked ? ctx.commands.unlockRoom() : ctx.commands.lockRoom(),
                )}
                testID="mobile-participants-lock-btn"
              />
            )}
            {canCloseRoom && (
              <ActionButton
                compact
                grow
                tone="danger-soft"
                label={labels.endForAll}
                disabled={busy}
                onPress={() => setConfirmingEnd(true)}
                testID="mobile-participants-close-room-btn"
              />
            )}
          </View>
        )}
      </View>
    );
  }

  const panel: PanelDef & LocalizedByLabel = {
    id: panelId,
    title,
    labelKey,
    icon: 'people',
    order: panelOrder,
    keepMounted: false,
    component: MobileParticipantsPanel,
    badge: countWaiting,
  };
  const toolbarItem: ToolbarItemDef & LocalizedByLabel = {
    id: `${panelId}-toggle`,
    label: title,
    labelKey,
    icon: 'people',
    placement,
    order: toolbarOrder,
    active: (ctx) => ctx.commands.activePanelId === panelId,
    badge: countWaiting,
    onPress: (ctx) => {
      ctx.commands.togglePanel(panelId);
    },
  };

  return {
    id: pluginId,
    panels: [panel],
    toolbar: [toolbarItem],
    ...(showLobbyBanner
      ? {
          slots: {
            'banner.top': [
              {
                id: 'lobby-waiting-banner',
                order: 20,
                component: LobbyWaitingBanner,
                visible: (ctx) => countWaiting(ctx) !== null,
              },
            ],
          },
        }
      : {}),
  };
}

const useStyles = createThemedStyles(({ colors, radii, typography, shadows }) => ({
  container: { flex: 1, gap: 12 },
  scroll: { flex: 1 },
  scrollContent: { gap: 22, paddingBottom: 8 },
  sectionTitle: { ...typography.label, color: colors.textMuted, marginBottom: 4 },

  lobbyBanner: {
    ...shadows.floating,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
    paddingStart: 16,
    paddingEnd: 10,
    borderRadius: radii.large,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
  },
  lobbyBannerText: { ...typography.label, color: colors.text, flex: 1 },

  person: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 62 },
  avatarRing: { padding: 2, borderRadius: 24, borderWidth: 2, borderColor: 'transparent' },
  avatarRingSpeaking: { borderColor: colors.activeSpeaker },
  personInfo: { flex: 1 },
  personNameRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  personName: { ...typography.headline, color: colors.text, flexShrink: 1 },
  personDetail: { ...typography.footnote, color: colors.textMuted },
  personDetailSpeaking: { color: colors.accentText },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 8 },

  roomActions: {
    flexDirection: 'row',
    gap: 10,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
  },
}));
