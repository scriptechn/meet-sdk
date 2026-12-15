import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import type {
  JoinMeetingOptions,
  MediaDeviceInfoLike,
  MediaStreamLike,
  MeetClient,
} from '@scriptechn/meet-client-core';
import {
  MeetingInternalContext,
  MeetingProvider,
  PluginErrorBoundary,
  PluginGuardRejectedError,
  PluginSlot,
  useLocalMedia,
  useMeeting,
  useParticipants,
  usePluginContext,
  usePluginRegistry,
  type MeetingPlugin,
  type PluginComponentProps,
  type ResolvedToolbarItem,
} from '@scriptechn/meet-react-core';
import { createBuiltInPlugins, type BuiltInPluginsConfig } from '../plugins/index.js';
import { WebPluginErrorFallback } from './PluginErrorFallback.js';
import { SidePanelDrawer } from './SidePanelDrawer.js';
import { VideoTile } from './VideoTile.js';

export interface MeetingScreenProps {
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
  readonly onJoin?: (opts: { audio: boolean; video: boolean }) => void | Promise<void>;
  /** Optional callback invoked after leaving the call. */
  readonly onLeave?: () => void | Promise<void>;
  /** Optional callback invoked when clicking Rejoin on the post-call screen. */
  readonly onRejoin?: () => void;
  readonly className?: string;
  readonly style?: CSSProperties;
}

function RemoteAudioElement({ stream }: { readonly stream: MediaStreamLike }): ReactNode {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.srcObject = stream as unknown as MediaStream;
    if (typeof el.play === 'function') {
      void el.play().catch(() => {
        // Browser may defer autoplay until user interaction
      });
    }
    return () => {
      el.srcObject = null;
    };
  }, [stream]);

  return <audio ref={audioRef} autoPlay playsInline />;
}

function formatDuration(seconds: number): string {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function ToolbarPluginButton({
  item,
  onPluginError,
}: {
  readonly item: ResolvedToolbarItem;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
}): ReactNode {
  const ctx = usePluginContext();

  if (item.component) {
    const CustomToolbarComponent = item.component as ComponentType<PluginComponentProps>;
    return (
      <PluginErrorBoundary
        pluginId={item.pluginId}
        surface={`toolbar:${item.id}`}
        fallback={WebPluginErrorFallback}
        onError={onPluginError}
      >
        <CustomToolbarComponent ctx={ctx} pluginId={item.pluginId} />
      </PluginErrorBoundary>
    );
  }

  const badge = item.badgeValue;
  const showBadge = badge !== null && badge !== undefined && badge !== false;

  return (
    <button
      type="button"
      className={`meet-toolbar__btn ${item.isActive ? 'meet-toolbar__btn--active' : ''}`}
      disabled={item.isDisabled}
      aria-pressed={item.isActive}
      data-toolbar-item={item.id}
      data-plugin-id={item.pluginId}
      onClick={() => {
        void Promise.resolve(item.onPress(ctx)).catch(() => {
          // Guard errors or RPC errors are handled by commands/state
        });
      }}
    >
      <span className="meet-toolbar__label">{item.label}</span>
      {showBadge && (
        <span className="meet-badge" data-toolbar-badge={item.id}>
          {badge === true ? '' : String(badge)}
        </span>
      )}
    </button>
  );
}

function DevicePickerPopover({
  onClose,
}: {
  readonly onClose: () => void;
}): ReactNode {
  const { enableMic, enableCam, disableMic, disableCam, micMuted, camOff } = useLocalMedia();
  const [devices, setDevices] = useState<MediaDeviceInfoLike[]>([]);
  const [selectedAudioId, setSelectedAudioId] = useState('');
  const [selectedVideoId, setSelectedVideoId] = useState('');
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const loadDevices = async () => {
      try {
        const mediaDevices =
          typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
        if (!mediaDevices?.enumerateDevices) {
          if (active) setDevices([]);
          return;
        }
        const list = await mediaDevices.enumerateDevices();
        if (!active) return;
        setDevices(
          list.map((d) => ({
            deviceId: d.deviceId,
            kind: d.kind,
            label: d.label,
            groupId: d.groupId,
          })),
        );
      } catch (err) {
        if (active) {
          setErrorText(err instanceof Error ? err.message : 'Unable to enumerate devices');
        }
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadDevices();
    return () => {
      active = false;
    };
  }, []);

  const audioInputs = devices.filter((d) => d.kind === 'audioinput');
  const videoInputs = devices.filter((d) => d.kind === 'videoinput');

  const handleAudioChange = async (deviceId: string) => {
    setSelectedAudioId(deviceId);
    setErrorText(null);
    try {
      if (!micMuted) {
        await disableMic();
      }
      await enableMic(deviceId ? { deviceId: { exact: deviceId } } : undefined);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Failed to switch microphone');
    }
  };

  const handleVideoChange = async (deviceId: string) => {
    setSelectedVideoId(deviceId);
    setErrorText(null);
    try {
      if (!camOff) {
        await disableCam();
      }
      await enableCam(deviceId ? { deviceId: { exact: deviceId } } : undefined);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Failed to switch camera');
    }
  };

  return (
    <div className="meet-popover" role="dialog" aria-label="Audio and video devices">
      <div className="meet-popover__header">
        <strong>Media Devices</strong>
        <button
          type="button"
          className="meet-btn meet-btn--subtle meet-btn--xs"
          onClick={onClose}
        >
          Close
        </button>
      </div>
      {loading ? (
        <p className="meet-popover__hint">Detecting devices…</p>
      ) : (
        <div className="meet-popover__body">
          <label className="meet-field">
            <span className="meet-field__label">Microphone</span>
            <select
              className="meet-select"
              value={selectedAudioId}
              onChange={(ev) => void handleAudioChange(ev.target.value)}
            >
              <option value="">System Default</option>
              {audioInputs.map((d, idx) => (
                <option key={d.deviceId || `mic-${idx}`} value={d.deviceId}>
                  {d.label || `Microphone ${idx + 1}`}
                </option>
              ))}
            </select>
          </label>
          <label className="meet-field">
            <span className="meet-field__label">Camera</span>
            <select
              className="meet-select"
              value={selectedVideoId}
              onChange={(ev) => void handleVideoChange(ev.target.value)}
            >
              <option value="">System Default</option>
              {videoInputs.map((d, idx) => (
                <option key={d.deviceId || `cam-${idx}`} value={d.deviceId}>
                  {d.label || `Camera ${idx + 1}`}
                </option>
              ))}
            </select>
          </label>
          {errorText && <p className="meet-inline-error">{errorText}</p>}
        </div>
      )}
    </div>
  );
}

interface InnerMeetingScreenProps {
  readonly title?: string;
  readonly joinOptions?: JoinMeetingOptions;
  readonly onJoin?: (opts: { audio: boolean; video: boolean }) => void | Promise<void>;
  readonly onLeave?: () => void | Promise<void>;
  readonly onRejoin?: () => void;
  readonly className?: string;
  readonly style?: CSSProperties;
}

function MeetingScreenInner({
  title,
  joinOptions,
  onJoin,
  onLeave,
  onRejoin,
  className,
  style,
}: InnerMeetingScreenProps): ReactNode {
  const internalCtx = useContext(MeetingInternalContext);
  const {
    connectionState,
    roomId,
    locked,
    error,
    endedReason,
    encryptionActive,
    join,
    leave,
  } = useMeeting();
  const {
    me,
    participants,
    activeSpeakerPeerId,
    remoteStreams,
    remoteStreamsByPeer,
    consumerScores,
  } = useParticipants();
  const {
    localStreams,
    micMuted,
    camOff,
    screenSharing,
    toggleMic,
    toggleCam,
    toggleScreenShare,
  } = useLocalMedia();
  const pluginContext = usePluginContext();
  const registry = usePluginRegistry();

  const onPluginError = internalCtx?.onPluginError;

  const [prejoinAudio, setPrejoinAudio] = useState(true);
  const [prejoinVideo, setPrejoinVideo] = useState(true);
  const [joinBusy, setJoinBusy] = useState(false);
  const [guardError, setGuardError] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [showDevices, setShowDevices] = useState(false);
  const [showOverflow, setShowOverflow] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  // Call duration timer while connected or held
  useEffect(() => {
    if (connectionState !== 'connected' && connectionState !== 'held') {
      if (connectionState === 'idle' || connectionState === 'prejoin') {
        setElapsedSeconds(0);
      }
      return;
    }
    const timer = setInterval(() => {
      setElapsedSeconds((s) => s + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [connectionState]);

  const handleJoinClick = useCallback(async () => {
    if (joinBusy) return;
    setJoinBusy(true);
    setGuardError(null);
    try {
      if (onJoin) {
        // Still evaluate beforeJoin guards even when host provides custom onJoin!
        const guard = await registry.runBeforeJoinGuards(joinOptions);
        if (!guard.allow) {
          throw new PluginGuardRejectedError(
            'beforeJoin',
            guard.blockedByPluginId,
            guard.reason,
          );
        }
        await onJoin({ audio: prejoinAudio, video: prejoinVideo });
      } else if (joinOptions) {
        await join({
          ...joinOptions,
          audio: prejoinAudio,
          video: prejoinVideo,
        });
      }
    } catch (err) {
      if (err instanceof PluginGuardRejectedError) {
        setGuardError(err.reason);
      } else {
        setGuardError(err instanceof Error ? err.message : 'Unable to join meeting');
      }
    } finally {
      setJoinBusy(false);
    }
  }, [joinBusy, onJoin, registry, joinOptions, prejoinAudio, prejoinVideo, join]);

  const handleLeaveClick = useCallback(async () => {
    try {
      await leave('user_left');
    } finally {
      await onLeave?.();
    }
  }, [leave, onLeave]);

  const handleMediaAction = useCallback(async (fn: () => Promise<unknown>) => {
    setMediaError(null);
    try {
      await fn();
    } catch (err) {
      setMediaError(err instanceof Error ? err.message : 'Media device action failed');
    }
  }, []);

  const remoteAudioStreams = useMemo(
    () =>
      Object.values(remoteStreams).filter(
        (entry) => entry.kind === 'audio' && !entry.paused && !entry.producerPaused,
      ),
    [remoteStreams],
  );

  // Build normalized tiles for local user, remote participants, and active screen shares
  const tiles = useMemo(() => {
    const result: Array<{
      readonly key: string;
      readonly peerId: string;
      readonly displayName: string;
      readonly role?: string;
      readonly avatarUrl?: string;
      readonly participant: (typeof participants)[number] | null;
      readonly stream: MediaStreamLike | null;
      readonly consumerId: string | null;
      readonly isLocal: boolean;
      readonly isScreenShare: boolean;
      readonly micMuted: boolean;
      readonly camOff: boolean;
      readonly paused: boolean;
      readonly isActiveSpeaker: boolean;
      readonly score?: number;
    }> = [];

    // Local screen share tile
    if (me && screenSharing && localStreams.screen) {
      result.push({
        key: `${me.peerId}:screen`,
        peerId: me.peerId,
        displayName: `${me.displayName}'s Screen`,
        role: me.role,
        participant: me,
        stream: localStreams.screen,
        consumerId: null,
        isLocal: true,
        isScreenShare: true,
        micMuted,
        camOff: false,
        paused: false,
        isActiveSpeaker: false,
      });
    }

    // Remote screen share tiles first (featured on stage)
    for (const peer of participants) {
      if (me && peer.peerId === me.peerId) continue;
      const peerStreams = remoteStreamsByPeer[peer.peerId];
      if (peerStreams?.screen) {
        const screenEntry = peerStreams.screen;
        result.push({
          key: `${peer.peerId}:screen:${screenEntry.consumerId}`,
          peerId: peer.peerId,
          displayName: `${peer.displayName}'s Screen`,
          role: peer.role,
          avatarUrl: peer.avatarUrl,
          participant: peer,
          stream: screenEntry.stream,
          consumerId: screenEntry.consumerId,
          isLocal: false,
          isScreenShare: true,
          micMuted: false,
          camOff: false,
          paused: screenEntry.paused || screenEntry.producerPaused,
          isActiveSpeaker: false,
          score: consumerScores[screenEntry.consumerId]?.score,
        });
      }
    }

    // Local camera tile
    if (me) {
      result.push({
        key: `${me.peerId}:local`,
        peerId: me.peerId,
        displayName: me.displayName,
        role: me.role,
        avatarUrl: me.avatarUrl,
        participant: me,
        stream: localStreams.webcam,
        consumerId: null,
        isLocal: true,
        isScreenShare: false,
        micMuted,
        camOff,
        paused: false,
        isActiveSpeaker: activeSpeakerPeerId === me.peerId,
      });
    }

    // Remote participant camera tiles
    for (const peer of participants) {
      if (me && peer.peerId === me.peerId) continue;
      const peerStreams = remoteStreamsByPeer[peer.peerId];
      const videoEntry = peerStreams?.video;
      const audioEntry = peerStreams?.audio;
      const peerMicMuted = !audioEntry || audioEntry.paused || audioEntry.producerPaused;
      const peerCamOff = !videoEntry;
      const peerPaused = Boolean(videoEntry && (videoEntry.paused || videoEntry.producerPaused));
      const score =
        (videoEntry ? consumerScores[videoEntry.consumerId]?.score : undefined) ??
        (audioEntry ? consumerScores[audioEntry.consumerId]?.score : undefined);

      result.push({
        key: `${peer.peerId}:video`,
        peerId: peer.peerId,
        displayName: peer.displayName,
        role: peer.role,
        avatarUrl: peer.avatarUrl,
        participant: peer,
        stream: videoEntry?.stream ?? null,
        consumerId: videoEntry?.consumerId ?? null,
        isLocal: false,
        isScreenShare: false,
        micMuted: peerMicMuted,
        camOff: peerCamOff,
        paused: peerPaused,
        isActiveSpeaker: activeSpeakerPeerId === peer.peerId,
        score,
      });
    }

    return result;
  }, [
    me,
    participants,
    remoteStreamsByPeer,
    consumerScores,
    localStreams.webcam,
    localStreams.screen,
    micMuted,
    camOff,
    screenSharing,
    activeSpeakerPeerId,
  ]);

  const stageSourceEntries = registry.getSlot('stage.source');
  const rootClasses = ['meet-root', className ?? ''].filter(Boolean).join(' ');

  // 1. Pre-Join View (`idle` / `prejoin` / `joining`)
  if (
    connectionState === 'idle' ||
    connectionState === 'prejoin' ||
    connectionState === 'joining'
  ) {
    return (
      <div
        className={`${rootClasses} meet-root--centered`}
        style={style}
        data-meeting-state={connectionState}
      >
        <div className="meet-card meet-prejoin" data-slot-container="prejoin">
          <div className="meet-prejoin__header">
            <h2 className="meet-prejoin__title">
              {title ?? (roomId ? `Room: ${roomId}` : 'Ready to join?')}
            </h2>
            <span className="meet-pill meet-pill--muted">
              {connectionState === 'joining' ? 'Connecting…' : 'Pre-call Check'}
            </span>
          </div>

          <div className="meet-prejoin__controls">
            <button
              type="button"
              className={`meet-btn ${prejoinAudio ? 'meet-btn--primary' : 'meet-btn--subtle'}`}
              onClick={() => setPrejoinAudio((v) => !v)}
              aria-pressed={prejoinAudio}
            >
              {prejoinAudio ? 'Mic: On' : 'Mic: Muted'}
            </button>
            <button
              type="button"
              className={`meet-btn ${prejoinVideo ? 'meet-btn--primary' : 'meet-btn--subtle'}`}
              onClick={() => setPrejoinVideo((v) => !v)}
              aria-pressed={prejoinVideo}
            >
              {prejoinVideo ? 'Camera: On' : 'Camera: Off'}
            </button>
          </div>

          <div className="meet-prejoin__slot" data-slot="prejoin.content">
            <PluginSlot slotId="prejoin.content" fallback={WebPluginErrorFallback} />
          </div>

          {guardError && (
            <div className="meet-inline-error" role="alert" data-guard-error="true">
              {guardError}
            </div>
          )}

          {error && (
            <div className="meet-inline-error" role="alert">
              {error.message}
            </div>
          )}

          {(joinOptions || onJoin) && (
            <div className="meet-prejoin__footer">
              <button
                type="button"
                className="meet-btn meet-btn--primary meet-btn--lg"
                disabled={joinBusy || connectionState === 'joining'}
                data-action="join-meeting"
                onClick={() => void handleJoinClick()}
              >
                {joinBusy || connectionState === 'joining' ? 'Joining…' : 'Join Call'}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  // 2. Waiting Lobby View (`lobby`)
  if (connectionState === 'lobby') {
    return (
      <div
        className={`${rootClasses} meet-root--centered`}
        style={style}
        data-meeting-state="lobby"
      >
        <div className="meet-card meet-lobby" data-slot-container="lobby">
          <div className="meet-lobby__spinner" aria-hidden="true" />
          <h2 className="meet-lobby__title">{title ?? 'Waiting in Lobby'}</h2>
          <p className="meet-lobby__subtitle">
            Please wait while the host admits you to {roomId ?? 'the meeting'}.
          </p>

          <div className="meet-lobby__slot" data-slot="lobby.content">
            <PluginSlot slotId="lobby.content" fallback={WebPluginErrorFallback} />
          </div>

          <button
            type="button"
            className="meet-btn meet-btn--danger"
            onClick={() => void handleLeaveClick()}
          >
            Leave Waiting Room
          </button>
        </div>
      </div>
    );
  }

  // 3. Post-Call View (`ended`)
  if (connectionState === 'ended') {
    return (
      <div
        className={`${rootClasses} meet-root--centered`}
        style={style}
        data-meeting-state="ended"
      >
        <div className="meet-card meet-postcall" data-slot-container="postcall">
          <h2 className="meet-postcall__title">{title ?? 'Call Ended'}</h2>
          <p className="meet-postcall__reason">
            {error
              ? `${error.code}: ${error.message}`
              : endedReason
                ? `Session ended (${endedReason.replace(/_/g, ' ')})`
                : 'You have left the meeting.'}
          </p>

          <div className="meet-postcall__slot" data-slot="postcall">
            <PluginSlot slotId="postcall" fallback={WebPluginErrorFallback} />
          </div>

          {onRejoin && (
            <button
              type="button"
              className="meet-btn meet-btn--primary"
              onClick={onRejoin}
            >
              Return to Lobby
            </button>
          )}
        </div>
      </div>
    );
  }

  // 4. Active In-Call View (`connected` / `reconnecting` / `held`)
  const permissions = me?.permissions ?? [];
  const canAudio = permissions.length === 0 || permissions.includes('media:audio');
  const canVideo = permissions.length === 0 || permissions.includes('media:video');
  const canScreen = permissions.includes('media:screen');

  const gridCountClass =
    tiles.length <= 1
      ? 'meet-grid--1'
      : tiles.length === 2
        ? 'meet-grid--2'
        : tiles.length <= 4
          ? 'meet-grid--4'
          : 'meet-grid--many';

  return (
    <div
      className={rootClasses}
      style={style}
      data-meeting-state={connectionState}
      data-room-id={roomId ?? ''}
    >
      {/* Hidden remote audio elements so remote participants are always heard */}
      <div className="meet-sr-only" aria-hidden="true">
        {remoteAudioStreams.map((entry) => (
          <RemoteAudioElement key={entry.consumerId} stream={entry.stream} />
        ))}
      </div>

      {/* Top Header: header.start | header.center | header.end */}
      <header className="meet-header">
        <div className="meet-header__start" data-slot="header.start">
          <span className="meet-header__title">{title ?? roomId ?? 'Meeting'}</span>
          {locked && <span className="meet-pill meet-pill--warning">Locked</span>}
          {encryptionActive && (
            <span className="meet-pill meet-pill--success" title="End-to-server AES-256-GCM envelope encryption active">
              Encrypted
            </span>
          )}
          <PluginSlot slotId="header.start" fallback={WebPluginErrorFallback} />
        </div>

        <div className="meet-header__center" data-slot="header.center">
          <span className="meet-header__timer" aria-label="Call duration">
            {formatDuration(elapsedSeconds)}
          </span>
          {connectionState === 'reconnecting' && (
            <span className="meet-pill meet-pill--warning">Reconnecting…</span>
          )}
          {connectionState === 'held' && (
            <span className="meet-pill meet-pill--warning">On Hold</span>
          )}
          <PluginSlot slotId="header.center" fallback={WebPluginErrorFallback} />
        </div>

        <div className="meet-header__end" data-slot="header.end">
          <PluginSlot slotId="header.end" fallback={WebPluginErrorFallback} />
        </div>
      </header>

      {/* Top Banner Slot: banner.top */}
      <div className="meet-banners" data-slot="banner.top">
        {connectionState === 'reconnecting' && (
          <div className="meet-banner meet-banner--warning" role="status">
            Connection interrupted — automatically resuming your session…
          </div>
        )}
        {mediaError && (
          <div className="meet-banner meet-banner--danger" role="alert">
            <span>{mediaError}</span>
            <button
              type="button"
              className="meet-btn meet-btn--subtle meet-btn--xs"
              onClick={() => setMediaError(null)}
            >
              Dismiss
            </button>
          </div>
        )}
        <PluginSlot slotId="banner.top" fallback={WebPluginErrorFallback} />
      </div>

      {/* Workspace Body: Main Stage + Resizable Side Panel Drawer */}
      <div className="meet-body">
        <main className="meet-stage" aria-label="Meeting video stage">
          {stageSourceEntries.length > 0 && (
            <div className="meet-stage__source" data-slot="stage.source">
              <PluginSlot slotId="stage.source" fallback={WebPluginErrorFallback} />
            </div>
          )}

          <div className={`meet-grid ${gridCountClass}`} data-video-grid="true">
            {tiles.length === 0 ? (
              <div className="meet-empty">
                <p>Waiting for participants to join…</p>
              </div>
            ) : (
              tiles.map((tile) => (
                <VideoTile
                  key={tile.key}
                  peerId={tile.peerId}
                  displayName={tile.displayName}
                  role={tile.role}
                  avatarUrl={tile.avatarUrl}
                  participant={tile.participant}
                  stream={tile.stream}
                  consumerId={tile.consumerId}
                  isLocal={tile.isLocal}
                  isScreenShare={tile.isScreenShare}
                  micMuted={tile.micMuted}
                  camOff={tile.camOff}
                  paused={tile.paused}
                  isActiveSpeaker={tile.isActiveSpeaker}
                  score={tile.score}
                />
              ))
            )}
          </div>

          <div className="meet-stage__overlay" data-slot="stage.overlay">
            <PluginSlot slotId="stage.overlay" fallback={WebPluginErrorFallback} />
          </div>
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
      </div>

      {/* Floating Plugin Layer: floating */}
      <div className="meet-floating" data-slot="floating">
        <PluginSlot slotId="floating" fallback={WebPluginErrorFallback} />
      </div>

      {/* Bottom Control Toolbar: Core Media Controls + toolbar.primary + toolbar.overflow */}
      <footer className="meet-toolbar" aria-label="Meeting controls">
        <div className="meet-toolbar__group meet-toolbar__group--media">
          <button
            type="button"
            className={`meet-toolbar__btn ${!micMuted ? 'meet-toolbar__btn--active' : 'meet-toolbar__btn--muted'}`}
            disabled={!canAudio}
            aria-pressed={!micMuted}
            data-control="mic"
            onClick={() => void handleMediaAction(() => toggleMic())}
          >
            <span className="meet-toolbar__label">{micMuted ? 'Unmute' : 'Mute'}</span>
          </button>

          <button
            type="button"
            className={`meet-toolbar__btn ${!camOff ? 'meet-toolbar__btn--active' : 'meet-toolbar__btn--muted'}`}
            disabled={!canVideo}
            aria-pressed={!camOff}
            data-control="cam"
            onClick={() => void handleMediaAction(() => toggleCam())}
          >
            <span className="meet-toolbar__label">{camOff ? 'Start Video' : 'Stop Video'}</span>
          </button>

          {canScreen && (
            <button
              type="button"
              className={`meet-toolbar__btn ${screenSharing ? 'meet-toolbar__btn--active' : ''}`}
              aria-pressed={screenSharing}
              data-control="screen"
              onClick={() => void handleMediaAction(() => toggleScreenShare())}
            >
              <span className="meet-toolbar__label">
                {screenSharing ? 'Stop Share' : 'Share Screen'}
              </span>
            </button>
          )}

          <div className="meet-toolbar__popover-anchor">
            <button
              type="button"
              className={`meet-toolbar__btn ${showDevices ? 'meet-toolbar__btn--active' : ''}`}
              aria-expanded={showDevices}
              data-control="devices"
              onClick={() => {
                setShowDevices((v) => !v);
                setShowOverflow(false);
              }}
            >
              <span className="meet-toolbar__label">Devices</span>
            </button>
            {showDevices && <DevicePickerPopover onClose={() => setShowDevices(false)} />}
          </div>
        </div>

        <div className="meet-toolbar__group meet-toolbar__group--plugins" data-slot="toolbar.primary">
          {registry.toolbar.primary.map((item) => (
            <ToolbarPluginButton
              key={`${item.pluginId}:${item.id}`}
              item={item}
              onPluginError={onPluginError}
            />
          ))}

          {registry.toolbar.overflow.length > 0 && (
            <div className="meet-toolbar__popover-anchor" data-slot="toolbar.overflow">
              <button
                type="button"
                className={`meet-toolbar__btn ${showOverflow ? 'meet-toolbar__btn--active' : ''}`}
                aria-expanded={showOverflow}
                data-control="overflow"
                onClick={() => {
                  setShowOverflow((v) => !v);
                  setShowDevices(false);
                }}
              >
                <span className="meet-toolbar__label">More</span>
              </button>

              {showOverflow && (
                <div className="meet-popover meet-popover--menu" role="menu">
                  {registry.toolbar.overflow.map((item) => (
                    <button
                      key={`${item.pluginId}:${item.id}`}
                      type="button"
                      role="menuitem"
                      className={`meet-menu-item ${item.isActive ? 'meet-menu-item--active' : ''}`}
                      disabled={item.isDisabled}
                      data-overflow-item={item.id}
                      onClick={() => {
                        setShowOverflow(false);
                        void Promise.resolve(item.onPress(pluginContext)).catch(() => {});
                      }}
                    >
                      <span>{item.label}</span>
                      {item.badgeValue !== null &&
                        item.badgeValue !== undefined &&
                        item.badgeValue !== false && (
                          <span className="meet-badge">
                            {item.badgeValue === true ? '' : String(item.badgeValue)}
                          </span>
                        )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="meet-toolbar__group meet-toolbar__group--leave">
          <button
            type="button"
            className="meet-btn meet-btn--danger"
            data-control="leave"
            onClick={() => void handleLeaveClick()}
          >
            Leave
          </button>
        </div>
      </footer>
    </div>
  );
}

const EMPTY_WEB_PLUGINS: readonly MeetingPlugin[] = Object.freeze([]);

/**
 * Drop-in, CSS-variable-themeable Web Meeting UI rendering all 13 plugin slots,
 * resizable `panel.side` drawer with `keepMounted: true` DOM preservation,
 * `toolbar.primary` / `toolbar.overflow`, and `PluginErrorBoundary` isolation.
 */
export function MeetingScreen({
  client,
  plugins = EMPTY_WEB_PLUGINS,
  builtInPlugins,
  metadata,
  onPluginError,
  title,
  joinOptions,
  onJoin,
  onLeave,
  onRejoin,
  className,
  style,
}: MeetingScreenProps): ReactNode {
  const existingProvider = useContext(MeetingInternalContext);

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
    <MeetingScreenInner
      title={title}
      joinOptions={joinOptions}
      onJoin={onJoin}
      onLeave={onLeave}
      onRejoin={onRejoin}
      className={className}
      style={style}
    />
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
