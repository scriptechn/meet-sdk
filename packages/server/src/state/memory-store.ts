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
import {
  DEFAULT_CHAT_HISTORY_MAX,
  DEFAULT_ROOM_TTL_SECONDS,
  DEFAULT_SESSION_TTL_SECONDS,
  type RoomEventHandler,
  type RoomStateStore,
} from './store.js';

interface Expiring<T> {
  value: T;
  expiresAt: number;
}

interface LockEntry {
  ownerToken: string;
  expiresAt: number;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * In-process cross-pod event bus for unit tests and single-node development.
 * Serializes envelopes via JSON to match Redis Pub/Sub isolation semantics.
 */
export class MemoryEventBus {
  private readonly listeners = new Map<string, Set<RoomEventHandler>>();

  publish(roomId: string, envelope: RoomEventEnvelope): void {
    const handlers = this.listeners.get(roomId);
    if (!handlers || handlers.size === 0) return;
    const serialized = JSON.stringify(envelope);
    for (const handler of [...handlers]) {
      queueMicrotask(() => {
        try {
          handler(JSON.parse(serialized) as RoomEventEnvelope);
        } catch {
          // Isolate handler failures from other subscribers
        }
      });
    }
  }

  subscribe(roomId: string, handler: RoomEventHandler): () => void {
    let set = this.listeners.get(roomId);
    if (!set) {
      set = new Set();
      this.listeners.set(roomId, set);
    }
    set.add(handler);
    return () => {
      const current = this.listeners.get(roomId);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.listeners.delete(roomId);
      }
    };
  }

  clear(): void {
    this.listeners.clear();
  }
}

export interface MemoryRoomStateStoreOptions {
  eventBus?: MemoryEventBus;
}

/**
 * In-memory RoomStateStore implementation suitable for unit tests, multi-pod simulation
 * (by sharing one MemoryRoomStateStore + MemoryEventBus across multiple MeetingServer instances),
 * and single-node local development.
 */
export class MemoryRoomStateStore implements RoomStateStore {
  readonly eventBus: MemoryEventBus;

  private readonly rooms = new Map<string, Expiring<RoomRecord>>();
  private readonly nodeRooms = new Map<string, Set<string>>();
  private readonly podsAliveUntil = new Map<string, number>();
  private readonly locks = new Map<string, LockEntry>();
  private readonly sessions = new Map<string, Expiring<SessionRecord>>();
  private readonly peerSessions = new Map<string, Map<string, string>>();
  private readonly participants = new Map<string, Map<string, Expiring<ParticipantSnapshot>>>();
  private readonly lobbyPeers = new Map<string, Map<string, Expiring<ParticipantSnapshot>>>();
  private readonly transports = new Map<string, Map<string, Expiring<TransportRecord>>>();
  private readonly producers = new Map<string, Map<string, Expiring<ProducerRecord>>>();
  private readonly consumers = new Map<string, Map<string, Expiring<ConsumerRecord>>>();
  private readonly pendingUploads = new Map<string, Map<string, Expiring<PendingUploadRecord>>>();
  private readonly verifiedFiles = new Map<string, Map<string, Expiring<VerifiedFileRecord>>>();
  private readonly chatMessages = new Map<string, Expiring<ChatMessage[]>>();
  private readonly recordings = new Map<string, Expiring<RoomRecordingRecord>>();
  private readonly recordingRooms = new Map<string, Expiring<string>>();

  constructor(options?: MemoryRoomStateStoreOptions) {
    this.eventBus = options?.eventBus ?? new MemoryEventBus();
  }

  private isExpired(expiresAt: number): boolean {
    return Date.now() >= expiresAt;
  }

  private expiryFromSeconds(ttlSeconds: number): number {
    return Date.now() + ttlSeconds * 1000;
  }

  private getOrCreateMap<V>(outer: Map<string, Map<string, V>>, key: string): Map<string, V> {
    let inner = outer.get(key);
    if (!inner) {
      inner = new Map();
      outer.set(key, inner);
    }
    return inner;
  }

  // --- Room lifecycle & locking ---

  async getRoom(roomId: string): Promise<RoomRecord | null> {
    const entry = this.rooms.get(roomId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      this.rooms.delete(roomId);
      return null;
    }
    return clone(entry.value);
  }

  async setRoom(room: RoomRecord, ttlSeconds = DEFAULT_ROOM_TTL_SECONDS): Promise<void> {
    const existing = this.rooms.get(room.roomId);
    if (existing && existing.value.mediaNodeId !== room.mediaNodeId) {
      const prevSet = this.nodeRooms.get(existing.value.mediaNodeId);
      if (prevSet) {
        prevSet.delete(room.roomId);
        if (prevSet.size === 0) {
          this.nodeRooms.delete(existing.value.mediaNodeId);
        }
      }
    }
    this.rooms.set(room.roomId, {
      value: clone(room),
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
    let set = this.nodeRooms.get(room.mediaNodeId);
    if (!set) {
      set = new Set();
      this.nodeRooms.set(room.mediaNodeId, set);
    }
    set.add(room.roomId);
  }

  async deleteRoom(roomId: string): Promise<void> {
    const existing = this.rooms.get(roomId);
    if (existing) {
      const nodeSet = this.nodeRooms.get(existing.value.mediaNodeId);
      if (nodeSet) {
        nodeSet.delete(roomId);
        if (nodeSet.size === 0) {
          this.nodeRooms.delete(existing.value.mediaNodeId);
        }
      }
    }
    this.rooms.delete(roomId);
    this.participants.delete(roomId);
    this.lobbyPeers.delete(roomId);
    this.transports.delete(roomId);
    this.producers.delete(roomId);
    this.consumers.delete(roomId);
    this.recordings.delete(roomId);
    this.peerSessions.delete(roomId);
    this.chatMessages.delete(roomId);
    this.pendingUploads.delete(roomId);
    this.verifiedFiles.delete(roomId);
  }

  async listRoomIdsByMediaNode(mediaNodeId: string): Promise<string[]> {
    const set = this.nodeRooms.get(mediaNodeId);
    if (!set) return [];
    const active: string[] = [];
    for (const roomId of set) {
      const room = await this.getRoom(roomId);
      if (room && !room.closed && room.mediaNodeId === mediaNodeId) {
        active.push(roomId);
      } else {
        set.delete(roomId);
      }
    }
    return active;
  }

  async touchPod(podId: string, ttlMs: number): Promise<void> {
    this.podsAliveUntil.set(podId, Date.now() + ttlMs);
  }

  async isPodAlive(podId: string): Promise<boolean> {
    return (this.podsAliveUntil.get(podId) ?? 0) > Date.now();
  }

  async acquireLock(lockKey: string, ownerToken: string, ttlMs: number): Promise<boolean> {
    const existing = this.locks.get(lockKey);
    if (existing && !this.isExpired(existing.expiresAt)) {
      return false;
    }
    this.locks.set(lockKey, {
      ownerToken,
      expiresAt: Date.now() + ttlMs,
    });
    return true;
  }

  async releaseLock(lockKey: string, ownerToken: string): Promise<void> {
    const existing = this.locks.get(lockKey);
    if (existing && existing.ownerToken === ownerToken) {
      this.locks.delete(lockKey);
    }
  }

  // --- Sessions ---

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      this.sessions.delete(sessionId);
      return null;
    }
    return clone(entry.value);
  }

  async setSession(
    session: SessionRecord,
    ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
    takesPlace = false,
  ): Promise<void> {
    this.sessions.set(session.sessionId, {
      value: clone(session),
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
    const roomPeers = this.getOrCreateMap(this.peerSessions, session.roomId);
    if (takesPlace || !roomPeers.has(session.peerId)) roomPeers.set(session.peerId, session.sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      const roomPeers = this.peerSessions.get(existing.value.roomId);
      if (roomPeers && roomPeers.get(existing.value.peerId) === sessionId) {
        roomPeers.delete(existing.value.peerId);
        if (roomPeers.size === 0) {
          this.peerSessions.delete(existing.value.roomId);
        }
      }
    }
    this.sessions.delete(sessionId);
  }

  async getPeerSessionId(roomId: string, peerId: string): Promise<string | null> {
    return this.peerSessions.get(roomId)?.get(peerId) ?? null;
  }

  // --- Participants & lobby ---

  async upsertParticipant(
    roomId: string,
    participant: ParticipantSnapshot,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const map = this.getOrCreateMap(this.participants, roomId);
    map.set(participant.peerId, {
      value: clone(participant),
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
  }

  async removeParticipant(roomId: string, peerId: string): Promise<void> {
    const map = this.participants.get(roomId);
    if (!map) return;
    map.delete(peerId);
    if (map.size === 0) {
      this.participants.delete(roomId);
    }
  }

  async getParticipant(roomId: string, peerId: string): Promise<ParticipantSnapshot | null> {
    const map = this.participants.get(roomId);
    const entry = map?.get(peerId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      map?.delete(peerId);
      return null;
    }
    return clone(entry.value);
  }

  async listParticipants(roomId: string): Promise<ParticipantSnapshot[]> {
    const map = this.participants.get(roomId);
    if (!map) return [];
    const out: ParticipantSnapshot[] = [];
    for (const [peerId, entry] of map.entries()) {
      if (this.isExpired(entry.expiresAt)) {
        map.delete(peerId);
      } else {
        out.push(clone(entry.value));
      }
    }
    return out;
  }

  async upsertLobbyPeer(
    roomId: string,
    participant: ParticipantSnapshot,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const map = this.getOrCreateMap(this.lobbyPeers, roomId);
    map.set(participant.peerId, {
      value: clone(participant),
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
  }

  async removeLobbyPeer(roomId: string, peerId: string): Promise<void> {
    const map = this.lobbyPeers.get(roomId);
    if (!map) return;
    map.delete(peerId);
    if (map.size === 0) {
      this.lobbyPeers.delete(roomId);
    }
  }

  async getLobbyPeer(roomId: string, peerId: string): Promise<ParticipantSnapshot | null> {
    const map = this.lobbyPeers.get(roomId);
    const entry = map?.get(peerId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      map?.delete(peerId);
      return null;
    }
    return clone(entry.value);
  }

  async listLobbyPeers(roomId: string): Promise<ParticipantSnapshot[]> {
    const map = this.lobbyPeers.get(roomId);
    if (!map) return [];
    const out: ParticipantSnapshot[] = [];
    for (const [peerId, entry] of map.entries()) {
      if (this.isExpired(entry.expiresAt)) {
        map.delete(peerId);
      } else {
        out.push(clone(entry.value));
      }
    }
    return out;
  }

  // --- Media objects ---

  async setTransport(record: TransportRecord, ttlSeconds = DEFAULT_ROOM_TTL_SECONDS): Promise<void> {
    const map = this.getOrCreateMap(this.transports, record.roomId);
    map.set(record.transportId, {
      value: clone(record),
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
  }

  async getTransport(roomId: string, transportId: string): Promise<TransportRecord | null> {
    const map = this.transports.get(roomId);
    const entry = map?.get(transportId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      map?.delete(transportId);
      return null;
    }
    return clone(entry.value);
  }

  async deleteTransport(roomId: string, transportId: string): Promise<void> {
    const map = this.transports.get(roomId);
    if (!map) return;
    map.delete(transportId);
    if (map.size === 0) {
      this.transports.delete(roomId);
    }
  }

  async listTransports(roomId: string, peerId?: string): Promise<TransportRecord[]> {
    const map = this.transports.get(roomId);
    if (!map) return [];
    const out: TransportRecord[] = [];
    for (const [id, entry] of map.entries()) {
      if (this.isExpired(entry.expiresAt)) {
        map.delete(id);
      } else if (!peerId || entry.value.peerId === peerId) {
        out.push(clone(entry.value));
      }
    }
    return out;
  }

  async setProducer(record: ProducerRecord, ttlSeconds = DEFAULT_ROOM_TTL_SECONDS): Promise<void> {
    const map = this.getOrCreateMap(this.producers, record.roomId);
    map.set(record.producerId, {
      value: clone(record),
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
  }

  async getProducer(roomId: string, producerId: string): Promise<ProducerRecord | null> {
    const map = this.producers.get(roomId);
    const entry = map?.get(producerId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      map?.delete(producerId);
      return null;
    }
    return clone(entry.value);
  }

  async deleteProducer(roomId: string, producerId: string): Promise<void> {
    const map = this.producers.get(roomId);
    if (!map) return;
    map.delete(producerId);
    if (map.size === 0) {
      this.producers.delete(roomId);
    }
  }

  async listProducers(roomId: string, peerId?: string): Promise<ProducerRecord[]> {
    const map = this.producers.get(roomId);
    if (!map) return [];
    const out: ProducerRecord[] = [];
    for (const [id, entry] of map.entries()) {
      if (this.isExpired(entry.expiresAt)) {
        map.delete(id);
      } else if (!peerId || entry.value.peerId === peerId) {
        out.push(clone(entry.value));
      }
    }
    return out;
  }

  async setConsumer(record: ConsumerRecord, ttlSeconds = DEFAULT_ROOM_TTL_SECONDS): Promise<void> {
    const map = this.getOrCreateMap(this.consumers, record.roomId);
    map.set(record.consumerId, {
      value: clone(record),
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
  }

  async getConsumer(roomId: string, consumerId: string): Promise<ConsumerRecord | null> {
    const map = this.consumers.get(roomId);
    const entry = map?.get(consumerId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      map?.delete(consumerId);
      return null;
    }
    return clone(entry.value);
  }

  async deleteConsumer(roomId: string, consumerId: string): Promise<void> {
    const map = this.consumers.get(roomId);
    if (!map) return;
    map.delete(consumerId);
    if (map.size === 0) {
      this.consumers.delete(roomId);
    }
  }

  async listConsumers(roomId: string, peerId?: string): Promise<ConsumerRecord[]> {
    const map = this.consumers.get(roomId);
    if (!map) return [];
    const out: ConsumerRecord[] = [];
    for (const [id, entry] of map.entries()) {
      if (this.isExpired(entry.expiresAt)) {
        map.delete(id);
      } else if (!peerId || entry.value.peerId === peerId) {
        out.push(clone(entry.value));
      }
    }
    return out;
  }

  // --- Pending & verified uploads ---

  async setPendingUpload(record: PendingUploadRecord, ttlSeconds: number): Promise<void> {
    const map = this.getOrCreateMap(this.pendingUploads, record.roomId);
    map.set(record.fileId, {
      value: clone(record),
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
  }

  async getPendingUpload(roomId: string, fileId: string): Promise<PendingUploadRecord | null> {
    const map = this.pendingUploads.get(roomId);
    const entry = map?.get(fileId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      map?.delete(fileId);
      return null;
    }
    return clone(entry.value);
  }

  async deletePendingUpload(roomId: string, fileId: string): Promise<void> {
    const map = this.pendingUploads.get(roomId);
    if (!map) return;
    map.delete(fileId);
    if (map.size === 0) {
      this.pendingUploads.delete(roomId);
    }
  }

  async setVerifiedFile(
    record: VerifiedFileRecord,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const map = this.getOrCreateMap(this.verifiedFiles, record.roomId);
    map.set(record.fileId, {
      value: clone(record),
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
  }

  async getVerifiedFile(roomId: string, fileId: string): Promise<VerifiedFileRecord | null> {
    const map = this.verifiedFiles.get(roomId);
    const entry = map?.get(fileId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      map?.delete(fileId);
      return null;
    }
    return clone(entry.value);
  }

  // --- Bounded ephemeral chat history ---

  async appendChatMessage(
    roomId: string,
    message: ChatMessage,
    maxMessages = DEFAULT_CHAT_HISTORY_MAX,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const existing = this.chatMessages.get(roomId);
    const list =
      existing && !this.isExpired(existing.expiresAt) ? existing.value : [];
    list.push(clone(message));
    if (list.length > maxMessages) {
      list.splice(0, list.length - maxMessages);
    }
    this.chatMessages.set(roomId, {
      value: list,
      expiresAt: this.expiryFromSeconds(ttlSeconds),
    });
  }

  async listChatMessages(
    roomId: string,
    opts?: { limit?: number; before?: number },
  ): Promise<ChatMessage[]> {
    const entry = this.chatMessages.get(roomId);
    if (!entry) return [];
    if (this.isExpired(entry.expiresAt)) {
      this.chatMessages.delete(roomId);
      return [];
    }
    const limit = opts?.limit ?? 100;
    const before = opts?.before;
    const filtered =
      before !== undefined
        ? entry.value.filter((msg) => msg.createdAt < before)
        : entry.value;
    const slice = filtered.slice(-limit);
    return clone(slice);
  }

  // --- Recording state ---

  async getRecording(roomId: string): Promise<RoomRecordingRecord | null> {
    const entry = this.recordings.get(roomId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      this.recordings.delete(roomId);
      return null;
    }
    return clone(entry.value);
  }

  async setRecording(
    record: RoomRecordingRecord,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const expiresAt = this.expiryFromSeconds(ttlSeconds);
    this.recordings.set(record.roomId, {
      value: clone(record),
      expiresAt,
    });
    this.recordingRooms.set(record.recordingId, {
      value: record.roomId,
      expiresAt,
    });
  }

  async deleteRecording(roomId: string): Promise<void> {
    this.recordings.delete(roomId);
  }

  async getRecordingRoomId(recordingId: string): Promise<string | null> {
    const entry = this.recordingRooms.get(recordingId);
    if (!entry) return null;
    if (this.isExpired(entry.expiresAt)) {
      this.recordingRooms.delete(recordingId);
      return null;
    }
    return entry.value;
  }

  // --- Cross-pod Pub/Sub ---

  async publishRoomEvent(roomId: string, envelope: RoomEventEnvelope): Promise<void> {
    this.eventBus.publish(roomId, envelope);
  }

  async subscribeRoom(roomId: string, handler: RoomEventHandler): Promise<() => Promise<void>> {
    const unsub = this.eventBus.subscribe(roomId, handler);
    return async () => {
      unsub();
    };
  }

  // --- Batch / Pipeline helpers ---

  async getRoomSnapshotData(
    roomId: string,
    includeLobby: boolean,
  ): Promise<{
    participants: ParticipantSnapshot[];
    lobbyPeers: ParticipantSnapshot[];
    producers: ProducerRecord[];
    recording: RoomRecordingRecord | null;
  }> {
    const [participants, lobbyPeers, producers, recording] = await Promise.all([
      this.listParticipants(roomId),
      includeLobby ? this.listLobbyPeers(roomId) : Promise.resolve([]),
      this.listProducers(roomId),
      this.getRecording(roomId),
    ]);
    return { participants, lobbyPeers, producers, recording };
  }

  async deleteMediaObjectsBatch(
    roomId: string,
    ids: {
      producerIds?: readonly string[];
      consumerIds?: readonly string[];
      transportIds?: readonly string[];
    },
  ): Promise<void> {
    if (ids.producerIds && ids.producerIds.length > 0) {
      const map = this.producers.get(roomId);
      if (map) {
        for (const id of ids.producerIds) map.delete(id);
        if (map.size === 0) this.producers.delete(roomId);
      }
    }
    if (ids.consumerIds && ids.consumerIds.length > 0) {
      const map = this.consumers.get(roomId);
      if (map) {
        for (const id of ids.consumerIds) map.delete(id);
        if (map.size === 0) this.consumers.delete(roomId);
      }
    }
    if (ids.transportIds && ids.transportIds.length > 0) {
      const map = this.transports.get(roomId);
      if (map) {
        for (const id of ids.transportIds) map.delete(id);
        if (map.size === 0) this.transports.delete(roomId);
      }
    }
  }

  async close(): Promise<void> {
    // Shared MemoryRoomStateStore instances stay intact unless explicitly cleared by caller.
  }
}
