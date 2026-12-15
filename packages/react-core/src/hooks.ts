import { useEffect, useMemo } from 'react';
import type {
  FileUploadEntry,
  MeetClient,
  MeetingConnectionState,
  MeetingErrorState,
  MeetingRecordingState,
  TileViewport,
} from '@scriptechn/meet-client-core';
import type { ChatMessage, ParticipantSnapshot } from '@scriptechn/meet-protocol';
import { useMeetingInternalContext } from './context.js';
import type { MeetingPluginContext, PluginRegistryValue } from './plugins.js';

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
  const { client, state, pluginContext } = useMeetingInternalContext();
  return useMemo(
    () => ({
      connectionState: state.connectionState,
      roomId: state.roomId,
      sessionId: state.sessionId,
      locked: state.locked,
      error: state.error,
      endedReason: state.endedReason,
      encryptionActive: state.encryptionActive,
      client,
      join: pluginContext.commands.join,
      leave: pluginContext.commands.leave,
      setHeld: pluginContext.commands.setHeld,
      lock: pluginContext.commands.lockRoom,
      unlock: pluginContext.commands.unlockRoom,
      closeRoom: pluginContext.commands.closeRoom,
    }),
    [
      client,
      state.connectionState,
      state.roomId,
      state.sessionId,
      state.locked,
      state.error,
      state.endedReason,
      state.encryptionActive,
      pluginContext.commands,
    ],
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
  const { state, pluginContext } = useMeetingInternalContext();

  const participants = useMemo(
    () => Object.values(state.participants).sort((a, b) => a.joinedAt - b.joinedAt),
    [state.participants],
  );

  const lobbyPeers = useMemo(
    () => Object.values(state.lobbyPeers).sort((a, b) => a.joinedAt - b.joinedAt),
    [state.lobbyPeers],
  );

  return useMemo(
    () => ({
      me: state.me,
      participants,
      participantsMap: state.participants,
      lobbyPeers,
      lobbyPeersMap: state.lobbyPeers,
      activeSpeakerPeerId: state.activeSpeakerPeerId,
      remoteStreams: state.remoteStreams,
      remoteStreamsByPeer: state.remoteStreamsByPeer,
      consumerScores: state.consumerScores,
      admitLobbyPeer: pluginContext.commands.admitLobbyPeer,
      rejectLobbyPeer: pluginContext.commands.rejectLobbyPeer,
      mutePeer: pluginContext.commands.mutePeer,
      stopPeerVideo: pluginContext.commands.stopPeerVideo,
      kickPeer: pluginContext.commands.kickPeer,
    }),
    [
      state.me,
      participants,
      state.participants,
      lobbyPeers,
      state.lobbyPeers,
      state.activeSpeakerPeerId,
      state.remoteStreams,
      state.remoteStreamsByPeer,
      state.consumerScores,
      pluginContext.commands,
    ],
  );
}

export function useLocalMedia() {
  const { state, pluginContext } = useMeetingInternalContext();

  return useMemo(
    () => ({
      localTracks: state.localTracks,
      localStreams: state.localStreams,
      micMuted: state.micMuted,
      camOff: state.camOff,
      screenSharing: state.screenSharing,
      noiseSuppressionEnabled: state.noiseSuppressionEnabled,
      toggleMic: pluginContext.commands.toggleMic,
      toggleCam: pluginContext.commands.toggleCam,
      toggleScreenShare: pluginContext.commands.toggleScreenShare,
      toggleNoiseSuppression: pluginContext.commands.toggleNoiseSuppression,
      enableMic: pluginContext.commands.enableMic,
      disableMic: pluginContext.commands.disableMic,
      muteMic: pluginContext.commands.muteMic,
      unmuteMic: pluginContext.commands.unmuteMic,
      enableCam: pluginContext.commands.enableCam,
      disableCam: pluginContext.commands.disableCam,
      startScreenShare: pluginContext.commands.startScreenShare,
      stopScreenShare: pluginContext.commands.stopScreenShare,
      setNoiseSuppression: pluginContext.commands.setNoiseSuppression,
    }),
    [
      state.localTracks,
      state.localStreams,
      state.micMuted,
      state.camOff,
      state.screenSharing,
      state.noiseSuppressionEnabled,
      pluginContext.commands,
    ],
  );
}

export interface UseChatResult {
  readonly messages: readonly ChatMessage[];
  readonly uploads: readonly FileUploadEntry[];
  readonly uploadsMap: Readonly<Record<string, FileUploadEntry>>;
  readonly encryptionActive: boolean;
  readonly sendMessage: MeetingPluginContext['commands']['sendChatMessage'];
  readonly uploadFile: MeetingPluginContext['commands']['uploadFile'];
  readonly getDownloadUrl: MeetingPluginContext['commands']['getAttachmentDownloadUrl'];
  readonly loadHistory: MeetingPluginContext['commands']['getChatHistory'];
}

export function useChat(): UseChatResult {
  const { state, pluginContext } = useMeetingInternalContext();

  const uploads = useMemo(() => Object.values(state.uploads), [state.uploads]);

  return useMemo(
    () => ({
      messages: state.messages,
      uploads,
      uploadsMap: state.uploads,
      encryptionActive: state.encryptionActive,
      sendMessage: pluginContext.commands.sendChatMessage,
      uploadFile: pluginContext.commands.uploadFile,
      getDownloadUrl: pluginContext.commands.getAttachmentDownloadUrl,
      loadHistory: pluginContext.commands.getChatHistory,
    }),
    [state.messages, uploads, state.uploads, state.encryptionActive, pluginContext.commands],
  );
}

export interface UseRecordingResult {
  readonly recording: MeetingRecordingState;
  readonly start: MeetingPluginContext['commands']['startRecording'];
  readonly stop: MeetingPluginContext['commands']['stopRecording'];
  readonly respondConsent: MeetingPluginContext['commands']['respondRecordingConsent'];
}

export function useRecording(): UseRecordingResult {
  const { state, pluginContext } = useMeetingInternalContext();

  return useMemo(
    () => ({
      recording: state.recording,
      start: pluginContext.commands.startRecording,
      stop: pluginContext.commands.stopRecording,
      respondConsent: pluginContext.commands.respondRecordingConsent,
    }),
    [state.recording, pluginContext.commands],
  );
}

export function usePluginContext(): MeetingPluginContext {
  return useMeetingInternalContext().pluginContext;
}

export function usePluginRegistry(): PluginRegistryValue {
  return useMeetingInternalContext().registry;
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
