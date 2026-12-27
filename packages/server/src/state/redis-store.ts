import type { Redis } from 'ioredis';
import {
  decryptEnvelope,
  encryptEnvelope,
  importAesGcmKey,
  type ChatMessage,
  type EncryptedEnvelope,
  type ParticipantSnapshot,
} from '@scriptechn/meet-protocol';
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

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

export interface RedisRoomStateStoreOptions {
  redis: Redis;
  keyPrefix?: string;
  /** Optional 32-byte AES-256-GCM key to encrypt chat history and Pub/Sub envelopes in Redis. */
  encryptionKey?: Uint8Array;
}

/**
 * Stateless Redis-backed RoomStateStore.
 * - Uses configurable key prefix (default `meet:`).
 * - Applies TTLs on every key so no zombie state ever leaks.
 * - Uses atomic SET NX PX + Lua compare-and-delete locks for room router creation & failover.
 * - Uses Redis Pub/Sub (`meet:room:{roomId}:events`) via a dedicated duplicated subscriber client
 *   for cross-pod event fanout across horizontally scaled API pods.
 * - Stores bounded ephemeral chat history lists with TTL (optionally AES-256-GCM encrypted at rest).
 */
export class RedisRoomStateStore implements RoomStateStore {
  private readonly redis: Redis;
  private readonly prefix: string;
  private readonly rawEncryptionKey?: Uint8Array;
  private aesKeyPromise?: Promise<CryptoKey>;
  private subscriber?: Redis;
  private readonly channelHandlers = new Map<string, Set<RoomEventHandler>>();

  constructor(options: RedisRoomStateStoreOptions) {
    this.redis = options.redis;
    const rawPrefix = options.keyPrefix ?? 'meet:';
    this.prefix = rawPrefix.endsWith(':') ? rawPrefix : `${rawPrefix}:`;
    this.rawEncryptionKey = options.encryptionKey;
  }

  private async getAesKey(): Promise<CryptoKey | null> {
    if (!this.rawEncryptionKey) return null;
    if (!this.aesKeyPromise) {
      this.aesKeyPromise = importAesGcmKey(this.rawEncryptionKey);
    }
    return this.aesKeyPromise;
  }

  private k(suffix: string): string {
    return `${this.prefix}${suffix}`;
  }

  private roomMetaKey(roomId: string): string {
    return this.k(`room:${roomId}:meta`);
  }

  private nodeRoomsKey(mediaNodeId: string): string {
    return this.k(`node:${mediaNodeId}:rooms`);
  }

  private lockKey(name: string): string {
    return this.k(`lock:${name}`);
  }

  private sessionKey(sessionId: string): string {
    return this.k(`session:${sessionId}`);
  }

  private peerSessionsKey(roomId: string): string {
    return this.k(`room:${roomId}:peer_sessions`);
  }

  private participantsKey(roomId: string): string {
    return this.k(`room:${roomId}:participants`);
  }

  private lobbyKey(roomId: string): string {
    return this.k(`room:${roomId}:lobby`);
  }

  private transportsKey(roomId: string): string {
    return this.k(`room:${roomId}:transports`);
  }

  private producersKey(roomId: string): string {
    return this.k(`room:${roomId}:producers`);
  }

  private consumersKey(roomId: string): string {
    return this.k(`room:${roomId}:consumers`);
  }

  private pendingUploadKey(roomId: string, fileId: string): string {
    return this.k(`room:${roomId}:upload:${fileId}`);
  }

  private verifiedFileKey(roomId: string, fileId: string): string {
    return this.k(`room:${roomId}:file:${fileId}`);
  }

  private verifiedFileIdsKey(roomId: string): string {
    return this.k(`room:${roomId}:file_ids`);
  }

  private chatHistoryKey(roomId: string): string {
    return this.k(`room:${roomId}:chat`);
  }

  private recordingKey(roomId: string): string {
    return this.k(`room:${roomId}:recording`);
  }

  private recordingRoomKey(recordingId: string): string {
    return this.k(`recording:${recordingId}:room`);
  }

  private roomEventsChannel(roomId: string): string {
    return this.k(`room:${roomId}:events`);
  }

  private parseJson<T>(raw: string | null | undefined): T | null {
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  // --- Room lifecycle & locking ---

  async getRoom(roomId: string): Promise<RoomRecord | null> {
    const raw = await this.redis.get(this.roomMetaKey(roomId));
    return this.parseJson<RoomRecord>(raw);
  }

  async setRoom(room: RoomRecord, ttlSeconds = DEFAULT_ROOM_TTL_SECONDS): Promise<void> {
    const existing = await this.getRoom(room.roomId);
    const pipeline = this.redis.pipeline();
    pipeline.set(this.roomMetaKey(room.roomId), JSON.stringify(room), 'EX', ttlSeconds);
    if (existing && existing.mediaNodeId !== room.mediaNodeId) {
      pipeline.srem(this.nodeRoomsKey(existing.mediaNodeId), room.roomId);
    }
    const nodeKey = this.nodeRoomsKey(room.mediaNodeId);
    pipeline.sadd(nodeKey, room.roomId);
    pipeline.expire(nodeKey, ttlSeconds);
    await pipeline.exec();
  }

  async deleteRoom(roomId: string): Promise<void> {
    const existing = await this.getRoom(roomId);
    const fileIds = await this.redis.smembers(this.verifiedFileIdsKey(roomId));
    const pipeline = this.redis.pipeline();
    if (existing) {
      pipeline.srem(this.nodeRoomsKey(existing.mediaNodeId), roomId);
    }
    const keysToDelete = [
      this.roomMetaKey(roomId),
      this.participantsKey(roomId),
      this.lobbyKey(roomId),
      this.transportsKey(roomId),
      this.producersKey(roomId),
      this.consumersKey(roomId),
      this.recordingKey(roomId),
      this.peerSessionsKey(roomId),
      this.chatHistoryKey(roomId),
      this.verifiedFileIdsKey(roomId),
      ...fileIds.map((fid) => this.verifiedFileKey(roomId, fid)),
    ];
    pipeline.del(...keysToDelete);
    await pipeline.exec();
  }

  async listRoomIdsByMediaNode(mediaNodeId: string): Promise<string[]> {
    const nodeKey = this.nodeRoomsKey(mediaNodeId);
    const ids = await this.redis.smembers(nodeKey);
    if (ids.length === 0) return [];

    let rooms: Array<RoomRecord | null>;
    if (typeof this.redis.mget === 'function') {
      const rawValues = await this.redis.mget(...ids.map((id) => this.roomMetaKey(id)));
      rooms = rawValues.map((raw) => this.parseJson<RoomRecord>(raw));
    } else {
      rooms = await Promise.all(ids.map((id) => this.getRoom(id)));
    }

    const active: string[] = [];
    const stale: string[] = [];
    for (let i = 0; i < ids.length; i += 1) {
      const roomId = ids[i]!;
      const room = rooms[i];
      if (room && !room.closed && room.mediaNodeId === mediaNodeId) {
        active.push(roomId);
      } else {
        stale.push(roomId);
      }
    }

    if (stale.length > 0) {
      const pipeline = this.redis.pipeline();
      for (const roomId of stale) {
        pipeline.srem(nodeKey, roomId);
      }
      await pipeline.exec();
    }

    return active;
  }

  async acquireLock(lockKey: string, ownerToken: string, ttlMs: number): Promise<boolean> {
    const res = await this.redis.set(this.lockKey(lockKey), ownerToken, 'PX', ttlMs, 'NX');
    return res === 'OK';
  }

  async releaseLock(lockKey: string, ownerToken: string): Promise<void> {
    await this.redis.eval(RELEASE_LOCK_LUA, 1, this.lockKey(lockKey), ownerToken);
  }

  async touchPod(podId: string, ttlMs: number): Promise<void> {
    await this.redis.set(this.k(`pod:${podId}`), '1', 'PX', ttlMs);
  }

  async isPodAlive(podId: string): Promise<boolean> {
    return (await this.redis.get(this.k(`pod:${podId}`))) !== null;
  }

  // --- Sessions ---

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    const raw = await this.redis.get(this.sessionKey(sessionId));
    return this.parseJson<SessionRecord>(raw);
  }

  async setSession(
    session: SessionRecord,
    ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
    takesPlace = false,
  ): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.set(this.sessionKey(session.sessionId), JSON.stringify(session), 'EX', ttlSeconds);
    const peerMapKey = this.peerSessionsKey(session.roomId);
    if (takesPlace) pipeline.hset(peerMapKey, session.peerId, session.sessionId);
    else pipeline.hsetnx(peerMapKey, session.peerId, session.sessionId);
    pipeline.expire(peerMapKey, ttlSeconds);
    await pipeline.exec();
  }

  async deleteSession(sessionId: string): Promise<void> {
    const existing = await this.getSession(sessionId);
    const pipeline = this.redis.pipeline();
    pipeline.del(this.sessionKey(sessionId));
    if (existing) {
      const current = await this.redis.hget(
        this.peerSessionsKey(existing.roomId),
        existing.peerId,
      );
      if (current === sessionId) {
        pipeline.hdel(this.peerSessionsKey(existing.roomId), existing.peerId);
      }
    }
    await pipeline.exec();
  }

  async getPeerSessionId(roomId: string, peerId: string): Promise<string | null> {
    return this.redis.hget(this.peerSessionsKey(roomId), peerId);
  }

  // --- Participants & lobby ---

  async upsertParticipant(
    roomId: string,
    participant: ParticipantSnapshot,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const key = this.participantsKey(roomId);
    const pipeline = this.redis.pipeline();
    pipeline.hset(key, participant.peerId, JSON.stringify(participant));
    pipeline.expire(key, ttlSeconds);
    await pipeline.exec();
  }

  async removeParticipant(roomId: string, peerId: string): Promise<void> {
    await this.redis.hdel(this.participantsKey(roomId), peerId);
  }

  async getParticipant(roomId: string, peerId: string): Promise<ParticipantSnapshot | null> {
    const raw = await this.redis.hget(this.participantsKey(roomId), peerId);
    return this.parseJson<ParticipantSnapshot>(raw);
  }

  async listParticipants(roomId: string): Promise<ParticipantSnapshot[]> {
    const all = await this.redis.hvals(this.participantsKey(roomId));
    const out: ParticipantSnapshot[] = [];
    for (const raw of all) {
      const parsed = this.parseJson<ParticipantSnapshot>(raw);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  async upsertLobbyPeer(
    roomId: string,
    participant: ParticipantSnapshot,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const key = this.lobbyKey(roomId);
    const pipeline = this.redis.pipeline();
    pipeline.hset(key, participant.peerId, JSON.stringify(participant));
    pipeline.expire(key, ttlSeconds);
    await pipeline.exec();
  }

  async removeLobbyPeer(roomId: string, peerId: string): Promise<void> {
    await this.redis.hdel(this.lobbyKey(roomId), peerId);
  }

  async getLobbyPeer(roomId: string, peerId: string): Promise<ParticipantSnapshot | null> {
    const raw = await this.redis.hget(this.lobbyKey(roomId), peerId);
    return this.parseJson<ParticipantSnapshot>(raw);
  }

  async listLobbyPeers(roomId: string): Promise<ParticipantSnapshot[]> {
    const all = await this.redis.hvals(this.lobbyKey(roomId));
    const out: ParticipantSnapshot[] = [];
    for (const raw of all) {
      const parsed = this.parseJson<ParticipantSnapshot>(raw);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  // --- Media objects ---

  async setTransport(record: TransportRecord, ttlSeconds = DEFAULT_ROOM_TTL_SECONDS): Promise<void> {
    const key = this.transportsKey(record.roomId);
    const pipeline = this.redis.pipeline();
    pipeline.hset(key, record.transportId, JSON.stringify(record));
    pipeline.expire(key, ttlSeconds);
    await pipeline.exec();
  }

  async getTransport(roomId: string, transportId: string): Promise<TransportRecord | null> {
    const raw = await this.redis.hget(this.transportsKey(roomId), transportId);
    return this.parseJson<TransportRecord>(raw);
  }

  async deleteTransport(roomId: string, transportId: string): Promise<void> {
    await this.redis.hdel(this.transportsKey(roomId), transportId);
  }

  async listTransports(roomId: string, peerId?: string): Promise<TransportRecord[]> {
    const all = await this.redis.hvals(this.transportsKey(roomId));
    const out: TransportRecord[] = [];
    for (const raw of all) {
      const parsed = this.parseJson<TransportRecord>(raw);
      if (parsed && (!peerId || parsed.peerId === peerId)) {
        out.push(parsed);
      }
    }
    return out;
  }

  async setProducer(record: ProducerRecord, ttlSeconds = DEFAULT_ROOM_TTL_SECONDS): Promise<void> {
    const key = this.producersKey(record.roomId);
    const pipeline = this.redis.pipeline();
    pipeline.hset(key, record.producerId, JSON.stringify(record));
    pipeline.expire(key, ttlSeconds);
    await pipeline.exec();
  }

  async getProducer(roomId: string, producerId: string): Promise<ProducerRecord | null> {
    const raw = await this.redis.hget(this.producersKey(roomId), producerId);
    return this.parseJson<ProducerRecord>(raw);
  }

  async deleteProducer(roomId: string, producerId: string): Promise<void> {
    await this.redis.hdel(this.producersKey(roomId), producerId);
  }

  async listProducers(roomId: string, peerId?: string): Promise<ProducerRecord[]> {
    const all = await this.redis.hvals(this.producersKey(roomId));
    const out: ProducerRecord[] = [];
    for (const raw of all) {
      const parsed = this.parseJson<ProducerRecord>(raw);
      if (parsed && (!peerId || parsed.peerId === peerId)) {
        out.push(parsed);
      }
    }
    return out;
  }

  async setConsumer(record: ConsumerRecord, ttlSeconds = DEFAULT_ROOM_TTL_SECONDS): Promise<void> {
    const key = this.consumersKey(record.roomId);
    const pipeline = this.redis.pipeline();
    pipeline.hset(key, record.consumerId, JSON.stringify(record));
    pipeline.expire(key, ttlSeconds);
    await pipeline.exec();
  }

  async getConsumer(roomId: string, consumerId: string): Promise<ConsumerRecord | null> {
    const raw = await this.redis.hget(this.consumersKey(roomId), consumerId);
    return this.parseJson<ConsumerRecord>(raw);
  }

  async deleteConsumer(roomId: string, consumerId: string): Promise<void> {
    await this.redis.hdel(this.consumersKey(roomId), consumerId);
  }

  async listConsumers(roomId: string, peerId?: string): Promise<ConsumerRecord[]> {
    const all = await this.redis.hvals(this.consumersKey(roomId));
    const out: ConsumerRecord[] = [];
    for (const raw of all) {
      const parsed = this.parseJson<ConsumerRecord>(raw);
      if (parsed && (!peerId || parsed.peerId === peerId)) {
        out.push(parsed);
      }
    }
    return out;
  }

  // --- Pending & verified uploads ---

  async setPendingUpload(record: PendingUploadRecord, ttlSeconds: number): Promise<void> {
    await this.redis.set(
      this.pendingUploadKey(record.roomId, record.fileId),
      JSON.stringify(record),
      'EX',
      ttlSeconds,
    );
  }

  async getPendingUpload(roomId: string, fileId: string): Promise<PendingUploadRecord | null> {
    const raw = await this.redis.get(this.pendingUploadKey(roomId, fileId));
    return this.parseJson<PendingUploadRecord>(raw);
  }

  async deletePendingUpload(roomId: string, fileId: string): Promise<void> {
    await this.redis.del(this.pendingUploadKey(roomId, fileId));
  }

  async setVerifiedFile(
    record: VerifiedFileRecord,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.set(
      this.verifiedFileKey(record.roomId, record.fileId),
      JSON.stringify(record),
      'EX',
      ttlSeconds,
    );
    const idxKey = this.verifiedFileIdsKey(record.roomId);
    pipeline.sadd(idxKey, record.fileId);
    pipeline.expire(idxKey, ttlSeconds);
    await pipeline.exec();
  }

  async getVerifiedFile(roomId: string, fileId: string): Promise<VerifiedFileRecord | null> {
    const raw = await this.redis.get(this.verifiedFileKey(roomId, fileId));
    return this.parseJson<VerifiedFileRecord>(raw);
  }

  // --- Bounded ephemeral chat history ---

  async appendChatMessage(
    roomId: string,
    message: ChatMessage,
    maxMessages = DEFAULT_CHAT_HISTORY_MAX,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const key = this.chatHistoryKey(roomId);
    const aesKey = await this.getAesKey();
    const serialized = aesKey
      ? JSON.stringify(
          await encryptEnvelope({
            key: aesKey,
            kid: 'redis-at-rest',
            payload: message,
            aad: `chat:${roomId}`,
          }),
        )
      : JSON.stringify(message);
    const pipeline = this.redis.pipeline();
    pipeline.rpush(key, serialized);
    pipeline.ltrim(key, -maxMessages, -1);
    pipeline.expire(key, ttlSeconds);
    await pipeline.exec();
  }

  async listChatMessages(
    roomId: string,
    opts?: { limit?: number; before?: number },
  ): Promise<ChatMessage[]> {
    const rawItems = await this.redis.lrange(this.chatHistoryKey(roomId), 0, -1);
    const aesKey = await this.getAesKey();
    const messages: ChatMessage[] = [];
    for (const raw of rawItems) {
      const parsed = this.parseJson<ChatMessage | EncryptedEnvelope>(raw);
      if (!parsed) continue;
      if (aesKey && 'alg' in parsed && parsed.alg === 'AES-256-GCM') {
        try {
          const decrypted = await decryptEnvelope<ChatMessage>({
            key: aesKey,
            envelope: parsed,
            expectedAad: `chat:${roomId}`,
          });
          messages.push(decrypted);
        } catch {
          // Ignore corrupted ciphertext
        }
      } else if ('messageId' in parsed) {
        messages.push(parsed);
      }
    }
    const limit = opts?.limit ?? 100;
    const before = opts?.before;
    const filtered =
      before !== undefined ? messages.filter((msg) => msg.createdAt < before) : messages;
    return filtered.slice(-limit);
  }

  // --- Recording state ---

  async getRecording(roomId: string): Promise<RoomRecordingRecord | null> {
    const raw = await this.redis.get(this.recordingKey(roomId));
    return this.parseJson<RoomRecordingRecord>(raw);
  }

  async setRecording(
    record: RoomRecordingRecord,
    ttlSeconds = DEFAULT_ROOM_TTL_SECONDS,
  ): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.set(this.recordingKey(record.roomId), JSON.stringify(record), 'EX', ttlSeconds);
    pipeline.set(this.recordingRoomKey(record.recordingId), record.roomId, 'EX', ttlSeconds);
    await pipeline.exec();
  }

  async deleteRecording(roomId: string): Promise<void> {
    await this.redis.del(this.recordingKey(roomId));
  }

  async getRecordingRoomId(recordingId: string): Promise<string | null> {
    return this.redis.get(this.recordingRoomKey(recordingId));
  }

  // --- Cross-pod Pub/Sub ---

  private ensureSubscriber(): Redis {
    if (!this.subscriber) {
      // The ready check would clash with subscribing right after connecting, and lose the subscription
      this.subscriber = this.redis.duplicate({ enableReadyCheck: false });
      this.subscriber.on('message', (channel: string, raw: string) => {
        const handlers = this.channelHandlers.get(channel);
        if (!handlers || handlers.size === 0) return;
        void (async () => {
          const parsed = this.parseJson<RoomEventEnvelope | EncryptedEnvelope>(raw);
          if (!parsed) return;
          let envelope: RoomEventEnvelope;
          const aesKey = await this.getAesKey();
          if (aesKey && 'alg' in parsed && parsed.alg === 'AES-256-GCM') {
            try {
              envelope = await decryptEnvelope<RoomEventEnvelope>({
                key: aesKey,
                envelope: parsed,
                expectedAad: channel,
              });
            } catch {
              return;
            }
          } else if ('roomId' in parsed) {
            envelope = parsed;
          } else {
            return;
          }
          for (const handler of [...handlers]) {
            try {
              handler(envelope);
            } catch {
              // Isolate handler errors
            }
          }
        })();
      });
    }
    return this.subscriber;
  }

  async publishRoomEvent(roomId: string, envelope: RoomEventEnvelope): Promise<void> {
    const channel = this.roomEventsChannel(roomId);
    const aesKey = await this.getAesKey();
    const wire = aesKey
      ? JSON.stringify(
          await encryptEnvelope({
            key: aesKey,
            kid: 'redis-pubsub',
            payload: envelope,
            aad: channel,
          }),
        )
      : JSON.stringify(envelope);
    await this.redis.publish(channel, wire);
  }

  async subscribeRoom(roomId: string, handler: RoomEventHandler): Promise<() => Promise<void>> {
    const channel = this.roomEventsChannel(roomId);
    const sub = this.ensureSubscriber();
    let set = this.channelHandlers.get(channel);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.channelHandlers.set(channel, set);
    }
    set.add(handler);

    if (isFirst) {
      await sub.subscribe(channel);
    }

    return async () => {
      const current = this.channelHandlers.get(channel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.channelHandlers.delete(channel);
        // Never waits: without Redis, this would not finish
        void this.subscriber?.unsubscribe(channel).catch(() => {});
      }
    };
  }

  // --- Batch / Pipeline operations ---

  async getRoomSnapshotData(
    roomId: string,
    includeLobby: boolean,
  ): Promise<{
    participants: ParticipantSnapshot[];
    lobbyPeers: ParticipantSnapshot[];
    producers: ProducerRecord[];
    recording: RoomRecordingRecord | null;
  }> {
    const pipeline = this.redis.pipeline();
    if (typeof pipeline.hvals === 'function' && typeof pipeline.get === 'function') {
      pipeline.hvals(this.participantsKey(roomId));
      if (includeLobby) {
        pipeline.hvals(this.lobbyKey(roomId));
      }
      pipeline.hvals(this.producersKey(roomId));
      pipeline.get(this.recordingKey(roomId));
      const results = await pipeline.exec();
      const expectedLen = includeLobby ? 4 : 3;
      if (Array.isArray(results) && results.length === expectedLen) {
        let cursor = 0;
        const rawParticipants = (results[cursor++]?.[1] as string[] | null) ?? [];
        const rawLobby = includeLobby ? ((results[cursor++]?.[1] as string[] | null) ?? []) : [];
        const rawProducers = (results[cursor++]?.[1] as string[] | null) ?? [];
        const rawRecording = (results[cursor]?.[1] as string | null | undefined) ?? null;

        const participants: ParticipantSnapshot[] = [];
        for (const raw of rawParticipants) {
          const parsed = this.parseJson<ParticipantSnapshot>(raw);
          if (parsed) participants.push(parsed);
        }
        const lobbyPeers: ParticipantSnapshot[] = [];
        for (const raw of rawLobby) {
          const parsed = this.parseJson<ParticipantSnapshot>(raw);
          if (parsed) lobbyPeers.push(parsed);
        }
        const producers: ProducerRecord[] = [];
        for (const raw of rawProducers) {
          const parsed = this.parseJson<ProducerRecord>(raw);
          if (parsed) producers.push(parsed);
        }
        return {
          participants,
          lobbyPeers,
          producers,
          recording: this.parseJson<RoomRecordingRecord>(rawRecording),
        };
      }
    }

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
    const pipeline = this.redis.pipeline();
    let count = 0;
    if (ids.producerIds && ids.producerIds.length > 0) {
      const key = this.producersKey(roomId);
      for (const id of ids.producerIds) {
        pipeline.hdel(key, id);
        count += 1;
      }
    }
    if (ids.consumerIds && ids.consumerIds.length > 0) {
      const key = this.consumersKey(roomId);
      for (const id of ids.consumerIds) {
        pipeline.hdel(key, id);
        count += 1;
      }
    }
    if (ids.transportIds && ids.transportIds.length > 0) {
      const key = this.transportsKey(roomId);
      for (const id of ids.transportIds) {
        pipeline.hdel(key, id);
        count += 1;
      }
    }
    if (count > 0) {
      await pipeline.exec();
    }
  }

  async close(): Promise<void> {
    this.channelHandlers.clear();
    this.subscriber?.disconnect();
    this.subscriber = undefined;
  }
}
