import type { Redis } from 'ioredis';
import type {
  ChatMessage,
  IceServer,
  MediaKind,
  MediaPlaneDriver,
  MediaSource,
  ParticipantSnapshot,
  Permission,
  RecorderEgressDriver,
  RecordingArtifact,
  RecordingConsentState,
  RecordingStatus,
  ServerEventName,
  StorageAdapter,
  TranscriptDocument,
  TranscriptionPipelineDriver,
  UploadPolicy,
} from '@scriptechn/meet-protocol';
import type { RoomStateStore } from './state/store.js';

export interface AuthorizedParticipant {
  peerId?: string;
  participantId: string;
  displayName: string;
  role?: string;
  avatarUrl?: string;
  permissions: Permission[];
  /** Strictly server-side host metadata (never broadcast to other peers). */
  opaqueMetadata?: Record<string, unknown>;
  /** Non-sensitive metadata safe to share with all participants in the room. */
  publicMetadata?: Record<string, unknown>;
  region?: string;
}

export interface AuthorizeJoinContext {
  roomId: string;
  token: string;
  sessionId?: string;
  isResume: boolean;
  remoteAddress?: string;
  headers?: Record<string, string | string[] | undefined>;
}

export type AuthorizeJoinResult =
  | AuthorizedParticipant
  | { denied: true; reason: string }
  | { lobby: true; participant: AuthorizedParticipant };

export interface MeetingAuthConfig {
  authorizeJoin(ctx: AuthorizeJoinContext): Promise<AuthorizeJoinResult>;
}

export interface MeetingIceConfig {
  getIceServers(participant: ParticipantSnapshot): Promise<IceServer[]>;
}

export interface MeetingChatConfig {
  onMessage?: (roomId: string, message: ChatMessage) => Promise<void> | void;
  loadHistory?: (
    roomId: string,
    opts: { limit: number; before?: number },
  ) => Promise<ChatMessage[]>;
  maxEphemeralHistory?: number;
  ephemeralHistoryTtlSeconds?: number;
  storageKeyPrefix?: string;
}

export interface MeetingRecordingConfig {
  requireConsentByDefault?: boolean;
  defaultAudioOnly?: boolean;
  autoTranscribe?: boolean;
  storageKeyPrefix?: string;
  languageHint?: string;
}

export type EncryptionMode = 'optional' | 'required' | 'disabled';

export interface MeetingEncryptionConfig {
  mode?: EncryptionMode;
  /** Optional 32-byte AES-256-GCM key to encrypt chat & plugin payloads at rest in Redis and on Redis Pub/Sub. */
  redisEncryptionKey?: Uint8Array;
}

export interface AuditEvent {
  type: string;
  timestamp: number;
  roomId?: string;
  peerId?: string;
  participantId?: string;
  action?: string;
  outcome: 'allowed' | 'denied' | 'error' | 'info';
  reason?: string;
  meta?: Record<string, string | number | boolean>;
}

export interface MeetingEventsConfig {
  onRoomCreated?: (info: {
    roomId: string;
    mediaNodeId: string;
    routerId: string;
  }) => Promise<void> | void;
  onRoomEnded?: (info: { roomId: string; reason: string }) => Promise<void> | void;
  onParticipantJoined?: (info: {
    roomId: string;
    participant: ParticipantSnapshot;
    resumed: boolean;
  }) => Promise<void> | void;
  onParticipantLeft?: (info: {
    roomId: string;
    participant: ParticipantSnapshot;
    reason: string;
  }) => Promise<void> | void;
  onRecordingConsent?: (info: {
    roomId: string;
    recordingId: string;
    peerId: string;
    participantId: string;
    decision: 'accepted' | 'declined';
  }) => Promise<void> | void;
  onRecordingReady?: (artifact: RecordingArtifact) => Promise<void> | void;
  onRecordingFailed?: (
    artifact: RecordingArtifact & { readonly error: string },
  ) => Promise<void> | void;
  onTranscriptReady?: (transcript: TranscriptDocument) => Promise<void> | void;
  onAuditEvent?: (event: AuditEvent) => Promise<void> | void;
}

export interface RateLimitConfig {
  rpcCapacity?: number;
  rpcRefillPerSecond?: number;
  messageCapacity?: number;
  messageRefillPerSecond?: number;
}

export interface MeetingServerLogger {
  debug?(msg: string, meta?: Record<string, unknown>): void;
  info?(msg: string, meta?: Record<string, unknown>): void;
  warn?(msg: string, meta?: Record<string, unknown>): void;
  error?(msg: string, meta?: Record<string, unknown>): void;
}

export interface MeetingServerOptions {
  podId?: string;
  stateStore?: RoomStateStore;
  redis?: Redis;
  redisKeyPrefix?: string;
  media: MediaPlaneDriver;
  auth: MeetingAuthConfig;
  ice: MeetingIceConfig;
  storage?: StorageAdapter;
  uploadPolicy?: Partial<UploadPolicy>;
  chat?: MeetingChatConfig;
  recorder?: RecorderEgressDriver;
  transcription?: TranscriptionPipelineDriver;
  recording?: MeetingRecordingConfig;
  encryption?: MeetingEncryptionConfig;
  events?: MeetingEventsConfig;
  rateLimit?: RateLimitConfig;
  maxParticipantsPerRoom?: number;
  maxTransportsPerPeer?: number;
  maxProducersPerPeer?: number;
  maxConsumersPerPeer?: number;
  maxPayloadBytes?: number;
  joinTimeoutMs?: number;
  allowedOrigins?: string[];
  maxConnectionsPerIp?: number;
  heartbeatIntervalMs?: number;
  disconnectGraceMs?: number;
  /** Interval in ms for proactive background sweeping of ghost participants on active rooms (default: 30_000; 0 disables). */
  staleParticipantSweepIntervalMs?: number;
  /** Override threshold in ms after which a participant with no heartbeat/local socket is pruned as stale (default: max(90_000, disconnectGraceMs * 2)). */
  staleSessionThresholdMs?: number;
  logger?: MeetingServerLogger;
}

export interface AttachOptions {
  path?: string;
}

export interface AttachedServerHandle {
  path: string;
  close(): Promise<void>;
}

// --- Stored State Models (JSON-serializable, shared across stateless pods) ---

export interface RoomRecord {
  roomId: string;
  mediaNodeId: string;
  routerId: string;
  locked: boolean;
  closed: boolean;
  mediaUnavailable?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SessionRecord {
  sessionId: string;
  roomId: string;
  peerId: string;
  participantId: string;
  status: 'lobby' | 'joined';
  participant: ParticipantSnapshot;
  opaqueMetadata?: Record<string, unknown>;
  podId: string;
  connectionId: string;
  connected: boolean;
  createdAt: number;
  lastSeenAt: number;
}

export interface TransportRecord {
  transportId: string;
  roomId: string;
  peerId: string;
  mediaNodeId: string;
  routerId: string;
  direction: 'send' | 'recv';
  createdAt: number;
}

export interface ProducerRecord {
  producerId: string;
  roomId: string;
  peerId: string;
  transportId: string;
  mediaNodeId: string;
  kind: MediaKind;
  source: MediaSource;
  paused: boolean;
  createdAt: number;
}

export interface ConsumerRecord {
  consumerId: string;
  roomId: string;
  peerId: string;
  transportId: string;
  producerId: string;
  mediaNodeId: string;
  kind: MediaKind;
  paused: boolean;
  createdAt: number;
}

export interface PendingUploadRecord {
  fileId: string;
  roomId: string;
  uploadedByPeerId: string;
  uploadedByParticipantId: string;
  fileName: string;
  mimeType: string;
  expectedSize: number;
  sha256?: string;
  storageKey: string;
  createdAt: number;
  expiresAt: number;
}

export interface VerifiedFileRecord {
  fileId: string;
  roomId: string;
  storageKey: string;
  fileName: string;
  mimeType: string;
  size: number;
  uploadedBy: string;
  uploadedAt: number;
}

export interface RoomRecordingRecord {
  recordingId: string;
  roomId: string;
  status: RecordingStatus;
  ownerPodId: string;
  requestedByPeerId: string;
  requestedByParticipantId: string;
  requestedByName: string;
  audioOnly: boolean;
  requireConsent: boolean;
  title?: string;
  metadata?: Record<string, unknown>;
  mediaNodeId: string;
  routerId: string;
  recorderId?: string;
  consent?: RecordingConsentState;
  requiredConsentPeerIds: string[];
  startedAt: number;
  updatedAt: number;
}

export type RoomEventControl =
  | { kind: 'kick'; peerId: string; reason?: string }
  | { kind: 'closeRoom'; reason?: string }
  | { kind: 'admitLobby'; peerId: string }
  | { kind: 'rejectLobby'; peerId: string; reason?: string }
  | { kind: 'evictSession'; peerId: string; keepConnectionId: string; reason?: string }
  | {
      kind: 'recorderCmd';
      targetPodId: string;
      command: 'stop' | 'attach' | 'detach';
      recordingId: string;
      reason?: 'user' | 'room_closed' | 'consent_denied' | 'media_node_lost';
      producer?: {
        producerId: string;
        peerId: string;
        kind: MediaKind;
        source: MediaSource;
      };
    };

export interface RoomEventEnvelope {
  roomId: string;
  event: ServerEventName;
  data: unknown;
  targetPeerId?: string;
  targetPeerIds?: string[];
  excludePeerId?: string;
  audience?: 'joined' | 'lobby' | 'all' | 'permission:room:lobby';
  encryptMode?: 'chat' | 'plugin';
  control?: RoomEventControl;
}
