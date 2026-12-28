import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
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
  PluginSlot,
  describeFailure,
  describeMeetingError,
  useLocalMedia,
  useMeeting,
  useParticipants,
  usePluginContext,
  usePluginRegistry,
  type MeetFormatters,
  type MeetingPlugin,
  type PluginErrorFallback,
} from '@scriptechn/meet-react-core';
import { useCallClock } from '../call-clock.js';
import { useCallKitBinding, type MobileCallKitBindingConfig } from '../callkit-binding.js';
import { Text, View, type RNLayoutEvent } from '../rn-primitives.js';
import {
  MobileMeetThemeProvider,
  createThemedStyles,
  directionStyle,
  useMobileMeetBrand,
  useMobileMeetTheme,
  type MobileMeetBrandConfig,
  type MobileMeetLabels,
  type MobileMeetTheme,
} from '../theme.js';
import { ActionButton, FILL, Notice } from '../ui.js';
import { AudioRouteSheet } from './AudioRouteSheet.js';
import {
  EndCallSheet,
  MeetingDock,
  MeetingTopBar,
  MobileLowDataBanner,
  RecordingChipContext,
  SafeFrame,
  type MobileSafeAreaInsets,
} from './MeetingChrome.js';
import {
  LobbyView,
  PostCallView,
  PrejoinView,
  type MobileDeviceChoices,
  type PreviewMediaAdapter,
} from './MeetingPhases.js';
import { MeetingStage } from './MeetingStage.js';
import {
  resolveEffectiveLayoutMode,
  type MobileStageLayoutMode,
} from './stage-layout.js';
import {
  MobileOverflowSheet,
  MobilePanelSheet,
  renderDefaultPluginError,
  type LocalizedByLabel,
  type MobilePanelPresentation,
} from './MobilePanelSheet.js';
import type { MobileVideoRenderParams, NitroRTCVideoViewProps } from './MobileVideoTile.js';

const ACTION_ERROR_MS = 6_000;

export interface MobileMeetingScreenProps {
  /** Optional `MeetClient`: when supplied, `<MobileMeetingScreen />` wraps itself in `<MeetingProvider>`. */
  readonly client?: MeetClient;
  /** Plugins used when `client` is passed directly to `<MobileMeetingScreen />`. */
  readonly plugins?: readonly MeetingPlugin<any>[];
  /** Metadata passed to `<MeetingProvider>` when `client` is passed directly. */
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Preset or custom theme (see `createMobileMeetTheme`). Defaults to `mobileMeetDarkTheme`. */
  readonly theme?: MobileMeetTheme;
  /** Host brand. Overrides `theme.brand`. */
  readonly brand?: MobileMeetBrandConfig;
  /** Copy overrides for wording or localisation. Merged over `theme.labels`. */
  readonly labels?: Partial<MobileMeetLabels>;
  /** How chat times, file sizes and refused files are written, in the app's language and digits. */
  readonly formatters?: MeetFormatters;
  /** Mirrors the layout. Leave undefined to follow the app's `I18nManager` direction. */
  readonly rtl?: boolean;
  /** Title shown in the top bar (falls back to the brand name, then `roomId`). */
  readonly title?: string;
  /** Optional CallKit / Core Telecom binding configuration (binds mute, hold, audio routes & hangup!). */
  readonly callKit?: MobileCallKitBindingConfig | null;
  /** Optional controlled audio routes when CallKit is not attached. */
  readonly audioRoutes?: readonly AudioRoute[];
  readonly currentAudioRouteId?: string | null;
  readonly onSelectAudioRoute?: (route: AudioRoute) => void | Promise<void>;
  /** Bottom sheet vs near full-height drawer for `panel.side` (default: `'bottom-sheet'`). */
  readonly panelPresentation?: MobilePanelPresentation;
  /** Controlled stage layout mode (`'auto'`, `'gallery'`, or `'speaker'`). */
  readonly layoutMode?: MobileStageLayoutMode;
  /** Initial uncontrolled stage layout mode (default: `'auto'`). */
  readonly defaultLayoutMode?: MobileStageLayoutMode;
  /** Called whenever the user toggles between Gallery and Speaker layout. */
  readonly onLayoutModeChange?: (mode: MobileStageLayoutMode) => void;
  /**
   * Shows the button that switches between Gallery and Speaker (default: `true`, from two people
   * on). Turn it off in a call of two to leave the title more room.
   */
  readonly showLayoutToggle?: boolean;
  /**
   * Shows the recording chip in the top bar (default: `true`). Turn it off only when you show
   * another sign that the call is being recorded.
   */
  readonly showRecordingChip?: boolean;
  /**
   * Shows the shield in the top bar while chat messages are encrypted (default: `true`). Turn it off
   * to describe your encryption yourself: messages are encrypted to your server, not end to end.
   */
  readonly showEncryption?: boolean;
  /**
   * Insets from `react-native-safe-area-context`'s `useSafeAreaInsets()` (or Unistyles `rt.insets`).
   * Applied as padding on a plain `View` (never React Native's deprecated `SafeAreaView`) so
   * React Native 0.88+ and `react-native-unistyles@3.9.1` render with zero deprecation warnings.
   */
  readonly safeAreaInsets?: MobileSafeAreaInsets;
  /**
   * Adapter used for the live pre-join camera preview. Pass the same adapter given to
   * `MeetClient`. Without it the pre-join studio shows a camera slate instead of video.
   */
  readonly previewMediaAdapter?: PreviewMediaAdapter;
  /**
   * Options used by the built-in Join and Rejoin buttons. `audio` and `video` set the initial
   * state of the pre-join toggles (off when omitted).
   */
  readonly joinOptions?: JoinMeetingOptions;
  /**
   * Replaces the default guarded `commands.join`. Receives `joinOptions` with the pre-join
   * microphone and camera choices applied.
   */
  readonly onJoin?: (options?: JoinMeetingOptions) => void | Promise<void>;
  /** Shows a "Not now" button on the pre-join screen that calls this instead of joining. */
  readonly onCancelJoin?: () => void;
  /** Replaces the post-call Rejoin action, e.g. to start a new system call first. */
  readonly onRejoin?: () => void | Promise<void>;
  /**
   * Called as soon as the user leaves. Navigating away here skips the post-call summary; use
   * `onPostCallDone` to keep it.
   */
  readonly onLeave?: () => void;
  /** Called by the post-call Done button. Falls back to `onLeave`. */
  readonly onPostCallDone?: () => void;
  /**
   * Escape-hatch video surface renderer for fallback `react-native-webrtc` (`<RTCView />`).
   * Keep it referentially stable (module scope or `useCallback`) so tiles can skip renders.
   */
  readonly renderVideo?: (params: MobileVideoRenderParams) => ReactNode;
  /** Optional explicit Nitro `<RTCVideoView />` component. */
  readonly videoViewComponent?: ComponentType<NitroRTCVideoViewProps>;
  /** Error callback & custom fallback for isolated plugin error boundaries. */
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  readonly pluginErrorFallback?: PluginErrorFallback;
  readonly testID?: string;
}

type ScreenInnerProps = Omit<
  MobileMeetingScreenProps,
  'client' | 'plugins' | 'metadata' | 'theme' | 'brand' | 'labels' | 'formatters' | 'rtl'
>;

function useHeight(initial: number): [number, (event: RNLayoutEvent) => void] {
  const [height, setHeight] = useState(initial);
  const onLayout = useCallback((event: RNLayoutEvent) => {
    setHeight(Math.round(event.nativeEvent.layout.height));
  }, []);
  return [height, onLayout];
}

function MobileMeetingScreenInner({
  title,
  callKit,
  audioRoutes,
  currentAudioRouteId,
  onSelectAudioRoute,
  panelPresentation = 'bottom-sheet',
  layoutMode: controlledLayoutMode,
  defaultLayoutMode = 'auto',
  onLayoutModeChange,
  showLayoutToggle = true,
  showRecordingChip = true,
  showEncryption = true,
  safeAreaInsets,
  previewMediaAdapter,
  joinOptions,
  onJoin,
  onCancelJoin,
  onRejoin,
  onLeave,
  onPostCallDone,
  renderVideo,
  videoViewComponent,
  onPluginError,
  pluginErrorFallback = renderDefaultPluginError,
  testID = 'mobile-meeting-screen',
}: ScreenInnerProps): ReactNode {
  const styles = useStyles();
  const { labels, rtl } = useMobileMeetTheme();
  const brand = useMobileMeetBrand();
  const meeting = useMeeting();
  const { me, participants, activeSpeakerPeerId, remoteStreamsByPeer } = useParticipants();
  const localMedia = useLocalMedia();
  const pluginCtx = usePluginContext();
  const registry = usePluginRegistry();
  const clock = useCallClock(meeting.client, meeting.connectionState);

  const { binding, audioSession, callSnapshot } = useCallKitBinding(meeting.client, callKit);
  // An ended system call ignores commands. After a rejoin, controls must drive the client directly.
  const callKitBinding = callSnapshot?.system === 'ended' ? null : binding;

  const [audioSheetVisible, setAudioSheetVisible] = useState(false);
  const [toolsVisible, setToolsVisible] = useState(false);
  const [endSheetVisible, setEndSheetVisible] = useState(false);
  const [internalLayoutMode, setInternalLayoutMode] =
    useState<MobileStageLayoutMode>(defaultLayoutMode);
  const [pinnedPeerId, setPinnedPeerId] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joiningBusy, setJoiningBusy] = useState(false);
  const [micOn, setMicOn] = useState(joinOptions?.audio ?? false);
  const [camOn, setCamOn] = useState(joinOptions?.video ?? false);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const [topHeight, onTopLayout] = useHeight(72);
  const [bottomHeight, onBottomLayout] = useHeight(90);
  const devices = useMemo<MobileDeviceChoices>(
    () => ({ micOn, camOn, setMicOn, setCamOn }),
    [micOn, camOn],
  );

  const connectionState = meeting.connectionState;
  // Someone not let in yet keeps the waiting room while their line comes back
  const wasInLobby = useRef(false);
  const waitingInLobby =
    connectionState === 'lobby' || (connectionState === 'reconnecting' && wasInLobby.current);

  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(null), ACTION_ERROR_MS);
    return () => clearTimeout(timer);
  }, [actionError]);

  // Hanging up from the lock screen must always leave the meeting. `bindCallKitToMeetClient`
  // only does so for joins it started, which excludes joins made from the pre-join screen.
  const systemPhase = callSnapshot?.system;
  const previousPhase = useRef(systemPhase);
  useEffect(() => {
    const previous = previousPhase.current;
    previousPhase.current = systemPhase;
    if (systemPhase !== 'ended' || previous === undefined || previous === 'ended') return;
    const state = meeting.client.getSnapshot().connectionState;
    if (state !== 'ended' && state !== 'idle') {
      void meeting.client.leave(callKit?.leaveReason ?? 'callkit_ended');
    }
  }, [systemPhase, meeting.client, callKit?.leaveReason]);

  // Likewise, only a join started by the binding promotes the system call to connected. Without
  // this, the lock screen keeps showing "calling" after a pre-join.
  const joinedOutsideCallKit =
    connectionState === 'connected' &&
    callSnapshot?.session === 'idle' &&
    callSnapshot.system !== 'ended';
  const callKitInstance = callKit?.callKit;
  const callId = callKit?.callId;
  useEffect(() => {
    if (!joinedOutsideCallKit || !callKitInstance || !callId) return;
    // Cosmetic for the call itself, so a native failure must not interrupt the meeting.
    callKitInstance.setSessionPhase(callId, 'joined').catch(() => undefined);
  }, [joinedOutsideCallKit, callKitInstance, callId]);

  // The other direction: when the server ends the meeting (closed, removed, taken over by another
  // device) or the connection is lost for good, nobody hung up, so the system call must be ended
  // here. Otherwise its notification and the phone's call state outlive the meeting.
  const endReason = meeting.error ? 'failed' : 'remote-ended';
  const previousConnectionState = useRef(connectionState);
  useEffect(() => {
    const previous = previousConnectionState.current;
    previousConnectionState.current = connectionState;
    // Only as the meeting ends: a host may already have started the next call for a rejoin.
    if (connectionState !== 'ended' || previous === 'ended') return;
    if (!callKitInstance || !callId || systemPhase === undefined || systemPhase === 'ended') return;
    callKitInstance.end(callId, endReason).catch(() => undefined);
  }, [connectionState, callKitInstance, callId, systemPhase, endReason]);

  const remoteParticipants = useMemo(
    () => participants.filter((p) => p.peerId !== me?.peerId),
    [participants, me?.peerId],
  );

  const activeLayoutMode = controlledLayoutMode ?? internalLayoutMode;
  const effectivePinnedPeerId = useMemo(
    () =>
      pinnedPeerId && participants.some((peer) => peer.peerId === pinnedPeerId)
        ? pinnedPeerId
        : null,
    [pinnedPeerId, participants],
  );
  const hasScreenShare = useMemo(
    () => remoteParticipants.some((peer) => Boolean(remoteStreamsByPeer[peer.peerId]?.screen)),
    [remoteParticipants, remoteStreamsByPeer],
  );
  const effectiveLayout = resolveEffectiveLayoutMode(
    activeLayoutMode,
    remoteParticipants.length,
    hasScreenShare,
  );

  const onLayoutModeChangeRef = useRef(onLayoutModeChange);
  onLayoutModeChangeRef.current = onLayoutModeChange;
  const effectiveLayoutRef = useRef(effectiveLayout);
  effectiveLayoutRef.current = effectiveLayout;
  const effectivePinnedRef = useRef(effectivePinnedPeerId);
  effectivePinnedRef.current = effectivePinnedPeerId;

  const setLayoutMode = useCallback((next: MobileStageLayoutMode) => {
    setInternalLayoutMode(next);
    onLayoutModeChangeRef.current?.(next);
  }, []);

  const handleToggleLayout = useCallback(() => {
    const next: MobileStageLayoutMode =
      effectiveLayoutRef.current === 'gallery' ? 'speaker' : 'gallery';
    if (next === 'gallery') setPinnedPeerId(null);
    setLayoutMode(next);
  }, [setLayoutMode]);

  const handleTogglePinPeer = useCallback(
    (peerId: string) => {
      if (effectivePinnedRef.current === peerId) {
        setPinnedPeerId(null);
        return;
      }
      setPinnedPeerId(peerId);
      setLayoutMode('speaker');
    },
    [setLayoutMode],
  );

  const currentRoute = useMemo(
    () =>
      audioRoutes?.find((route) => route.id === currentAudioRouteId) ?? audioSession?.currentRoute,
    [audioRoutes, currentAudioRouteId, audioSession],
  );

  const runControl = async (
    key: string,
    action: () => Promise<unknown>,
    failure = labels.mediaActionFailed,
  ) => {
    setPending((prev) => new Set(prev).add(key));
    setActionError(null);
    try {
      await action();
    } catch {
      setActionError(failure);
    } finally {
      setPending((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const handleToggleMic = () =>
    runControl('mic', () =>
      callKitBinding
        ? callKitBinding.setMicMuted(!localMedia.micMuted)
        : localMedia.toggleMic(),
    );
  const handleToggleCam = () => runControl('cam', () => localMedia.toggleCam());
  const handleToggleNoiseSuppression = () =>
    runControl('noise', () => localMedia.toggleNoiseSuppression());
  const handleResumeFromHold = () =>
    runControl('hold', () =>
      callKitBinding ? callKitBinding.setHeld(false) : meeting.setHeld(false),
    );
  const handleResumeVideo = useCallback(async () => {
    const { audioOnly, networkQuality } = meeting.client.getSnapshot();
    if (audioOnly.active) await meeting.client.setAudioOnly(false);
    if (networkQuality.lowDataMode) await meeting.client.setLowDataMode(false);
  }, [meeting.client]);

  const leaveCall = async (reason: string) => {
    try {
      await callKitBinding?.leave('local-ended');
    } finally {
      // The system call may be gone, or may never have owned the join. Leave regardless so
      // the microphone and camera can't stay live behind a closed screen.
      const state = meeting.client.getSnapshot().connectionState;
      if (state !== 'ended' && state !== 'idle') await meeting.leave(reason);
      onLeave?.();
    }
  };
  const handleLeave = () => runControl('leave', () => leaveCall('user_left'), labels.actionFailed);
  const handleEndForAll = () =>
    runControl(
      'leave',
      async () => {
        try {
          await meeting.closeRoom();
        } finally {
          setEndSheetVisible(false);
        }
        await leaveCall('room_closed');
      },
      labels.actionFailed,
    );
  const canCloseRoom = me?.permissions.includes('room:close') ?? false;

  const runJoin = async (action: () => void | Promise<unknown>) => {
    setJoiningBusy(true);
    setJoinError(null);
    try {
      await action();
    } catch (err) {
      setJoinError(describeFailure(err, labels.joinFailed));
    } finally {
      setJoiningBusy(false);
    }
  };

  const handleJoin = () =>
    runJoin(async () => {
      const options = joinOptions && { ...joinOptions, audio: micOn, video: camOn };
      if (onJoin) await onJoin(options);
      else if (options) await meeting.join(options);
    });
  const handleRejoin = () => (onRejoin ? runJoin(onRejoin) : handleJoin());

  const enableLocalMic = localMedia.enableMic;
  const enableLocalCam = localMedia.enableCam;
  // Let in from the waiting room: the call starts with what its switches were set to
  useEffect(() => {
    const admitted = wasInLobby.current && connectionState === 'connected';
    wasInLobby.current = waitingInLobby;
    if (!admitted) return;
    void (async () => {
      try {
        if (micOn) await enableLocalMic();
        if (camOn) await enableLocalCam();
      } catch {
        setActionError(labels.mediaActionFailed);
      }
    })();
  }, [
    connectionState,
    waitingInLobby,
    micOn,
    camOn,
    enableLocalMic,
    enableLocalCam,
    labels.mediaActionFailed,
  ]);

  const participantsPanelId = registry.panels.find(
    (panel) => (panel as LocalizedByLabel).labelKey === 'participantsTitle',
  )?.id;
  const { openPanel, closePanel } = registry;
  const showParticipants = useMemo(
    () => (participantsPanelId ? () => openPanel(participantsPanelId) : undefined),
    [openPanel, participantsPanelId],
  );
  const closeActivePanel = useCallback(() => closePanel(), [closePanel]);
  const openAudioSheet = useCallback(() => setAudioSheetVisible(true), []);
  const closeAudioSheet = useCallback(() => setAudioSheetVisible(false), []);
  const openTools = useCallback(() => setToolsVisible(true), []);
  const closeTools = useCallback(() => setToolsVisible(false), []);

  const headerTitle = title ?? brand.name ?? meeting.roomId ?? labels.untitledMeeting;
  const slotErrors = { pluginErrorFallback, onPluginError };
  const canJoin = Boolean(onJoin || joinOptions);

  if (connectionState === 'idle' || connectionState === 'prejoin') {
    return (
      <PrejoinView
        {...slotErrors}
        testID={`${testID}-prejoin`}
        insets={safeAreaInsets}
        title={headerTitle}
        devices={devices}
        noiseSuppressionEnabled={localMedia.noiseSuppressionEnabled}
        joining={joiningBusy}
        error={joinError ?? actionError}
        previewAdapter={previewMediaAdapter}
        onToggleNoiseSuppression={() => void handleToggleNoiseSuppression()}
        onJoin={canJoin ? () => void handleJoin() : undefined}
        onCancel={onCancelJoin}
        renderVideo={renderVideo}
        videoViewComponent={videoViewComponent}
      />
    );
  }

  const audioSheet = (
    <AudioRouteSheet
      visible={audioSheetVisible}
      onClose={closeAudioSheet}
      callKit={callKit?.callKit}
      callId={callKit?.callId}
      routes={audioRoutes}
      currentRouteId={currentAudioRouteId}
      onSelectRoute={onSelectAudioRoute}
      bottomInset={safeAreaInsets?.bottom}
    />
  );

  if (waitingInLobby) {
    return (
      <View style={styles.screen}>
        <LobbyView
          {...slotErrors}
          testID={`${testID}-lobby`}
          insets={safeAreaInsets}
          title={headerTitle}
          devices={devices}
          reconnecting={connectionState === 'reconnecting'}
          leaving={pending.has('leave')}
          error={actionError}
          previewAdapter={previewMediaAdapter}
          currentRoute={currentRoute}
          onOpenAudio={openAudioSheet}
          onLeave={() => void handleLeave()}
          renderVideo={renderVideo}
          videoViewComponent={videoViewComponent}
        />
        {audioSheet}
      </View>
    );
  }

  if (connectionState === 'ended') {
    const { error } = meeting;
    const endedError =
      error &&
      describeMeetingError(
        error,
        labels.endedReason(error.code) ?? (clock ? labels.connectionLost : labels.joinFailed),
      );
    return (
      <PostCallView
        {...slotErrors}
        testID={`${testID}-postcall`}
        insets={safeAreaInsets}
        title={headerTitle}
        clock={clock}
        endedReason={meeting.endedReason}
        errorMessage={endedError}
        rejoining={joiningBusy}
        // A failed rejoin already replaces `meeting.error`; only the host's own errors and guard
        // rejections need a notice.
        rejoinError={
          joinError !== endedError && joinError !== labels.joinFailed ? joinError : null
        }
        onRejoin={canJoin || onRejoin ? () => void handleRejoin() : undefined}
        onDone={onPostCallDone ?? onLeave}
      />
    );
  }

  const held = connectionState === 'held';
  const statusText = held
    ? labels.onHold
    : connectionState === 'reconnecting'
      ? labels.reconnecting
      : connectionState === 'joining'
        ? labels.connecting
        : null;

  return (
    <View style={[styles.screen, directionStyle(rtl)]} testID={testID}>
      {registry.getSlot('stage.source').length > 0 ? (
        <View
          style={[FILL, { top: topHeight, bottom: bottomHeight }]}
          testID="slot-stage-source"
        >
          <PluginSlot
            slotId="stage.source"
            fallback={pluginErrorFallback}
            onError={onPluginError}
          />
        </View>
      ) : (
        <MeetingStage
          me={me}
          remoteParticipants={remoteParticipants}
          remoteStreamsByPeer={remoteStreamsByPeer}
          activeSpeakerPeerId={activeSpeakerPeerId}
          localTrack={localMedia.localTracks.webcam}
          localStream={localMedia.localStreams.webcam}
          micMuted={localMedia.micMuted}
          layoutMode={activeLayoutMode}
          pinnedPeerId={effectivePinnedPeerId}
          onTogglePinPeer={handleTogglePinPeer}
          showWaiting={connectionState === 'connected'}
          insetTop={topHeight}
          insetBottom={bottomHeight}
          onShowParticipants={showParticipants}
          renderVideo={renderVideo}
          videoViewComponent={videoViewComponent}
          slotErrorFallback={pluginErrorFallback}
          onPluginError={onPluginError}
        />
      )}

      <View
        style={[styles.stageOverlay, { top: topHeight + 12, bottom: bottomHeight + 12 }]}
        pointerEvents="box-none"
        testID="slot-stage-overlay"
      >
        <PluginSlot slotId="stage.overlay" fallback={pluginErrorFallback} onError={onPluginError} />
      </View>

      {held && (
        <View style={styles.held} testID="mobile-held-overlay">
          <Text style={styles.heldTitle} accessibilityRole="header">
            {labels.heldTitle}
          </Text>
          <Text style={styles.heldMessage}>{labels.heldMessage}</Text>
          <ActionButton
            label={labels.resume}
            busy={pending.has('hold')}
            onPress={() => void handleResumeFromHold()}
            testID="mobile-resume-hold-btn"
          />
        </View>
      )}

      <View
        style={[styles.floating, { bottom: bottomHeight + 8 }]}
        pointerEvents="box-none"
        testID="slot-floating"
      >
        <PluginSlot slotId="floating" fallback={pluginErrorFallback} onError={onPluginError} />
      </View>

      <View style={styles.top} pointerEvents="box-none" onLayout={onTopLayout}>
        <SafeFrame insets={safeAreaInsets} edges={['top']}>
          <RecordingChipContext.Provider value={showRecordingChip}>
            <MeetingTopBar
              {...slotErrors}
              title={headerTitle}
              statusText={statusText}
              startedAt={clock?.startedAt ?? null}
              encrypted={showEncryption && meeting.encryptionActive}
              currentRoute={currentRoute}
              onOpenAudio={openAudioSheet}
              onOpenTools={openTools}
              effectiveLayout={effectiveLayout}
              showLayoutToggle={showLayoutToggle && participants.length >= 2}
              onToggleLayout={handleToggleLayout}
            />
          </RecordingChipContext.Provider>
          <View style={styles.banners} pointerEvents="box-none" testID="slot-banner-top">
            {connectionState === 'reconnecting' && (
              <Notice tone="warning" testID="mobile-reconnecting-banner">
                {labels.reconnectingBanner}
              </Notice>
            )}
            <MobileLowDataBanner onResumeVideo={handleResumeVideo} />
            {actionError && (
              <Notice tone="danger" testID="mobile-action-error">
                {actionError}
              </Notice>
            )}
            <PluginSlot
              slotId="banner.top"
              fallback={pluginErrorFallback}
              onError={onPluginError}
            />
          </View>
        </SafeFrame>
      </View>

      <View style={styles.bottom} pointerEvents="box-none" onLayout={onBottomLayout}>
        <SafeFrame insets={safeAreaInsets} edges={['bottom']}>
          <MeetingDock
            micMuted={localMedia.micMuted}
            camOff={localMedia.camOff}
            noiseSuppressionEnabled={localMedia.noiseSuppressionEnabled}
            currentRoute={currentRoute}
            pending={pending}
            onToggleMic={() => void handleToggleMic()}
            onToggleCam={() => void handleToggleCam()}
            onToggleNoiseSuppression={() => void handleToggleNoiseSuppression()}
            onOpenAudio={openAudioSheet}
            onOpenTools={openTools}
            onEndCall={canCloseRoom ? () => setEndSheetVisible(true) : () => void handleLeave()}
          />
        </SafeFrame>
      </View>

      <MobilePanelSheet
        mountedPanels={registry.mountedPanels}
        activePanel={registry.activePanel}
        panels={registry.panels}
        ctx={pluginCtx}
        onClose={closeActivePanel}
        presentation={panelPresentation}
        bottomInset={safeAreaInsets?.bottom}
        onPluginError={onPluginError}
        fallback={pluginErrorFallback}
      />

      {audioSheet}

      <EndCallSheet
        visible={endSheetVisible && canCloseRoom}
        busy={pending.has('leave')}
        onClose={() => setEndSheetVisible(false)}
        onLeave={() => {
          setEndSheetVisible(false);
          void handleLeave();
        }}
        onEndForAll={() => void handleEndForAll()}
        bottomInset={safeAreaInsets?.bottom}
      />

      <MobileOverflowSheet
        visible={toolsVisible}
        onClose={closeTools}
        items={registry.toolbar.overflow}
        panels={registry.panels}
        ctx={pluginCtx}
        onOpenAudioSheet={openAudioSheet}
        bottomInset={safeAreaInsets?.bottom}
      />
    </View>
  );
}

/**
 * Drop-in React Native meeting screen sharing the exact `MeetingPlugin` + 13-slot
 * architecture as `@scriptechn/meet-web`, tailored for mobile ergonomics:
 *
 * - Full-bleed 1:1 stage with a floating, tap-to-swap self-view, and an adaptive grid for groups.
 * - Floating top bar (title, timer, encryption, recording) and bottom control dock.
 * - `panel.side` renders as a bottom sheet with tabs, keeping `keepMounted: true` panels
 *   mounted across collapse/switch transitions.
 * - Pre-join studio, waiting room and post-call summary phases.
 * - Optional `callKit` prop binds CallKit / Core Telecom mute, hold, audio routes, and hangup.
 *
 * Appearance, copy and direction come entirely from `theme`, `brand`, `labels` and `rtl`.
 */
export function MobileMeetingScreen(props: MobileMeetingScreenProps): ReactNode {
  const existingCtx = useContext(MeetingInternalContext);
  const {
    client,
    plugins,
    metadata,
    theme,
    brand,
    labels,
    formatters,
    rtl,
    onPluginError,
    ...innerProps
  } = props;

  const screen = (
    <MobileMeetThemeProvider
      theme={theme}
      brand={brand}
      labels={labels}
      formatters={formatters}
      rtl={rtl}
    >
      <MobileMeetingScreenInner {...innerProps} onPluginError={onPluginError} />
    </MobileMeetThemeProvider>
  );

  if (client && !existingCtx) {
    return (
      <MeetingProvider
        client={client}
        plugins={plugins}
        metadata={metadata}
        onPluginError={onPluginError}
      >
        {screen}
      </MeetingProvider>
    );
  }

  return screen;
}

const useStyles = createThemedStyles(({ colors, typography }) => ({
  screen: { flex: 1, backgroundColor: colors.canvas, overflow: 'hidden' },
  stageOverlay: {
    position: 'absolute',
    start: 12,
    end: 12,
    justifyContent: 'flex-end',
    alignItems: 'center',
  },
  held: {
    ...FILL,
    zIndex: 15,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    padding: 24,
    backgroundColor: colors.canvas,
  },
  heldTitle: { ...typography.title, color: colors.text },
  heldMessage: { ...typography.body, color: colors.textMuted, marginBottom: 14 },
  floating: { position: 'absolute', start: 12, end: 12, gap: 8, zIndex: 25 },
  top: { position: 'absolute', top: 0, start: 0, end: 0, zIndex: 20 },
  bottom: { position: 'absolute', bottom: 0, start: 0, end: 0, zIndex: 20 },
  banners: { paddingHorizontal: 12, paddingTop: 8, gap: 8 },
}));
