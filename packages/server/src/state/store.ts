import type { ChatMessage, ParticipantSnapshot } from '@scriptechn/meet-protocol';
import type {
  ConsumerRecord,
  PendingUploadRecord,
  ProducerRecord,
  RoomEventEnvelope,
  RoomRecord,
  RoomRecordingRecord,
  SessionRecord,
  TransportRecord,
  VerifiedFileRecord,
} from '../types.js';

export const DEFAULT_ROOM_TTL_SECONDS = 24 * 60 * 60;
export const DEFAULT_SESSION_TTL_SECONDS = 24 * 60 * 60;
export const DEFAULT_CHAT_HISTORY_MAX = 200;

export type RoomEventHandler = (envelope: RoomEventEnvelope) => void;

export interface RoomStateStore {
  // Room lifecycle & atomic locking
  getRoom(roomId: string): Promise<RoomRecord | null>;
  setRoom(room: RoomRecord, ttlSeconds?: number): Promise<void>;
  deleteRoom(roomId: string): Promise<void>;
  listRoomIdsByMediaNode(mediaNodeId: string): Promise<string[]>;
  acquireLock(lockKey: string, ownerToken: string, ttlMs: number): Promise<boolean>;
  releaseLock(lockKey: string, ownerToken: string): Promise<void>;

  // Sessions
  getSession(sessionId: string): Promise<SessionRecord | null>;
  /**
   * With `takesPlace` this becomes the session of its `peerId`, as `getPeerSessionId()` tells it.
   * Without it the place stays with the session that has it, so a late write of a replaced
   * session can't take it back.
   */
  setSession(session: SessionRecord, ttlSeconds?: number, takesPlace?: boolean): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  getPeerSessionId(roomId: string, peerId: string): Promise<string | null>;

  // Participants & lobby
  upsertParticipant(
    roomId: string,
    participant: ParticipantSnapshot,
    ttlSeconds?: number,
  ): Promise<void>;
  removeParticipant(roomId: string, peerId: string): Promise<void>;
  getParticipant(roomId: string, peerId: string): Promise<ParticipantSnapshot | null>;
  listParticipants(roomId: string): Promise<ParticipantSnapshot[]>;

  upsertLobbyPeer(
    roomId: string,
    participant: ParticipantSnapshot,
    ttlSeconds?: number,
  ): Promise<void>;
  removeLobbyPeer(roomId: string, peerId: string): Promise<void>;
  getLobbyPeer(roomId: string, peerId: string): Promise<ParticipantSnapshot | null>;
  listLobbyPeers(roomId: string): Promise<ParticipantSnapshot[]>;

  // Media objects
  setTransport(record: TransportRecord, ttlSeconds?: number): Promise<void>;
  getTransport(roomId: string, transportId: string): Promise<TransportRecord | null>;
  deleteTransport(roomId: string, transportId: string): Promise<void>;
  listTransports(roomId: string, peerId?: string): Promise<TransportRecord[]>;

  setProducer(record: ProducerRecord, ttlSeconds?: number): Promise<void>;
  getProducer(roomId: string, producerId: string): Promise<ProducerRecord | null>;
  deleteProducer(roomId: string, producerId: string): Promise<void>;
  listProducers(roomId: string, peerId?: string): Promise<ProducerRecord[]>;

  setConsumer(record: ConsumerRecord, ttlSeconds?: number): Promise<void>;
  getConsumer(roomId: string, consumerId: string): Promise<ConsumerRecord | null>;
  deleteConsumer(roomId: string, consumerId: string): Promise<void>;
  listConsumers(roomId: string, peerId?: string): Promise<ConsumerRecord[]>;

  // Pending & verified file uploads
  setPendingUpload(record: PendingUploadRecord, ttlSeconds: number): Promise<void>;
  getPendingUpload(roomId: string, fileId: string): Promise<PendingUploadRecord | null>;
  deletePendingUpload(roomId: string, fileId: string): Promise<void>;

  setVerifiedFile(record: VerifiedFileRecord, ttlSeconds?: number): Promise<void>;
  getVerifiedFile(roomId: string, fileId: string): Promise<VerifiedFileRecord | null>;

  // Bounded ephemeral chat history
  appendChatMessage(
    roomId: string,
    message: ChatMessage,
    maxMessages?: number,
    ttlSeconds?: number,
  ): Promise<void>;
  listChatMessages(
    roomId: string,
    opts?: { limit?: number; before?: number },
  ): Promise<ChatMessage[]>;

  // Recording state
  getRecording(roomId: string): Promise<RoomRecordingRecord | null>;
  setRecording(record: RoomRecordingRecord, ttlSeconds?: number): Promise<void>;
  deleteRecording(roomId: string): Promise<void>;
  /** Optional reverse lookup from recordingId -> roomId for cross-pod / post-room artifact events. */
  getRecordingRoomId?(recordingId: string): Promise<string | null>;

  /**
   * Optional: says a pod is alive for the next `ttlMs`. With both, a recording whose pod is gone is
   * noticed within seconds; without them, only after `staleSessionThresholdMs`.
   */
  touchPod?(podId: string, ttlMs: number): Promise<void>;
  isPodAlive?(podId: string): Promise<boolean>;

  // Cross-pod Pub/Sub
  publishRoomEvent(roomId: string, envelope: RoomEventEnvelope): Promise<void>;
  subscribeRoom(roomId: string, handler: RoomEventHandler): Promise<() => Promise<void>>;

  // Optional batch/pipeline operations for high-throughput stores (Redis pipeline / in-memory batch)
  getRoomSnapshotData?(
    roomId: string,
    includeLobby: boolean,
  ): Promise<{
    participants: ParticipantSnapshot[];
    lobbyPeers: ParticipantSnapshot[];
    producers: ProducerRecord[];
    recording: RoomRecordingRecord | null;
  }>;
  deleteMediaObjectsBatch?(
    roomId: string,
    ids: {
      producerIds?: readonly string[];
      consumerIds?: readonly string[];
      transportIds?: readonly string[];
    },
  ): Promise<void>;

  // Cleanup
  close(): Promise<void>;
}
