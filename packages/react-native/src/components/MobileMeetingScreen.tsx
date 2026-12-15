import {
  useContext,
  useMemo,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import type { JoinMeetingOptions, MeetClient } from '@scriptechn/meet-client-core';
import type { AudioRoute } from '@scriptechn/meet-react-native-callkit';
import {
  MeetingInternalContext,
  MeetingProvider,
  PluginErrorBoundary,
  PluginSlot,
  useLocalMedia,
  useMeeting,
  useParticipants,
  usePluginContext,
  usePluginRegistry,
  type MeetingPlugin,
  type MeetingPluginContext,
  type PluginErrorFallback,
  type PluginErrorFallbackProps,
  type ResolvedPanel,
  type ResolvedToolbarItem,
} from '@scriptechn/meet-react-core';
import {
  useCallKitBinding,
  type MobileCallKitBindingConfig,
} from '../callkit-binding.js';
import {
  Modal,
  Pressable,
  SafeAreaView,
  ScrollView,
  Text,
  View,
  createStyleSheet,
} from '../rn-primitives.js';
import { AudioRouteSheet, formatAudioRouteLabel } from './AudioRouteSheet.js';
import {
  MobileVideoTile,
  type MobileVideoRenderParams,
  type NitroRTCVideoViewProps,
} from './MobileVideoTile.js';

export type MobilePanelPresentation = 'bottom-sheet' | 'full-drawer';

function DefaultMobilePluginErrorFallback({
  pluginId,
  surface,
  error,
  reset,
}: PluginErrorFallbackProps): ReactNode {
  return (
    <View style={styles.pluginErrorCard} testID={`plugin-error-fallback-${pluginId}`}>
      <Text style={styles.pluginErrorTitle}>Plugin unavailable ({pluginId})</Text>
      <Text style={styles.pluginErrorMessage} numberOfLines={2}>
        {surface ? `${surface}: ` : ''}
        {error.message}
      </Text>
      <Pressable
        onPress={reset}
        style={styles.pluginErrorRetryBtn}
        testID={`plugin-error-retry-${pluginId}`}
      >
        <Text style={styles.pluginErrorRetryText}>Retry</Text>
      </Pressable>
    </View>
  );
}

export interface MobilePanelSheetProps {
  readonly mountedPanels: readonly ResolvedPanel[];
  readonly activePanel: ResolvedPanel | null;
  readonly ctx: MeetingPluginContext;
  readonly onClose: () => void;
  readonly presentation?: MobilePanelPresentation;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  readonly fallback?: PluginErrorFallback;
  readonly testID?: string;
}

/**
 * Mobile `panel.side` host rendered as a bottom sheet or full-height overlay drawer.
 *
 * Keeps ALL `mountedPanels` mounted in a single stable parent container so panels
 * declared with `keepMounted: true` (e.g. Doctor e-Prescription pad, SOAP notes, chat
 * drafts) NEVER unmount or lose component state when collapsed or switched!
 */
export function MobilePanelSheet({
  mountedPanels,
  activePanel,
  ctx,
  onClose,
  presentation = 'bottom-sheet',
  onPluginError,
  fallback = DefaultMobilePluginErrorFallback,
  testID = 'mobile-panel-sheet',
}: MobilePanelSheetProps): ReactNode {
  if (mountedPanels.length === 0) {
    return null;
  }

  const hasActive = activePanel !== null;
  const isFullDrawer = presentation === 'full-drawer';

  return (
    <View
      testID={testID}
      pointerEvents={hasActive ? 'auto' : 'none'}
      style={[
        styles.panelOverlayHost,
        !hasActive && styles.panelOverlayHostHidden,
      ]}
    >
      {hasActive && (
        <Pressable
          style={styles.panelBackdropDismiss}
          onPress={onClose}
          accessibilityLabel="Close panel"
          testID="mobile-panel-backdrop"
        />
      )}

      <View
        style={[
          styles.panelSheetCard,
          isFullDrawer && styles.panelSheetFullDrawer,
          !hasActive && styles.panelSheetCardHidden,
        ]}
      >
        {hasActive && activePanel && (
          <View style={styles.panelHeader}>
            <View style={styles.panelHeaderMeta}>
              {!isFullDrawer && <View style={styles.sheetHandle} />}
              <Text style={styles.panelTitle} testID="mobile-panel-active-title">
                {activePanel.title}
              </Text>
            </View>
            <Pressable
              onPress={onClose}
              style={styles.panelCloseBtn}
              testID="mobile-panel-close-btn"
            >
              <Text style={styles.panelCloseText}>Close</Text>
            </Pressable>
          </View>
        )}

        <View style={styles.panelContentArea}>
          {mountedPanels.map((panel) => {
            const PanelComponent = panel.component;
            return (
              <View
                key={`${panel.pluginId}:${panel.id}`}
                testID={
                  panel.isActive
                    ? `mobile-panel-active-${panel.id}`
                    : `mobile-panel-hidden-${panel.id}`
                }
                pointerEvents={panel.isActive ? 'auto' : 'none'}
                style={[
                  styles.panelBodyWrapper,
                  !panel.isActive && styles.panelBodyHidden,
                ]}
              >
                <PluginErrorBoundary
                  pluginId={panel.pluginId}
                  surface={`panel:${panel.id}`}
                  fallback={fallback}
                  onError={onPluginError}
                >
                  <PanelComponent
                    ctx={ctx}
                    pluginId={panel.pluginId}
                    panelId={panel.id}
                  />
                </PluginErrorBoundary>
              </View>
            );
          })}
        </View>
      </View>
    </View>
  );
}

export interface MobileOverflowSheetProps {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly items: readonly ResolvedToolbarItem[];
  readonly panels: readonly ResolvedPanel[];
  readonly ctx: MeetingPluginContext;
  readonly onOpenAudioSheet: () => void;
  readonly inline?: boolean;
  readonly testID?: string;
}

/**
 * Overflow action sheet listing `overflow` plugin toolbar actions (Chat, Participants,
 * Recording, and custom host plugin buttons) plus panel quick launchers.
 */
export function MobileOverflowSheet({
  visible,
  onClose,
  items,
  panels,
  ctx,
  onOpenAudioSheet,
  inline = false,
  testID = 'mobile-overflow-sheet',
}: MobileOverflowSheetProps): ReactNode {
  if (!visible) {
    return null;
  }

  // Include panels that don't already have a corresponding overflow toolbar button
  const extraPanels = panels.filter(
    (panel) => !items.some((item) => item.id === `${panel.id}-toggle` || item.id === panel.id),
  );

  const sheet = (
    <View style={styles.overflowBackdrop} testID={testID}>
      <Pressable
        style={styles.overflowDismiss}
        onPress={onClose}
        accessibilityLabel="Dismiss more menu"
      />
      <View style={styles.overflowCard}>
        <View style={styles.sheetHandle} />
        <View style={styles.overflowHeader}>
          <Text style={styles.overflowTitle}>Meeting Tools</Text>
          <Pressable
            onPress={onClose}
            style={styles.panelCloseBtn}
            testID="mobile-overflow-close-btn"
          >
            <Text style={styles.panelCloseText}>Done</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.overflowScroll}>
          {items.map((item) => (
            <Pressable
              key={`${item.pluginId}:${item.id}`}
              disabled={item.isDisabled}
              onPress={() => {
                onClose();
                void item.onPress(ctx);
              }}
              testID={`mobile-overflow-item-${item.id}`}
              style={[
                styles.overflowRow,
                item.isActive && styles.overflowRowActive,
                item.isDisabled && styles.overflowRowDisabled,
              ]}
            >
              <Text style={styles.overflowRowLabel}>{item.label}</Text>
              {item.badgeValue !== null && item.badgeValue !== undefined && item.badgeValue !== false && (
                <View style={styles.badgePill}>
                  <Text style={styles.badgePillText}>
                    {item.badgeValue === true ? '!' : String(item.badgeValue)}
                  </Text>
                </View>
              )}
            </Pressable>
          ))}

          {extraPanels.map((panel) => (
            <Pressable
              key={`panel:${panel.pluginId}:${panel.id}`}
              onPress={() => {
                onClose();
                ctx.commands.openPanel(panel.id);
              }}
              testID={`mobile-overflow-panel-${panel.id}`}
              style={[styles.overflowRow, panel.isActive && styles.overflowRowActive]}
            >
              <Text style={styles.overflowRowLabel}>{panel.title}</Text>
              {panel.badgeValue !== null && panel.badgeValue !== undefined && panel.badgeValue !== false && (
                <View style={styles.badgePill}>
                  <Text style={styles.badgePillText}>
                    {panel.badgeValue === true ? '!' : String(panel.badgeValue)}
                  </Text>
                </View>
              )}
            </Pressable>
          ))}

          <Pressable
            onPress={() => {
              onClose();
              onOpenAudioSheet();
            }}
            testID="mobile-overflow-audio-settings"
            style={styles.overflowRow}
          >
            <Text style={styles.overflowRowLabel}>Audio Route & DeepFilterNet3</Text>
          </Pressable>
        </ScrollView>
      </View>
    </View>
  );

  if (inline) {
    return sheet;
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
      testID={`${testID}-modal`}
    >
      {sheet}
    </Modal>
  );
}

export interface MobileMeetingScreenProps {
  /** Optional `MeetClient`: when supplied, `<MobileMeetingScreen />` wraps itself in `<MeetingProvider>`. */
  readonly client?: MeetClient;
  /** Plugins used when `client` is passed directly to `<MobileMeetingScreen />`. */
  readonly plugins?: readonly MeetingPlugin<any>[];
  /** Metadata passed to `<MeetingProvider>` when `client` is passed directly. */
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Display title rendered in header.center (falls back to `roomId`). */
  readonly title?: string;
  /** Optional CallKit / Core Telecom binding configuration (binds mute, hold, audio routes & hangup!). */
  readonly callKit?: MobileCallKitBindingConfig | null;
  /** Optional controlled audio routes when CallKit is not attached. */
  readonly audioRoutes?: readonly AudioRoute[];
  readonly currentAudioRouteId?: string | null;
  readonly onSelectAudioRoute?: (route: AudioRoute) => void | Promise<void>;
  /** Bottom sheet vs full-height overlay drawer for `panel.side` (default: `'bottom-sheet'`). */
  readonly panelPresentation?: MobilePanelPresentation;
  /** Optional join options used by the built-in Prejoin "Join Meeting" button. */
  readonly joinOptions?: JoinMeetingOptions;
  /** Optional callback triggered when the Prejoin button is pressed (defaults to guarded `commands.join`). */
  readonly onJoin?: () => void | Promise<void>;
  /** Optional callback invoked after leaving the meeting. */
  readonly onLeave?: () => void;
  /** Escape-hatch video surface renderer for fallback `react-native-webrtc` (`<RTCView />`). */
  readonly renderVideo?: (params: MobileVideoRenderParams) => ReactNode;
  /** Optional explicit Nitro `<RTCVideoView />` component. */
  readonly videoViewComponent?: ComponentType<NitroRTCVideoViewProps>;
  /** Error callback & custom fallback for isolated plugin error boundaries. */
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  readonly pluginErrorFallback?: PluginErrorFallback;
  readonly testID?: string;
}

function MobileMeetingScreenInner({
  title,
  callKit,
  audioRoutes,
  currentAudioRouteId,
  onSelectAudioRoute,
  panelPresentation = 'bottom-sheet',
  joinOptions,
  onJoin,
  onLeave,
  renderVideo,
  videoViewComponent,
  onPluginError,
  pluginErrorFallback = DefaultMobilePluginErrorFallback,
  testID = 'mobile-meeting-screen',
}: Omit<MobileMeetingScreenProps, 'client' | 'plugins' | 'metadata'>): ReactNode {
  const meeting = useMeeting();
  const { me, participants, activeSpeakerPeerId, remoteStreamsByPeer, consumerScores } =
    useParticipants();
  const localMedia = useLocalMedia();
  const pluginCtx = usePluginContext();
  const registry = usePluginRegistry();

  const { binding: callKitBinding, audioSession } = useCallKitBinding(meeting.client, callKit);

  const [audioSheetVisible, setAudioSheetVisible] = useState(false);
  const [overflowSheetVisible, setOverflowSheetVisible] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joiningBusy, setJoiningBusy] = useState(false);

  const remoteParticipants = useMemo(
    () => participants.filter((p) => p.peerId !== me?.peerId),
    [participants, me?.peerId],
  );

  // Find active remote screen share if any
  const activeScreenShare = useMemo(() => {
    for (const peer of remoteParticipants) {
      const streams = remoteStreamsByPeer[peer.peerId];
      if (streams?.screen) {
        return { peer, screen: streams.screen };
      }
    }
    return null;
  }, [remoteParticipants, remoteStreamsByPeer]);

  const currentRouteLabel = audioSession?.currentRoute
    ? formatAudioRouteLabel(audioSession.currentRoute)
    : 'Audio';

  const handleToggleMic = async () => {
    const nextMuted = !localMedia.micMuted;
    if (callKitBinding) {
      await callKitBinding.setMicMuted(nextMuted);
    } else {
      await localMedia.toggleMic();
    }
  };

  const handleToggleCam = async () => {
    await localMedia.toggleCam();
  };

  const handleToggleNoiseSuppression = async () => {
    await localMedia.toggleNoiseSuppression();
  };

  const handleResumeFromHold = async () => {
    if (callKitBinding) {
      await callKitBinding.setHeld(false);
    } else {
      await meeting.setHeld(false);
    }
  };

  const handleLeave = async () => {
    if (callKitBinding) {
      await callKitBinding.leave('local-ended');
    } else {
      await meeting.leave('user_left');
    }
    onLeave?.();
  };

  const handlePrejoinAction = async () => {
    setJoiningBusy(true);
    setJoinError(null);
    try {
      if (onJoin) {
        await onJoin();
      } else if (joinOptions) {
        await meeting.join(joinOptions);
      }
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Unable to join meeting');
    } finally {
      setJoiningBusy(false);
    }
  };

  const headerTitle = title ?? meeting.roomId ?? 'Meeting';

  // --- Phase 1: Prejoin / Idle ---
  if (meeting.connectionState === 'idle' || meeting.connectionState === 'prejoin') {
    return (
      <SafeAreaView style={styles.screen} testID={`${testID}-prejoin`}>
        <View style={styles.phaseContainer}>
          <Text style={styles.phaseTitle}>{headerTitle}</Text>
          <Text style={styles.phaseSubtitle}>Check your audio, camera, and visit details</Text>

          <View style={styles.prejoinSlotArea} testID="slot-prejoin-content">
            <PluginSlot
              slotId="prejoin.content"
              fallback={pluginErrorFallback}
              onError={onPluginError}
            />
          </View>

          {joinError && (
            <View style={styles.errorCard} testID="mobile-prejoin-error">
              <Text style={styles.errorCardText}>{joinError}</Text>
            </View>
          )}

          {(onJoin || joinOptions) && (
            <Pressable
              disabled={joiningBusy}
              onPress={() => {
                void handlePrejoinAction();
              }}
              style={styles.joinPrimaryBtn}
              testID="mobile-prejoin-join-btn"
            >
              <Text style={styles.joinPrimaryBtnText}>
                {joiningBusy ? 'Joining...' : 'Join Meeting'}
              </Text>
            </Pressable>
          )}
        </View>
      </SafeAreaView>
    );
  }

  // --- Phase 2: Lobby ---
  if (meeting.connectionState === 'lobby') {
    return (
      <SafeAreaView style={styles.screen} testID={`${testID}-lobby`}>
        <View style={styles.phaseContainer}>
          <Text style={styles.phaseTitle}>Waiting Room</Text>
          <Text style={styles.phaseSubtitle}>
            The host will admit you into {headerTitle} shortly.
          </Text>

          <View style={styles.prejoinSlotArea} testID="slot-lobby-content">
            <PluginSlot
              slotId="lobby.content"
              fallback={pluginErrorFallback}
              onError={onPluginError}
            />
          </View>

          <Pressable
            onPress={() => {
              void handleLeave();
            }}
            style={styles.leaveSecondaryBtn}
            testID="mobile-lobby-leave-btn"
          >
            <Text style={styles.leaveSecondaryBtnText}>Leave Waiting Room</Text>
          </Pressable>
        </View>
      </SafeAreaView>
    );
  }

  // --- Phase 3: Ended / Post-call ---
  if (meeting.connectionState === 'ended') {
    return (
      <SafeAreaView style={styles.screen} testID={`${testID}-postcall`}>
        <View style={styles.phaseContainer}>
          <Text style={styles.phaseTitle}>Call Ended</Text>
          <Text style={styles.phaseSubtitle}>
            {meeting.error?.message ??
              (meeting.endedReason ? `Reason: ${meeting.endedReason}` : 'You have left the meeting.')}
          </Text>

          <View style={styles.prejoinSlotArea} testID="slot-postcall">
            <PluginSlot
              slotId="postcall"
              fallback={pluginErrorFallback}
              onError={onPluginError}
            />
          </View>

          {onLeave && (
            <Pressable
              onPress={onLeave}
              style={styles.joinPrimaryBtn}
              testID="mobile-postcall-done-btn"
            >
              <Text style={styles.joinPrimaryBtnText}>Done</Text>
            </Pressable>
          )}
        </View>
      </SafeAreaView>
    );
  }

  // --- Phase 4: Active Call (joining / connected / reconnecting / held) ---
  const stageSourceEntries = registry.getSlot('stage.source');

  return (
    <SafeAreaView style={styles.screen} testID={testID}>
      {/* Header with header.start / header.center / header.end slots */}
      <View style={styles.header}>
        <View style={styles.headerStart} testID="slot-header-start">
          <PluginSlot
            slotId="header.start"
            fallback={pluginErrorFallback}
            onError={onPluginError}
          />
        </View>

        <View style={styles.headerCenter} testID="slot-header-center">
          <Text style={styles.headerTitle} numberOfLines={1}>
            {headerTitle}
          </Text>
          <Text style={styles.headerStatus}>
            {meeting.connectionState === 'held'
              ? 'On Hold'
              : meeting.connectionState === 'reconnecting'
                ? 'Reconnecting...'
                : meeting.connectionState === 'joining'
                  ? 'Connecting...'
                  : `${participants.length} in call`}
          </Text>
          <PluginSlot
            slotId="header.center"
            fallback={pluginErrorFallback}
            onError={onPluginError}
          />
        </View>

        <View style={styles.headerEnd} testID="slot-header-end">
          <PluginSlot
            slotId="header.end"
            fallback={pluginErrorFallback}
            onError={onPluginError}
          />
        </View>
      </View>

      {/* Top banners: reconnecting/error + banner.top plugin slot */}
      <View style={styles.bannerStack} testID="slot-banner-top">
        {meeting.connectionState === 'reconnecting' && (
          <View style={styles.reconnectingBanner} testID="mobile-reconnecting-banner">
            <Text style={styles.reconnectingBannerText}>
              Network changed — reconnecting media...
            </Text>
          </View>
        )}
        <PluginSlot
          slotId="banner.top"
          fallback={pluginErrorFallback}
          onError={onPluginError}
        />
      </View>

      {/* Main Stage */}
      <View style={styles.stageContainer}>
        {stageSourceEntries.length > 0 ? (
          <View style={styles.customStageSource} testID="slot-stage-source">
            <PluginSlot
              slotId="stage.source"
              fallback={pluginErrorFallback}
              onError={onPluginError}
            />
          </View>
        ) : (
          <View style={styles.videoGrid}>
            {activeScreenShare && (
              <View style={styles.screenShareHero}>
                <MobileVideoTile
                  peer={activeScreenShare.peer}
                  videoTrack={activeScreenShare.screen.track}
                  videoStream={activeScreenShare.screen.stream}
                  consumerId={activeScreenShare.screen.consumerId}
                  isScreenShare
                  isActiveSpeaker={activeSpeakerPeerId === activeScreenShare.peer.peerId}
                  networkScore={consumerScores[activeScreenShare.screen.consumerId]?.score}
                  renderVideo={renderVideo}
                  videoViewComponent={videoViewComponent}
                  slotErrorFallback={pluginErrorFallback}
                  onPluginError={onPluginError}
                />
              </View>
            )}

            {remoteParticipants.length > 0 ? (
              <View style={styles.remoteTilesWrap}>
                {remoteParticipants.map((peer) => {
                  const streams = remoteStreamsByPeer[peer.peerId];
                  const videoConsumerId = streams?.video?.consumerId ?? null;
                  const score = videoConsumerId ? consumerScores[videoConsumerId]?.score : undefined;
                  const audioMuted = !streams?.audio || streams.audio.producerPaused || streams.audio.paused;
                  return (
                    <View key={peer.peerId} style={styles.remoteTileCell}>
                      <MobileVideoTile
                        peer={peer}
                        videoTrack={streams?.video?.track ?? null}
                        videoStream={streams?.video?.stream ?? null}
                        consumerId={videoConsumerId}
                        isActiveSpeaker={activeSpeakerPeerId === peer.peerId}
                        isAudioMuted={audioMuted}
                        networkScore={score}
                        renderVideo={renderVideo}
                        videoViewComponent={videoViewComponent}
                        slotErrorFallback={pluginErrorFallback}
                        onPluginError={onPluginError}
                      />
                    </View>
                  );
                })}
              </View>
            ) : (
              <View style={styles.waitingForOthers} testID="mobile-waiting-for-peers">
                <Text style={styles.waitingForOthersText}>
                  Waiting for other participants to join...
                </Text>
              </View>
            )}

            {/* Local Self-View PiP tile */}
            {me && (
              <View style={styles.localPipContainer}>
                <MobileVideoTile
                  peer={me}
                  videoTrack={localMedia.localTracks.webcam}
                  videoStream={localMedia.localStreams.webcam}
                  isLocal
                  isActiveSpeaker={activeSpeakerPeerId === me.peerId}
                  isAudioMuted={localMedia.micMuted}
                  renderVideo={renderVideo}
                  videoViewComponent={videoViewComponent}
                  slotErrorFallback={pluginErrorFallback}
                  onPluginError={onPluginError}
                  testID="mobile-local-pip-tile"
                />
              </View>
            )}
          </View>
        )}

        {/* Stage Overlay Slot */}
        <View style={styles.stageOverlay} pointerEvents="box-none" testID="slot-stage-overlay">
          <PluginSlot
            slotId="stage.overlay"
            fallback={pluginErrorFallback}
            onError={onPluginError}
          />
        </View>

        {/* CallKit Hold Overlay */}
        {meeting.connectionState === 'held' && (
          <View style={styles.heldOverlay} testID="mobile-held-overlay">
            <Text style={styles.heldTitle}>Call On Hold</Text>
            <Text style={styles.heldSubtitle}>Audio and video are paused.</Text>
            <Pressable
              onPress={() => {
                void handleResumeFromHold();
              }}
              style={styles.resumeHoldBtn}
              testID="mobile-resume-hold-btn"
            >
              <Text style={styles.resumeHoldText}>Resume Call</Text>
            </Pressable>
          </View>
        )}
      </View>

      {/* Floating Slot */}
      <View style={styles.floatingSlot} pointerEvents="box-none" testID="slot-floating">
        <PluginSlot
          slotId="floating"
          fallback={pluginErrorFallback}
          onError={onPluginError}
        />
      </View>

      {/* Bottom Ergonomic Mobile Toolbar */}
      <View style={styles.toolbar} testID="mobile-toolbar">
        <Pressable
          onPress={() => {
            void handleToggleMic();
          }}
          testID="mobile-toolbar-mic"
          style={[styles.toolBtn, localMedia.micMuted && styles.toolBtnAlert]}
          accessibilityLabel={localMedia.micMuted ? 'Unmute microphone' : 'Mute microphone'}
        >
          <Text style={styles.toolBtnText}>{localMedia.micMuted ? 'Mic Off' : 'Mic'}</Text>
        </Pressable>

        <Pressable
          onPress={() => {
            void handleToggleCam();
          }}
          testID="mobile-toolbar-cam"
          style={[styles.toolBtn, localMedia.camOff && styles.toolBtnAlert]}
          accessibilityLabel={localMedia.camOff ? 'Turn camera on' : 'Turn camera off'}
        >
          <Text style={styles.toolBtnText}>{localMedia.camOff ? 'Cam Off' : 'Cam'}</Text>
        </Pressable>

        <Pressable
          onPress={() => {
            void handleToggleNoiseSuppression();
          }}
          testID="mobile-toolbar-noise-suppression"
          style={[styles.toolBtn, localMedia.noiseSuppressionEnabled && styles.toolBtnActive]}
          accessibilityLabel="Toggle DeepFilterNet3 noise suppression"
        >
          <Text style={styles.toolBtnText}>
            {localMedia.noiseSuppressionEnabled ? 'DF3 On' : 'DF3'}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => setAudioSheetVisible(true)}
          testID="mobile-toolbar-audio-route"
          style={styles.toolBtn}
          accessibilityLabel="Select audio output route"
        >
          <Text style={styles.toolBtnText} numberOfLines={1}>
            {currentRouteLabel}
          </Text>
        </Pressable>

        {/* Primary plugin toolbar buttons */}
        {registry.toolbar.primary.map((item) => (
          <Pressable
            key={`${item.pluginId}:${item.id}`}
            disabled={item.isDisabled}
            onPress={() => {
              void item.onPress(pluginCtx);
            }}
            testID={`mobile-toolbar-plugin-${item.id}`}
            style={[
              styles.toolBtn,
              item.isActive && styles.toolBtnActive,
              item.isDisabled && styles.toolBtnDisabled,
            ]}
          >
            <Text style={styles.toolBtnText} numberOfLines={1}>
              {item.label}
            </Text>
            {item.badgeValue !== null && item.badgeValue !== undefined && item.badgeValue !== false && (
              <View style={styles.miniBadge}>
                <Text style={styles.miniBadgeText}>
                  {item.badgeValue === true ? '!' : String(item.badgeValue)}
                </Text>
              </View>
            )}
          </Pressable>
        ))}

        {/* Overflow Sheet Button (Chat, Participants, Recording, + host plugin actions) */}
        <Pressable
          onPress={() => setOverflowSheetVisible(true)}
          testID="mobile-toolbar-overflow"
          style={styles.toolBtn}
          accessibilityLabel="More meeting tools"
        >
          <Text style={styles.toolBtnText}>More</Text>
        </Pressable>

        {/* End Call */}
        <Pressable
          onPress={() => {
            void handleLeave();
          }}
          testID="mobile-toolbar-end-call"
          style={styles.endCallBtn}
          accessibilityLabel="End call"
        >
          <Text style={styles.endCallBtnText}>End</Text>
        </Pressable>
      </View>

      {/* Mobile Bottom Sheet / Overlay Drawer hosting mounted panels (preserves keepMounted!) */}
      <MobilePanelSheet
        mountedPanels={registry.mountedPanels}
        activePanel={registry.activePanel}
        ctx={pluginCtx}
        onClose={() => registry.closePanel()}
        presentation={panelPresentation}
        onPluginError={onPluginError}
        fallback={pluginErrorFallback}
      />

      {/* Audio Route + DeepFilterNet3 Noise Suppression Sheet */}
      <AudioRouteSheet
        visible={audioSheetVisible}
        onClose={() => setAudioSheetVisible(false)}
        callKit={callKit?.callKit}
        callId={callKit?.callId}
        routes={audioRoutes}
        currentRouteId={currentAudioRouteId}
        onSelectRoute={onSelectAudioRoute}
      />

      {/* Overflow Plugin Actions Sheet */}
      <MobileOverflowSheet
        visible={overflowSheetVisible}
        onClose={() => setOverflowSheetVisible(false)}
        items={registry.toolbar.overflow}
        panels={registry.panels}
        ctx={pluginCtx}
        onOpenAudioSheet={() => setAudioSheetVisible(true)}
      />
    </SafeAreaView>
  );
}

/**
 * Drop-in React Native meeting screen sharing the exact `MeetingPlugin` + 13-slot
 * architecture as `@scriptechn/meet-web`, tailored for mobile ergonomics:
 *
 * - `panel.side` renders as a bottom sheet / full-height drawer keeping `keepMounted: true`
 *   panels mounted across collapse/switch transitions.
 * - Bottom toolbar with Mic, Camera, DeepFilterNet3 Noise Suppression, Audio Route,
 *   Primary plugin buttons, Overflow Sheet, and End Call.
 * - Optional `callKit` prop binds CallKit / Core Telecom mute, hold, audio routes, and hangup.
 */
export function MobileMeetingScreen(props: MobileMeetingScreenProps): ReactNode {
  const existingCtx = useContext(MeetingInternalContext);
  const { client, plugins, metadata, onPluginError, ...innerProps } = props;

  if (client && !existingCtx) {
    return (
      <MeetingProvider
        client={client}
        plugins={plugins}
        metadata={metadata}
        onPluginError={onPluginError}
      >
        <MobileMeetingScreenInner {...innerProps} onPluginError={onPluginError} />
      </MeetingProvider>
    );
  }

  return <MobileMeetingScreenInner {...innerProps} onPluginError={onPluginError} />;
}

const styles = createStyleSheet({
  screen: {
    flex: 1,
    backgroundColor: '#020617',
    position: 'relative',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderColor: '#1e293b',
    gap: 8,
  },
  headerStart: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minWidth: 48,
  },
  headerCenter: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
  },
  headerTitle: {
    color: '#f8fafc',
    fontSize: 15,
    fontWeight: '700',
  },
  headerStatus: {
    color: '#94a3b8',
    fontSize: 11,
  },
  headerEnd: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 6,
    minWidth: 48,
  },
  bannerStack: {
    paddingHorizontal: 12,
    paddingTop: 8,
    gap: 6,
  },
  reconnectingBanner: {
    backgroundColor: '#78350f',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  reconnectingBannerText: {
    color: '#fef3c7',
    fontSize: 12,
    fontWeight: '600',
    textAlign: 'center',
  },
  stageContainer: {
    flex: 1,
    position: 'relative',
    padding: 10,
  },
  customStageSource: {
    flex: 1,
  },
  videoGrid: {
    flex: 1,
    gap: 8,
    position: 'relative',
  },
  screenShareHero: {
    flex: 2,
  },
  remoteTilesWrap: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  remoteTileCell: {
    flexGrow: 1,
    flexBasis: '46%',
    minHeight: 160,
  },
  waitingForOthers: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#0f172a',
    borderRadius: 14,
    padding: 20,
  },
  waitingForOthersText: {
    color: '#94a3b8',
    fontSize: 14,
    textAlign: 'center',
  },
  localPipContainer: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    width: 112,
    height: 152,
    borderRadius: 12,
    overflow: 'hidden',
    zIndex: 10,
  },
  stageOverlay: {
    position: 'absolute',
    top: 12,
    left: 12,
    right: 12,
    bottom: 12,
    justifyContent: 'flex-end',
    alignItems: 'center',
  },
  heldOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(2, 6, 23, 0.88)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    zIndex: 20,
  },
  heldTitle: {
    color: '#f8fafc',
    fontSize: 20,
    fontWeight: '700',
  },
  heldSubtitle: {
    color: '#94a3b8',
    fontSize: 13,
  },
  resumeHoldBtn: {
    marginTop: 6,
    backgroundColor: '#0284c7',
    borderRadius: 10,
    paddingHorizontal: 20,
    paddingVertical: 10,
  },
  resumeHoldText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
  },
  floatingSlot: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 84,
    zIndex: 15,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 10,
    backgroundColor: '#0f172a',
    borderTopWidth: 1,
    borderColor: '#1e293b',
    gap: 6,
  },
  toolBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: 12,
    backgroundColor: '#1e293b',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
    position: 'relative',
  },
  toolBtnActive: {
    backgroundColor: '#0369a1',
  },
  toolBtnAlert: {
    backgroundColor: '#7f1d1d',
  },
  toolBtnDisabled: {
    opacity: 0.4,
  },
  toolBtnText: {
    color: '#f8fafc',
    fontSize: 11,
    fontWeight: '700',
  },
  miniBadge: {
    position: 'absolute',
    top: 2,
    right: 4,
    backgroundColor: '#38bdf8',
    borderRadius: 999,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  miniBadgeText: {
    color: '#020617',
    fontSize: 9,
    fontWeight: '800',
  },
  endCallBtn: {
    minWidth: 54,
    minHeight: 44,
    borderRadius: 12,
    backgroundColor: '#dc2626',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
  },
  endCallBtnText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '800',
  },
  // Panel bottom-sheet / full-drawer host (stable tree preserving keepMounted!)
  panelOverlayHost: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(2, 6, 23, 0.65)',
    justifyContent: 'flex-end',
    zIndex: 40,
  },
  panelOverlayHostHidden: {
    display: 'none',
  },
  panelBackdropDismiss: {
    flex: 1,
  },
  panelSheetCard: {
    backgroundColor: '#0f172a',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    height: '72%',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 20,
    borderTopWidth: 1,
    borderColor: '#1e293b',
  },
  panelSheetFullDrawer: {
    height: '92%',
  },
  panelSheetCardHidden: {
    display: 'none',
  },
  sheetHandle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#475569',
    alignSelf: 'center',
    marginBottom: 8,
  },
  panelHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  panelHeaderMeta: {
    flex: 1,
  },
  panelTitle: {
    color: '#f8fafc',
    fontSize: 17,
    fontWeight: '700',
  },
  panelCloseBtn: {
    backgroundColor: '#1e293b',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  panelCloseText: {
    color: '#38bdf8',
    fontSize: 13,
    fontWeight: '600',
  },
  panelContentArea: {
    flex: 1,
  },
  panelBodyWrapper: {
    flex: 1,
  },
  panelBodyHidden: {
    display: 'none',
  },
  // Overflow sheet
  overflowBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(2, 6, 23, 0.65)',
  },
  overflowDismiss: {
    flex: 1,
  },
  overflowCard: {
    backgroundColor: '#0f172a',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 28,
    maxHeight: '70%',
    borderTopWidth: 1,
    borderColor: '#1e293b',
  },
  overflowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  overflowTitle: {
    color: '#f8fafc',
    fontSize: 17,
    fontWeight: '700',
  },
  overflowScroll: {
    flexGrow: 0,
  },
  overflowRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#1e293b',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    marginBottom: 8,
  },
  overflowRowActive: {
    backgroundColor: '#0c2740',
    borderWidth: 1,
    borderColor: '#38bdf8',
  },
  overflowRowDisabled: {
    opacity: 0.45,
  },
  overflowRowLabel: {
    color: '#f8fafc',
    fontSize: 14,
    fontWeight: '600',
  },
  badgePill: {
    backgroundColor: '#0284c7',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  badgePillText: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '700',
  },
  // Prejoin / Lobby / Postcall screens
  phaseContainer: {
    flex: 1,
    padding: 20,
    justifyContent: 'center',
    gap: 14,
  },
  phaseTitle: {
    color: '#f8fafc',
    fontSize: 22,
    fontWeight: '800',
    textAlign: 'center',
  },
  phaseSubtitle: {
    color: '#94a3b8',
    fontSize: 14,
    textAlign: 'center',
  },
  prejoinSlotArea: {
    gap: 10,
  },
  errorCard: {
    backgroundColor: '#450a0a',
    borderRadius: 10,
    padding: 12,
  },
  errorCardText: {
    color: '#fecaca',
    fontSize: 13,
    textAlign: 'center',
  },
  joinPrimaryBtn: {
    backgroundColor: '#0284c7',
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  joinPrimaryBtnText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '700',
  },
  leaveSecondaryBtn: {
    backgroundColor: '#1e293b',
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  leaveSecondaryBtnText: {
    color: '#f8fafc',
    fontSize: 14,
    fontWeight: '600',
  },
  // Isolated Plugin Error Boundary fallback
  pluginErrorCard: {
    backgroundColor: '#3b0764',
    borderRadius: 10,
    padding: 10,
    gap: 6,
    borderWidth: 1,
    borderColor: '#c084fc',
  },
  pluginErrorTitle: {
    color: '#f5d0fe',
    fontSize: 12,
    fontWeight: '700',
  },
  pluginErrorMessage: {
    color: '#e9d5ff',
    fontSize: 11,
  },
  pluginErrorRetryBtn: {
    alignSelf: 'flex-start',
    backgroundColor: '#7e22ce',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  pluginErrorRetryText: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '700',
  },
});
