import { useCallback, useEffect, useMemo } from 'react';
import type {
  AudioOnlyState,
  FileUploadEntry,
  MeetClient,
  MeetClientState,
  MeetingConnectionState,
  MeetingErrorState,
  MeetingRecordingState,
  NetworkQualitySnapshot,
  PeerRemoteStreams,
  TileViewport,
} from '@scriptechn/meet-client-core';
import type { ChatMessage, ParticipantSnapshot } from '@scriptechn/meet-protocol';
import {
  shallowEqual,
  useMeetSelector,
  useMeetingInternalContext,
} from './context.js';
import {
  resolvePanels,
  resolveSlotEntries,
  resolveToolbarItems,
  type MeetingPluginContext,
  type PluginRegistryValue,
  type ResolvedPanel,
  type ResolvedToolbarItem,
  type SlotId,
} from './plugins.js';

// --- Stable Module-Level Slice Selectors (Zero Closure Allocations) ---

const selectMeetingSlice = (state: MeetClientState) => ({
  roomId: state.roomId,
  sessionId: state.sessionId,
  connectionState: state.connectionState,
  locked: state.locked,
  encryptionActive: state.encryptionActive,
  error: state.error,
  endedReason: state.endedReason,
});

const selectParticipantsSlice = (state: MeetClientState) => ({
  me: state.me,
  participants: state.participants,
  lobbyPeers: state.lobbyPeers,
  activeSpeakerPeerId: state.activeSpeakerPeerId,
  remoteStreams: state.remoteStreams,
  remoteStreamsByPeer: state.remoteStreamsByPeer,
});

const selectLocalMediaSlice = (state: MeetClientState) => ({
  localTracks: state.localTracks,
  localStreams: state.localStreams,
  micMuted: state.micMuted,
  camOff: state.camOff,
  screenSharing: state.screenSharing,
  noiseSuppressionEnabled: state.noiseSuppressionEnabled,
});

const selectChatSlice = (state: MeetClientState) => ({
  messages: state.messages,
  uploads: state.uploads,
  typingPeers: state.typingPeers,
  encryptionActive: state.encryptionActive,
});

const selectRecording = (state: MeetClientState): MeetingRecordingState => state.recording;

const selectActiveSpeaker = (state: MeetClientState): string | null => state.activeSpeakerPeerId;

const selectAudioOnly = (state: MeetClientState): AudioOnlyState => state.audioOnly;

const selectNetworkQuality = (state: MeetClientState): NetworkQualitySnapshot =>
  state.networkQuality;

function areResolvedPanelsEqual(
  a: readonly ResolvedPanel[],
  b: readonly ResolvedPanel[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const pa = a[i]!;
    const pb = b[i]!;
    if (
      pa.id !== pb.id ||
      pa.pluginId !== pb.pluginId ||
      pa.isActive !== pb.isActive ||
      pa.isMounted !== pb.isMounted ||
      !Object.is(pa.badgeValue, pb.badgeValue) ||
      pa.component !== pb.component
    ) {
      return false;
    }
  }
  return true;
}

function areResolvedToolbarEqual(
  a: readonly ResolvedToolbarItem[],
  b: readonly ResolvedToolbarItem[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ia = a[i]!;
    const ib = b[i]!;
    if (
      ia.id !== ib.id ||
      ia.pluginId !== ib.pluginId ||
      ia.isActive !== ib.isActive ||
      ia.isDisabled !== ib.isDisabled ||
      !Object.is(ia.badgeValue, ib.badgeValue) ||
      ia.placement !== ib.placement ||
      ia.component !== ib.component
    ) {
      return false;
    }
  }
  return true;
}

const EMPTY_RESOLVED_PANELS: readonly ResolvedPanel[] = Object.freeze([]);
const EMPTY_RESOLVED_TOOLBAR: {
  readonly all: readonly ResolvedToolbarItem[];
  readonly primary: readonly ResolvedToolbarItem[];
  readonly overflow: readonly ResolvedToolbarItem[];
} = Object.freeze({
  all: Object.freeze([]),
  primary: Object.freeze([]),
  overflow: Object.freeze([]),
});
const EMPTY_PLUGIN_RESOLUTION = Object.freeze({
  panels: EMPTY_RESOLVED_PANELS,
  toolbar: EMPTY_RESOLVED_TOOLBAR,
});

// --- Domain Hooks (Selector-Isolated) ---

export interface UseMeetingResult {
  readonly connectionState: MeetingConnectionState;
  readonly roomId: string | null;
  readonly sessionId: string | null;
  readonly locked: boolean;
  readonly error: MeetingErrorState | null;
  readonly endedReason: string | null;
  readonly encryptionActive: boolean;
  readonly client: MeetClient;
  readonly join: MeetingPluginContext['commands']['join'];
  readonly leave: MeetingPluginContext['commands']['leave'];
  readonly setHeld: MeetingPluginContext['commands']['setHeld'];
  readonly lock: MeetingPluginContext['commands']['lockRoom'];
  readonly unlock: MeetingPluginContext['commands']['unlockRoom'];
  readonly closeRoom: MeetingPluginContext['commands']['closeRoom'];
}

export function useMeeting(): UseMeetingResult {
  const { client, commands } = useMeetingInternalContext();
  const slice = useMeetSelector(selectMeetingSlice, shallowEqual);

  return useMemo(
    () => ({
      connectionState: slice.connectionState,
      roomId: slice.roomId,
      sessionId: slice.sessionId,
      locked: slice.locked,
      error: slice.error,
      endedReason: slice.endedReason,
      encryptionActive: slice.encryptionActive,
      client,
      join: commands.join,
      leave: commands.leave,
      setHeld: commands.setHeld,
      lock: commands.lockRoom,
      unlock: commands.unlockRoom,
      closeRoom: commands.closeRoom,
    }),
    [client, slice, commands],
  );
}

export interface UseParticipantsResult {
  readonly me: ParticipantSnapshot | null;
  readonly participants: readonly ParticipantSnapshot[];
  readonly participantsMap: Readonly<Record<string, ParticipantSnapshot>>;
  readonly lobbyPeers: readonly ParticipantSnapshot[];
  readonly lobbyPeersMap: Readonly<Record<string, ParticipantSnapshot>>;
  readonly activeSpeakerPeerId: string | null;
  readonly remoteStreams: MeetClient['store'] extends never
    ? never
    : ReturnType<MeetClient['getSnapshot']>['remoteStreams'];
  readonly remoteStreamsByPeer: ReturnType<MeetClient['getSnapshot']>['remoteStreamsByPeer'];
  readonly consumerScores: ReturnType<MeetClient['getSnapshot']>['consumerScores'];
  readonly admitLobbyPeer: MeetingPluginContext['commands']['admitLobbyPeer'];
  readonly rejectLobbyPeer: MeetingPluginContext['commands']['rejectLobbyPeer'];
  readonly mutePeer: MeetingPluginContext['commands']['mutePeer'];
  readonly stopPeerVideo: MeetingPluginContext['commands']['stopPeerVideo'];
  readonly kickPeer: MeetingPluginContext['commands']['kickPeer'];
}

export function useParticipants(): UseParticipantsResult {
  const { client, commands } = useMeetingInternalContext();
  const slice = useMeetSelector(selectParticipantsSlice, shallowEqual);

  const participants = useMemo(
    () => Object.values(slice.participants).sort((a, b) => a.joinedAt - b.joinedAt),
    [slice.participants],
  );

  const lobbyPeers = useMemo(
    () => Object.values(slice.lobbyPeers).sort((a, b) => a.joinedAt - b.joinedAt),
    [slice.lobbyPeers],
  );

  return useMemo(
    () => ({
      me: slice.me,
      participants,
      participantsMap: slice.participants,
      lobbyPeers,
      lobbyPeersMap: slice.lobbyPeers,
      activeSpeakerPeerId: slice.activeSpeakerPeerId,
      remoteStreams: slice.remoteStreams,
      remoteStreamsByPeer: slice.remoteStreamsByPeer,
      // Read live scores without subscribing `useParticipants` to high-frequency consumerScore ticks.
      // Components needing reactive quality meters should use `useConsumerScore(consumerId)`.
      get consumerScores() {
        return client.getSnapshot().consumerScores;
      },
      admitLobbyPeer: commands.admitLobbyPeer,
      rejectLobbyPeer: commands.rejectLobbyPeer,
      mutePeer: commands.mutePeer,
      stopPeerVideo: commands.stopPeerVideo,
      kickPeer: commands.kickPeer,
    }),
    [client, slice, participants, lobbyPeers, commands],
  );
}

export function useLocalMedia() {
  const { commands } = useMeetingInternalContext();
  const slice = useMeetSelector(selectLocalMediaSlice, shallowEqual);

  return useMemo(
    () => ({
      localTracks: slice.localTracks,
      localStreams: slice.localStreams,
      micMuted: slice.micMuted,
      camOff: slice.camOff,
      screenSharing: slice.screenSharing,
      noiseSuppressionEnabled: slice.noiseSuppressionEnabled,
      toggleMic: commands.toggleMic,
      toggleCam: commands.toggleCam,
      toggleScreenShare: commands.toggleScreenShare,
      toggleNoiseSuppression: commands.toggleNoiseSuppression,
      enableMic: commands.enableMic,
      disableMic: commands.disableMic,
      muteMic: commands.muteMic,
      unmuteMic: commands.unmuteMic,
      enableCam: commands.enableCam,
      disableCam: commands.disableCam,
      startScreenShare: commands.startScreenShare,
      stopScreenShare: commands.stopScreenShare,
      setNoiseSuppression: commands.setNoiseSuppression,
    }),
    [slice, commands],
  );
}

export interface ChatTypingPeer {
  readonly peerId: string;
  readonly displayName: string;
}

export interface UseChatResult {
  readonly messages: readonly ChatMessage[];
  readonly uploads: readonly FileUploadEntry[];
  readonly uploadsMap: Readonly<Record<string, FileUploadEntry>>;
  readonly typingPeers: readonly ChatTypingPeer[];
  readonly encryptionActive: boolean;
  readonly sendMessage: MeetingPluginContext['commands']['sendChatMessage'];
  readonly sendTyping: MeetingPluginContext['commands']['sendTyping'];
  readonly uploadFile: MeetingPluginContext['commands']['uploadFile'];
  readonly dismissUpload: MeetingPluginContext['commands']['dismissUpload'];
  readonly getDownloadUrl: MeetingPluginContext['commands']['getAttachmentDownloadUrl'];
  readonly loadHistory: MeetingPluginContext['commands']['getChatHistory'];
}

export function useChat(): UseChatResult {
  const { commands } = useMeetingInternalContext();
  const slice = useMeetSelector(selectChatSlice, shallowEqual);

  const uploads = useMemo(() => Object.values(slice.uploads), [slice.uploads]);
  const typingPeers = useMemo<readonly ChatTypingPeer[]>(
    () =>
      Object.values(slice.typingPeers)
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .map(({ peerId, displayName }) => ({ peerId, displayName })),
    [slice.typingPeers],
  );

  return useMemo(
    () => ({
      messages: slice.messages,
      uploads,
      uploadsMap: slice.uploads,
      typingPeers,
      encryptionActive: slice.encryptionActive,
      sendMessage: commands.sendChatMessage,
      sendTyping: commands.sendTyping,
      uploadFile: commands.uploadFile,
      dismissUpload: commands.dismissUpload,
      getDownloadUrl: commands.getAttachmentDownloadUrl,
      loadHistory: commands.getChatHistory,
    }),
    [slice.messages, uploads, slice.uploads, typingPeers, slice.encryptionActive, commands],
  );
}

export interface UseRecordingResult {
  readonly recording: MeetingRecordingState;
  readonly start: MeetingPluginContext['commands']['startRecording'];
  readonly stop: MeetingPluginContext['commands']['stopRecording'];
  readonly respondConsent: MeetingPluginContext['commands']['respondRecordingConsent'];
}

export function useRecording(): UseRecordingResult {
  const { commands } = useMeetingInternalContext();
  const recording = useMeetSelector(selectRecording);

  return useMemo(
    () => ({
      recording,
      start: commands.startRecording,
      stop: commands.stopRecording,
      respondConsent: commands.respondRecordingConsent,
    }),
    [recording, commands],
  );
}

// --- Fine-Grained High-Performance Tile & Badge Hooks ---

export interface UseAudioOnlyResult extends AudioOnlyState {
  /** Turning it off overrules the SDK's own switch for a minute. */
  readonly setAudioOnly: MeetingPluginContext['commands']['setAudioOnly'];
}

/**
 * Whether the call runs on audio only, and why: `network` when the SDK switched by itself on a weak
 * connection, `user` when it was asked to.
 */
export function useAudioOnly(): UseAudioOnlyResult {
  const { commands } = useMeetingInternalContext();
  const audioOnly = useMeetSelector(selectAudioOnly);
  return useMemo(
    () => ({ ...audioOnly, setAudioOnly: commands.setAudioOnly }),
    [audioOnly, commands],
  );
}

/** Subscribes ONLY to `state.activeSpeakerPeerId`. */
export function useActiveSpeaker(): string | null {
  return useMeetSelector(selectActiveSpeaker);
}

/**
 * Subscribes ONLY to `state.networkQuality` via `useSyncExternalStore`.
 * Incurs ZERO re-renders on unrelated state updates (chat, participants, activeSpeaker, etc.).
 */
export function useNetworkQuality(): NetworkQualitySnapshot {
  return useMeetSelector(selectNetworkQuality);
}

/** Subscribes ONLY to a single peer's live normalized voice activity level (`0..1`). */
export function useAudioLevel(peerId: string | undefined): number {
  const selector = useCallback(
    (state: MeetClientState): number => (peerId ? (state.audioLevels[peerId] ?? 0) : 0),
    [peerId],
  );
  return useMeetSelector(selector);
}

/** Subscribes ONLY to a single consumer's numeric quality score (`0..10`). */
export function useConsumerScore(consumerId: string | undefined): number | undefined {
  const selector = useCallback(
    (state: MeetClientState): number | undefined =>
      consumerId ? state.consumerScores[consumerId]?.score : undefined,
    [consumerId],
  );
  return useMeetSelector(selector);
}

/** Subscribes ONLY to a single participant snapshot by `peerId`. */
export function useParticipant(peerId: string | undefined): ParticipantSnapshot | undefined {
  const selector = useCallback(
    (state: MeetClientState): ParticipantSnapshot | undefined =>
      peerId ? state.participants[peerId] : undefined,
    [peerId],
  );
  return useMeetSelector(selector);
}

/** Subscribes ONLY to a single peer's grouped remote streams (`audio`, `video`, `screen`, `screenAudio`). */
export function usePeerRemoteStreams(peerId: string | undefined): PeerRemoteStreams | undefined {
  const selector = useCallback(
    (state: MeetClientState): PeerRemoteStreams | undefined =>
      peerId ? state.remoteStreamsByPeer[peerId] : undefined,
    [peerId],
  );
  return useMeetSelector(selector);
}

// --- Plugin & Viewport Hooks ---

export function usePluginContext(): MeetingPluginContext {
  return useMeetingInternalContext().pluginContext;
}

export function usePluginRegistry(): PluginRegistryValue {
  const {
    plugins,
    panelState,
    pluginContext,
    openPanel,
    closePanel,
    togglePanel,
    unmountPanel,
    evaluateBeforeJoin,
    evaluateBeforeRecordingStart,
  } = useMeetingInternalContext();

  const selectPluginResolution = useCallback(
    (state: MeetClientState) => {
      if (plugins.length === 0) {
        return EMPTY_PLUGIN_RESOLUTION;
      }
      const snapshotCtx: MeetingPluginContext = {
        state,
        metadata: pluginContext.metadata,
        commands: pluginContext.commands,
        events: pluginContext.events,
        messages: pluginContext.messages,
      };
      return {
        panels: resolvePanels(plugins, snapshotCtx, panelState),
        toolbar: resolveToolbarItems(plugins, snapshotCtx),
      };
    },
    [plugins, pluginContext, panelState],
  );

  const isEqualResolution = useCallback(
    (
      prev: typeof EMPTY_PLUGIN_RESOLUTION,
      next: typeof EMPTY_PLUGIN_RESOLUTION,
    ): boolean =>
      areResolvedPanelsEqual(prev.panels, next.panels) &&
      areResolvedToolbarEqual(prev.toolbar.all, next.toolbar.all),
    [],
  );

  const resolved = useMeetSelector(selectPluginResolution, isEqualResolution);

  const mountedPanels = useMemo(
    () => resolved.panels.filter((p) => p.isMounted),
    [resolved.panels],
  );

  const activePanel = useMemo(
    () => resolved.panels.find((p) => p.isActive) ?? null,
    [resolved.panels],
  );

  const getSlot = useCallback(
    (slotId: SlotId) => resolveSlotEntries(plugins, slotId, pluginContext),
    [plugins, pluginContext],
  );

  return useMemo(
    () => ({
      plugins,
      panels: resolved.panels,
      mountedPanels,
      activePanel,
      toolbar: resolved.toolbar,
      activePanelId: panelState.activePanelId,
      openedPanels: panelState.openedPanels,
      getSlot,
      openPanel,
      closePanel,
      togglePanel,
      unmountPanel,
      runBeforeJoinGuards: evaluateBeforeJoin,
      runBeforeRecordingStartGuards: evaluateBeforeRecordingStart,
    }),
    [
      plugins,
      resolved.panels,
      mountedPanels,
      activePanel,
      resolved.toolbar,
      panelState.activePanelId,
      panelState.openedPanels,
      getSlot,
      openPanel,
      closePanel,
      togglePanel,
      unmountPanel,
      evaluateBeforeJoin,
      evaluateBeforeRecordingStart,
    ],
  );
}

/**
 * Reports a video tile's viewport dimensions & visibility to `MeetClient.setTileViewport`
 * so mediasoup automatically selects the optimal simulcast spatial layer.
 */
export function useViewportLayer(
  consumerId: string | null | undefined,
  dims: TileViewport | null | undefined,
): void {
  const { client } = useMeetingInternalContext();
  const width = dims?.width;
  const height = dims?.height;
  const visible = dims?.visible;

  useEffect(() => {
    if (!consumerId || width === undefined || height === undefined || visible === undefined) {
      return;
    }
    client.setTileViewport(consumerId, { width, height, visible });
  }, [client, consumerId, width, height, visible]);
}
