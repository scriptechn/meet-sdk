import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ErrorInfo,
  type ReactNode,
  type RefObject,
} from 'react';
import type { JoinMeetingOptions, MeetClient } from '@scriptechn/meet-client-core';
import {
  MeetingInternalContext,
  MeetingProvider,
  PluginGuardRejectedError,
  PluginSlot,
  describeFailure,
  describeMeetingError,
  useActiveSpeaker,
  useLocalMedia,
  useMeeting,
  useParticipants,
  usePluginContext,
  usePluginRegistry,
  type MeetingPlugin,
  type ResolvedToolbarItem,
} from '@scriptechn/meet-react-core';
import { useElementSize } from '../hooks/use-element-size.js';
import { useFullscreen } from '../hooks/use-fullscreen.js';
import { useShortcuts } from '../hooks/use-shortcuts.js';
import { useStageTiles } from '../hooks/use-stage-tiles.js';
import { createBuiltInPlugins, type BuiltInPluginsConfig } from '../plugins/index.js';
import type { StageLayoutMode } from '../stage-layout.js';
import { formatMeetLabel, getMeetThemeStyle, type MeetLabels } from '../theme.js';
import { cx } from '../utils.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { ControlDock, type ControlDockProps } from './ControlDock.js';
import type { DeviceKind } from './DeviceMenu.js';
import { HeaderBar } from './HeaderBar.js';
import { AlertTriangleIcon, XIcon } from './Icons.js';
import { MeetUiContext, useMeetUi, useMeetUiValue, type MeetUiOptions } from './MeetUi.js';
import { LowDataModeBanner } from './NetworkQualityBadge.js';
import { WebPluginErrorFallback } from './PluginErrorFallback.js';
import { PreJoinScreen, type MediaChoices } from './PreJoinScreen.js';
import { RemoteAudio } from './RemoteAudio.js';
import { SidePanelDrawer } from './SidePanelDrawer.js';
import { Stage } from './Stage.js';
import { LobbyScreen, PostCallScreen, joinFailureLabel } from './StatusScreens.js';

export interface MeetingJoinChoices {
  readonly audio: boolean;
  readonly video: boolean;
  readonly noiseSuppression?: boolean;
  /** Devices picked on the pre-join screen. Absent when the system default is used. */
  readonly audioConstraints?: MediaTrackConstraints;
  readonly videoConstraints?: MediaTrackConstraints;
}

export interface MeetingScreenProps extends MeetUiOptions {
  /** Optional `MeetClient`. When provided, `<MeetingScreen>` wraps itself in `<MeetingProvider>`. */
  readonly client?: MeetClient;
  /** Custom host plugins to register alongside enabled built-in plugins. */
  readonly plugins?: readonly MeetingPlugin<any>[];
  /**
   * Toggle or configure built-in plugins (`chat`, `participants`, `recording`).
   * All default to `true`; set any to `false` to replace with your own plugin.
   */
  readonly builtInPlugins?: BuiltInPluginsConfig;
  /** Host-defined opaque metadata exposed to all plugins via `ctx.metadata`. */
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Callback invoked when any plugin slot or panel throws inside `PluginErrorBoundary`. */
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  /** Optional meeting title displayed in the header. */
  readonly title?: string;
  /** Options passed to `commands.join()` when clicking Join on the prejoin screen. */
  readonly joinOptions?: JoinMeetingOptions;
  /** Optional custom handler invoked when clicking Join on the prejoin screen. */
  readonly onJoin?: (opts: MeetingJoinChoices) => void | Promise<void>;
  /** Optional callback invoked after leaving the call. */
  readonly onLeave?: () => void | Promise<void>;
  /** Optional callback invoked when clicking Rejoin on the post-call screen. */
  readonly onRejoin?: () => void;
  /**
   * Captures the camera and microphone on the pre-join screen, which makes the browser ask for
   * permission there (default: `true`). Set to `false` to ask only after joining.
   */
  readonly prejoinPreview?: boolean;
  /** `M` mic, `V` camera, `C` chat, `P` participants (default: `true`). */
  readonly keyboardShortcuts?: boolean;
  /**
   * When the session began by your own clock (epoch milliseconds or a `Date`). The time shown in the
   * call and the length after it then count from there, also after a rejoin. Without it they count
   * from when this person connected.
   */
  readonly sessionStartedAt?: number | Date | null;
  /** Shows the running time in the call and the length after it (default: `true`). */
  readonly showCallTimer?: boolean;
  /**
   * Shows the shield while chat messages are encrypted (default: `true`). Turn it off to describe
   * your encryption yourself: messages are encrypted to your server, not end to end.
   */
  readonly showEncryption?: boolean;
  /**
   * Offers "End for everyone" beside leaving to those with `room:close` (default: `true`). Turn it
   * off when your app ends the call its own way, with `closeRoom()`.
   */
  readonly showEndForEveryone?: boolean;
  /**
   * Your own control in place of the leave button, always in the bar and last in it. It then has to
   * offer leaving itself, with `leave()`. Leave it out, or pass `null`, for the built-in button.
   */
  readonly leaveControl?: ReactNode;
  /** Initial stage layout mode: `'auto'`, `'gallery'`, or `'speaker'` (default: `'auto'`). */
  readonly initialLayoutMode?: StageLayoutMode;
  readonly className?: string;
  readonly style?: CSSProperties;
}

type InnerMeetingScreenProps = Pick<
  MeetingScreenProps,
  | 'title'
  | 'joinOptions'
  | 'onJoin'
  | 'onLeave'
  | 'onRejoin'
  | 'prejoinPreview'
  | 'keyboardShortcuts'
  | 'sessionStartedAt'
  | 'showCallTimer'
  | 'showEncryption'
  | 'showEndForEveryone'
  | 'leaveControl'
  | 'initialLayoutMode'
  | 'className'
  | 'style'
>;

const toConstraints = (deviceId: string): MediaTrackConstraints | undefined =>
  deviceId ? { deviceId: { exact: deviceId } } : undefined;

function readDeviceId(track: unknown): string {
  const settings = (track as MediaStreamTrack | null)?.getSettings?.();
  return settings?.deviceId ?? '';
}

/** Why the browser gave no camera or microphone, in the host's words. */
function describeMediaFailure(
  err: unknown,
  kind: 'microphone' | 'camera',
  labels: MeetLabels,
): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return labels[`${kind}Blocked`];
  if (name === 'NotFoundError') return labels[`${kind}Missing`];
  return labels.mediaActionFailed;
}

/**
 * Wall-clock start and length of the current call. `startedAt` is `null` until it connects, then
 * the host's own start when it gave one.
 */
function useCallClock(
  connectionState: string,
  hostStart: number | null,
): {
  readonly startedAt: number | null;
  readonly durationSeconds: number | null;
} {
  const [clock, setClock] = useState<{ startedAt: number | null; endedAt: number | null }>({
    startedAt: null,
    endedAt: null,
  });

  useEffect(() => {
    if (connectionState === 'connected') {
      setClock((prev) =>
        prev.startedAt !== null && prev.endedAt === null
          ? prev
          : { startedAt: Date.now(), endedAt: null },
      );
    } else if (connectionState === 'ended') {
      setClock((prev) => (prev.endedAt === null ? { ...prev, endedAt: Date.now() } : prev));
    } else if (connectionState === 'idle' || connectionState === 'prejoin') {
      setClock({ startedAt: null, endedAt: null });
    }
  }, [connectionState]);

  const startedAt = clock.startedAt === null ? null : (hostStart ?? clock.startedAt);
  return {
    startedAt,
    durationSeconds:
      startedAt !== null && clock.endedAt !== null
        ? Math.max(0, Math.round((clock.endedAt - startedAt) / 1000))
        : null,
  };
}

function MeetingScreenInner({
  title,
  joinOptions,
  onJoin,
  onLeave,
  onRejoin,
  prejoinPreview = true,
  keyboardShortcuts = true,
  sessionStartedAt = null,
  showCallTimer = true,
  showEncryption = true,
  showEndForEveryone = true,
  leaveControl = null,
  initialLayoutMode = 'auto',
  className,
  style,
}: InnerMeetingScreenProps): ReactNode {
  const { labels, theme, dir } = useMeetUi();
  const internalCtx = useContext(MeetingInternalContext);
  const onPluginError = internalCtx?.onPluginError;

  const {
    client,
    connectionState,
    roomId,
    locked,
    error,
    endedReason,
    encryptionActive,
    join,
    leave,
    closeRoom,
  } = useMeeting();
  const { me, remoteStreams } = useParticipants();
  const {
    localTracks,
    micMuted,
    camOff,
    screenSharing,
    noiseSuppressionEnabled,
    toggleMic,
    toggleCam,
    toggleScreenShare,
    enableMic,
    disableMic,
    enableCam,
    disableCam,
    setNoiseSuppression,
  } = useLocalMedia();
  const pluginContext = usePluginContext();
  const registry = usePluginRegistry();
  const tiles = useStageTiles();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);
  const fullscreen = useFullscreen(rootRef);

  const [choices, setChoices] = useState<MediaChoices>(() => ({
    audio: joinOptions?.audio ?? true,
    video: joinOptions?.video ?? true,
    noiseSuppression: true,
    microphoneId: '',
    cameraId: '',
    speakerId: '',
  }));
  const [layoutMode, setLayoutMode] = useState<StageLayoutMode>(initialLayoutMode);
  const [pinnedKey, setPinnedKey] = useState<string | null>(null);
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingEnd, setConfirmingEnd] = useState(false);
  /** Media to switch on once the host admits us from the lobby. */
  const pendingMediaRef = useRef<MeetingJoinChoices | null>(null);

  const { startedAt, durationSeconds } = useCallClock(
    connectionState,
    sessionStartedAt === null ? null : Number(sessionStartedAt),
  );

  // Clear pin automatically if the pinned tile leaves the stage
  useEffect(() => {
    if (pinnedKey && !tiles.some((tile) => tile.key === pinnedKey)) {
      setPinnedKey(null);
    }
  }, [pinnedKey, tiles]);

  const pinnedPeerId = useMemo(() => {
    if (!pinnedKey) return null;
    const pinnedTile = tiles.find((tile) => tile.key === pinnedKey);
    return pinnedTile && !pinnedTile.isLocal ? pinnedTile.peerId : null;
  }, [pinnedKey, tiles]);

  const handleLayoutModeChange = useCallback((nextMode: StageLayoutMode) => {
    setLayoutMode(nextMode);
    if (nextMode === 'gallery') {
      setPinnedKey(null);
    }
  }, []);

  const handleTogglePin = useCallback((tileKey: string) => {
    setPinnedKey((current) => {
      if (current === tileKey) {
        return null;
      }
      setLayoutMode((mode) => (mode === 'gallery' ? 'speaker' : mode));
      return tileKey;
    });
  }, []);

  const updateChoices = useCallback((patch: Partial<MediaChoices>) => {
    setChoices((prev) => ({ ...prev, ...patch }));
  }, []);

  const runAction = useCallback(
    async (action: () => unknown, describe: (err: unknown) => string) => {
      setActionError(null);
      try {
        await action();
      } catch (err) {
        setActionError(describe(err));
      }
    },
    [],
  );

  const handleJoin = async (media: { audio: boolean; video: boolean }) => {
    if (joinBusy) return;
    setJoinBusy(true);
    setJoinError(null);

    const audioConstraints = toConstraints(choices.microphoneId) ?? joinOptions?.audioConstraints;
    const videoConstraints = toConstraints(choices.cameraId) ?? joinOptions?.videoConstraints;
    const selection: MeetingJoinChoices = {
      ...media,
      noiseSuppression: choices.noiseSuppression,
      ...(audioConstraints ? { audioConstraints } : {}),
      ...(videoConstraints ? { videoConstraints } : {}),
    };

    try {
      await setNoiseSuppression(choices.noiseSuppression).catch(() => {});
      if (onJoin) {
        // Still evaluate beforeJoin guards even when the host provides a custom onJoin
        const guard = await registry.runBeforeJoinGuards(joinOptions);
        if (!guard.allow) {
          throw new PluginGuardRejectedError('beforeJoin', guard.blockedByPluginId, guard.reason);
        }
        await onJoin(selection);
      } else if (joinOptions) {
        await join({ ...joinOptions, ...selection });
      }
      if (client.getSnapshot().connectionState === 'lobby') {
        pendingMediaRef.current = selection;
      }
    } catch (err) {
      setJoinError(describeFailure(err, joinFailureLabel(err, labels)));
    } finally {
      setJoinBusy(false);
    }
  };

  // The client joins the lobby without media, so apply the pre-join choices on admission
  useEffect(() => {
    if (connectionState === 'ended') pendingMediaRef.current = null;
    const pending = pendingMediaRef.current;
    if (connectionState !== 'connected' || !pending) return;
    pendingMediaRef.current = null;
    let kind: 'microphone' | 'camera' = 'microphone';
    void runAction(
      async () => {
        if (pending.audio) await enableMic(pending.audioConstraints);
        kind = 'camera';
        if (pending.video) await enableCam(pending.videoConstraints);
      },
      (err) => describeMediaFailure(err, kind, labels),
    );
  }, [connectionState, enableMic, enableCam, runAction, labels]);

  const handleLeave = async () => {
    try {
      await leave('user_left');
    } finally {
      await onLeave?.();
    }
  };

  const handleEndForEveryone = () => {
    setConfirmingEnd(false);
    void runAction(
      async () => {
        await closeRoom();
        await onLeave?.();
      },
      (err) => describeFailure(err, labels.actionFailed),
    );
  };

  const permissions = me?.permissions ?? [];
  const canAudio = permissions.length === 0 || permissions.includes('media:audio');
  const canVideo = permissions.length === 0 || permissions.includes('media:video');
  const canScreen = permissions.includes('media:screen');
  const canCloseRoom = showEndForEveryone && permissions.includes('room:close');

  const handleToggleMic = () =>
    void runAction(
      () => toggleMic(toConstraints(choices.microphoneId)),
      (err) => describeMediaFailure(err, 'microphone', labels),
    );
  const handleToggleCam = () =>
    void runAction(
      () => toggleCam(toConstraints(choices.cameraId)),
      (err) => describeMediaFailure(err, 'camera', labels),
    );
  const handleToggleNoiseSuppression = () =>
    void runAction(
      () => setNoiseSuppression(!noiseSuppressionEnabled),
      () => labels.mediaActionFailed,
    );
  const handleToggleScreen = () =>
    void runAction(
      async () => {
        try {
          await toggleScreenShare();
        } catch (err) {
          // Closing the browser's screen picker is a choice, not a failure
          if ((err as { name?: string } | null)?.name !== 'NotAllowedError') throw err;
        }
      },
      () => labels.mediaActionFailed,
    );

  const handleSelectDevice = (kind: DeviceKind, deviceId: string) => {
    if (kind === 'speaker') {
      updateChoices({ speakerId: deviceId });
      return;
    }
    const constraints = toConstraints(deviceId);
    void runAction(
      async () => {
        if (kind === 'microphone') {
          updateChoices({ microphoneId: deviceId });
          // Drop the old capture either way; never unmute someone who only changed device
          await disableMic();
          if (!micMuted) await enableMic(constraints);
        } else {
          updateChoices({ cameraId: deviceId });
          if (!camOff) {
            await disableCam();
            await enableCam(constraints);
          }
        }
      },
      (err) => describeMediaFailure(err, kind, labels),
    );
  };

  const handlePressItem = (item: ResolvedToolbarItem) =>
    void runAction(
      () => item.onPress(pluginContext),
      (err) => describeFailure(err, labels.actionFailed),
    );

  const pressBuiltIn = (pluginId: string, fallbackId: string) => {
    const item =
      registry.toolbar.all.find((i) => i.pluginId === pluginId) ??
      registry.toolbar.all.find((i) => i.id === fallbackId);
    return item && !item.isDisabled ? () => handlePressItem(item) : undefined;
  };

  const inCall =
    connectionState === 'connected' ||
    connectionState === 'reconnecting' ||
    connectionState === 'held';

  useShortcuts(keyboardShortcuts && inCall, {
    mic: canAudio ? handleToggleMic : undefined,
    camera: canVideo ? handleToggleCam : undefined,
    chat: pressBuiltIn('builtin:chat', 'chat'),
    participants: pressBuiltIn('builtin:participants', 'participants'),
  });

  const remoteAudio = useMemo(
    () =>
      Object.values(remoteStreams).filter(
        (entry) => entry.kind === 'audio' && !entry.paused && !entry.producerPaused,
      ),
    [remoteStreams],
  );

  const renderRoot = (variant: 'call' | 'page', children: ReactNode) => (
    <div
      ref={rootRef}
      className={cx('meet-root', variant === 'page' && 'meet-root--page', className)}
      style={theme ? { ...getMeetThemeStyle(theme), ...style } : style}
      dir={dir}
      data-meet-theme={theme?.name}
      data-meeting-state={connectionState}
      data-room-id={roomId ?? ''}
    >
      {children}
    </div>
  );

  if (
    connectionState === 'idle' ||
    connectionState === 'prejoin' ||
    connectionState === 'joining'
  ) {
    const connectionError = error && describeMeetingError(error, joinFailureLabel(error, labels));
    const errors = [
      ...(joinError ? [{ id: 'guard', message: joinError }] : []),
      ...(connectionError && connectionError !== joinError
        ? [{ id: 'connection', message: connectionError }]
        : []),
    ];
    return renderRoot(
      'page',
      <PreJoinScreen
        title={
          title ??
          (roomId
            ? formatMeetLabel(labels.prejoinRoomTitle, { room: roomId })
            : labels.prejoinTitle)
        }
        choices={choices}
        onChoicesChange={updateChoices}
        previewEnabled={prejoinPreview}
        shortcutsEnabled={keyboardShortcuts}
        joining={joinBusy || connectionState === 'joining'}
        errors={errors}
        onJoin={joinOptions || onJoin ? (media) => void handleJoin(media) : undefined}
      />,
    );
  }

  if (connectionState === 'lobby') {
    return renderRoot(
      'page',
      <LobbyScreen title={title} roomId={roomId} onLeave={() => void handleLeave()} />,
    );
  }

  if (connectionState === 'ended') {
    return renderRoot(
      'page',
      <PostCallScreen
        title={title}
        error={error}
        reason={endedReason}
        durationSeconds={showCallTimer ? durationSeconds : null}
        connected={startedAt !== null}
        onRejoin={onRejoin}
      />,
    );
  }

  const hasStageSource = registry.getSlot('stage.source').length > 0;

  return renderRoot(
    'call',
    <>
      {/* Remote audio lives outside the tiles so layout changes never interrupt it */}
      <PreferredVideoPeerSync
        client={client}
        localPeerId={me?.peerId ?? null}
        pinnedPeerId={pinnedPeerId}
      />
      <div className="meet-sr-only" aria-hidden="true">
        {remoteAudio.map((entry) => (
          <RemoteAudio
            key={entry.consumerId}
            stream={entry.stream}
            speakerId={choices.speakerId}
          />
        ))}
      </div>

      <main
        ref={stageRef}
        className={cx('meet-stage', hasStageSource && 'meet-stage--with-source')}
        aria-label={labels.stage}
      >
        {hasStageSource && (
          <div className="meet-stage__source" data-slot="stage.source">
            <PluginSlot slotId="stage.source" fallback={WebPluginErrorFallback} />
          </div>
        )}

        <Stage
          tiles={tiles}
          layoutMode={layoutMode}
          pinnedKey={pinnedKey}
          onTogglePin={handleTogglePin}
        />

        <div className="meet-stage__overlay" data-slot="stage.overlay">
          <PluginSlot slotId="stage.overlay" fallback={WebPluginErrorFallback} />
        </div>

        <HeaderBar
          title={title ?? roomId ?? labels.meeting}
          connectionState={connectionState}
          connectedAt={startedAt}
          showTimer={showCallTimer}
          locked={locked}
          encryptionActive={showEncryption && encryptionActive}
          layoutMode={layoutMode}
          onLayoutModeChange={handleLayoutModeChange}
        />

        <div className="meet-banners" data-slot="banner.top">
          {connectionState === 'reconnecting' && (
            <div className="meet-banner" role="status">
              <span className="meet-spinner" aria-hidden="true" />
              <span>{labels.reconnectingBanner}</span>
            </div>
          )}
          <LowDataModeBanner />
          {actionError && (
            <div className="meet-banner meet-banner--danger" role="alert">
              <AlertTriangleIcon size={18} />
              <span>{actionError}</span>
              <button
                type="button"
                className="meet-icon-btn"
                aria-label={labels.dismiss}
                title={labels.dismiss}
                onClick={() => setActionError(null)}
              >
                <XIcon size={16} />
              </button>
            </div>
          )}
          <PluginSlot slotId="banner.top" fallback={WebPluginErrorFallback} />
        </div>

        <div className="meet-floating" data-slot="floating">
          <PluginSlot slotId="floating" fallback={WebPluginErrorFallback} />
        </div>

        <DockWithWidth
          stageRef={stageRef}
          shortcutsEnabled={keyboardShortcuts}
          micMuted={micMuted}
          camOff={camOff}
          screenSharing={screenSharing}
          noiseSuppressionEnabled={noiseSuppressionEnabled}
          canAudio={canAudio}
          canVideo={canVideo}
          canScreen={canScreen}
          selectedDevices={{
            microphone: readDeviceId(localTracks.mic) || choices.microphoneId,
            camera: readDeviceId(localTracks.webcam) || choices.cameraId,
            speaker: choices.speakerId,
          }}
          onToggleMic={handleToggleMic}
          onToggleCam={handleToggleCam}
          onToggleScreen={handleToggleScreen}
          onToggleNoiseSuppression={handleToggleNoiseSuppression}
          onSelectDevice={handleSelectDevice}
          onPressItem={handlePressItem}
          onLeave={() => void handleLeave()}
          onEndForEveryone={canCloseRoom ? () => setConfirmingEnd(true) : undefined}
          leaveControl={leaveControl}
          fullscreen={fullscreen}
          onPluginError={onPluginError}
        />

        {confirmingEnd && canCloseRoom && (
          <ConfirmDialog
            title={labels.endForEveryone}
            body={labels.endForEveryoneBody}
            confirmLabel={labels.endForEveryone}
            onConfirm={handleEndForEveryone}
            onCancel={() => setConfirmingEnd(false)}
          />
        )}
      </main>

      <SidePanelDrawer
        panels={registry.panels}
        mountedPanels={registry.mountedPanels}
        activePanel={registry.activePanel}
        pluginContext={pluginContext}
        onSelectPanel={registry.openPanel}
        onClosePanel={() => registry.closePanel()}
        onPluginError={onPluginError}
      />
    </>,
  );
}

/**
 * Isolated leaf effect syncing mediasoup consumer video priority with the pinned peer
 * or active remote speaker without causing stage re-renders.
 */
function PreferredVideoPeerSync({
  client,
  localPeerId,
  pinnedPeerId,
}: {
  readonly client: MeetClient;
  readonly localPeerId: string | null;
  readonly pinnedPeerId: string | null;
}): ReactNode {
  const activeSpeakerPeerId = useActiveSpeaker();
  const activeRemoteSpeaker =
    activeSpeakerPeerId && activeSpeakerPeerId !== localPeerId ? activeSpeakerPeerId : null;
  const preferredPeerId = pinnedPeerId ?? activeRemoteSpeaker;

  useEffect(() => {
    void client.setPreferredVideoPeer(preferredPeerId).catch(() => {});
  }, [client, preferredPeerId]);

  useEffect(() => {
    return () => {
      void client.setPreferredVideoPeer(null).catch(() => {});
    };
  }, [client]);

  return null;
}

/** Measures the stage here so resizing re-renders the dock only. */
function DockWithWidth({
  stageRef,
  ...props
}: Omit<ControlDockProps, 'stageWidth'> & {
  readonly stageRef: RefObject<HTMLElement | null>;
}): ReactNode {
  const size = useElementSize(stageRef);
  return <ControlDock stageWidth={size?.width ?? null} {...props} />;
}

const EMPTY_WEB_PLUGINS: readonly MeetingPlugin[] = Object.freeze([]);

/**
 * Drop-in, white-label Web Meeting UI rendering all 13 plugin slots,
 * resizable `panel.side` drawer with `keepMounted: true` DOM preservation,
 * `toolbar.primary` / `toolbar.overflow`, and `PluginErrorBoundary` isolation.
 *
 * Theme, brand, labels and direction can change at any time without remounting the call.
 */
export function MeetingScreen({
  client,
  plugins = EMPTY_WEB_PLUGINS,
  builtInPlugins,
  metadata,
  onPluginError,
  theme,
  brand,
  labels,
  roleLabels,
  formatters,
  dir,
  ...screenProps
}: MeetingScreenProps): ReactNode {
  const existingProvider = useContext(MeetingInternalContext);
  const ui = useMeetUiValue({ theme, brand, labels, roleLabels, formatters, dir });

  const builtInKey = JSON.stringify({
    chat: builtInPlugins?.chat ?? true,
    participants: builtInPlugins?.participants ?? true,
    recording: builtInPlugins?.recording ?? true,
  });

  const resolvedBuiltIns = useMemo(
    () => createBuiltInPlugins(builtInPlugins),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [builtInKey],
  );

  const mergedPlugins = useMemo(
    () => [...resolvedBuiltIns, ...plugins],
    [resolvedBuiltIns, plugins],
  );

  const inner = (
    <MeetUiContext.Provider value={ui}>
      <MeetingScreenInner {...screenProps} />
    </MeetUiContext.Provider>
  );

  if (client) {
    return (
      <MeetingProvider
        client={client}
        plugins={mergedPlugins}
        metadata={metadata}
        onPluginError={onPluginError}
      >
        {inner}
      </MeetingProvider>
    );
  }

  if (!existingProvider) {
    throw new Error(
      '<MeetingScreen> requires either a `client` prop or an enclosing <MeetingProvider>.',
    );
  }

  return inner;
}
