import type { Redis } from 'ioredis';
import type {
  AudioOnlyReason,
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
  RecordingStopReason,
  ServerEventName,
  StorageAdapter,
  TranscriptDocument,
  TranscriptionPipelineDriver,
  UploadPolicy,
} from '@scriptechn/meet-protocol';
import type { RoomStateStore } from './state/store.js';

export interface AuthorizedParticipant {
  /**
   * Give the same person the same `peerId` on every join, so joining again takes the place of their
   * earlier session and frees what it sent. Without it each join counts as another person.
   */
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
    opts: {
      limit: number;
      before?: number;
      /** Who the history is loaded for, e.g. for an audit entry. */
      participant: ParticipantSnapshot;
    },
  ) => Promise<ChatMessage[]>;
  maxEphemeralHistory?: number;
  ephemeralHistoryTtlSeconds?: number;
  storageKeyPrefix?: string;
}

export interface AutomaticRecordingOptions {
  audioOnly?: boolean;
  title?: string;
  metadata?: Record<string, unknown>;
}

/** Decides per room: `true` or options to record it automatically, `false` not to. */
export type AutomaticRecordingDecider = (ctx: {
  roomId: string;
  participants: ParticipantSnapshot[];
}) => boolean | AutomaticRecordingOptions | Promise<boolean | AutomaticRecordingOptions>;

export interface MeetingRecordingConfig {
  /**
   * Whether participants must accept before a recording starts. When set, it decides: a client can
   * neither ask for a consent the room doesn't need nor skip one it does. When unset, the client's
   * `requireConsent` is used, and consent is asked for by default.
   */
  requireConsentByDefault?: boolean;
  /**
   * Records rooms with no one pressing a button. The recording starts when the first participant
   * is let in from the waiting room, or, in a room without one, when a second person joins and
   * someone there can't admit others (`room:lobby`). No participant can stop it; the room's end
   * does. If it stops early, the server keeps trying to start a new one while the room is open.
   */
  automatic?: boolean | AutomaticRecordingDecider;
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

export interface RecordingStartedInfo {
  readonly roomId: string;
  readonly recordingId: string;
  readonly automatic: boolean;
}

export interface RecordingInterruptedInfo {
  readonly roomId: string;
  readonly recordingId: string;
  readonly automatic: boolean;
  /** `start_failed` when it never began (recorder down or refusing), otherwise why it stopped. */
  readonly reason: 'start_failed' | RecordingStopReason;
  readonly error?: string;
}

export interface RecordingTrackMissingInfo {
  readonly roomId: string;
  readonly recordingId: string;
  readonly automatic: boolean;
  readonly peerId: string;
  /** Null when they left before it was noticed. */
  readonly participant: ParticipantSnapshot | null;
  readonly kind: MediaKind;
  readonly source: MediaSource;
}

export interface CloseRoomOptions {
  /**
   * Passed to `onRoomEnded` and to each client as its `endedReason`, so the host can say why.
   * Defaults to `application_closed` for `onRoomEnded` and `room_closed` for clients.
   */
  reason?: string;
}

/**
 * Why someone left the waiting room without being let in: they pressed Leave, closed the page or
 * app, lost their connection and didn't come back in time, or were turned away.
 */
export type LobbyLeftReason = 'left' | 'closed' | 'connection_lost' | 'rejected';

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
  /** Someone waits to be let in. `resumed`: they were waiting already and their connection is back. */
  onLobbyPeerWaiting?: (info: {
    roomId: string;
    participant: ParticipantSnapshot;
    resumed: boolean;
  }) => Promise<void> | void;
  /**
   * Someone left the waiting room without being let in. After a lost connection it comes once their
   * time to come back is over. Not called when they are let in, wait on from another device, or
   * when the room ends (`onRoomEnded`).
   */
  onLobbyPeerLeft?: (info: {
    roomId: string;
    participant: ParticipantSnapshot;
    reason: LobbyLeftReason;
  }) => Promise<void> | void;
  onRecordingConsent?: (info: {
    roomId: string;
    recordingId: string;
    peerId: string;
    participantId: string;
    decision: 'accepted' | 'declined';
  }) => Promise<void> | void;
  /** A recording is running, including one the server started again after an interruption. */
  onRecordingStarted?: (info: RecordingStartedInfo) => Promise<void> | void;
  /**
   * The room is open and its recording isn't running: it failed to start, or stopped before the
   * room ended. Not called when a participant stops a recording they are allowed to stop. The
   * files captured so far may still arrive through `onRecordingReady`.
   */
  onRecordingInterrupted?: (info: RecordingInterruptedInfo) => Promise<void> | void;
  /**
   * The recording runs, but someone's camera, microphone or screen isn't in it: it is on and
   * nothing of it reaches the recorder. Called once for each such track, about 10 seconds after it
   * started or as soon as it ends.
   */
  onRecordingTrackMissing?: (info: RecordingTrackMissingInfo) => Promise<void> | void;
  /** A participant's call went to audio only, or video came back. */
  onAudioOnlyChanged?: (info: {
    roomId: string;
    participant: ParticipantSnapshot;
    audioOnly: boolean;
    reason: AudioOnlyReason;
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
  /**
   * How long nothing may be heard from an open connection before the others see that person's
   * connection as lost (default: 7_000). A closed connection shows as lost after 2 seconds.
   */
  connectionLostAfterMs?: number;
  /**
   * How long a server may give no sign of life before another one takes over the recordings it ran
   * (default: 6_000). A recording that broke this way is noticed within 1.5 times this.
   */
  recordingOwnerTimeoutMs?: number;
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
  /** Started by the server for the room, or taken over by it: no participant can stop it. */
  automatic?: boolean;
  /** Why it last stopped; `consent_denied` keeps an automatic recording from starting again. */
  stopReason?: RecordingStopReason;
  /** Refreshed by the pod running the recording, so another pod can tell when that pod is gone. */
  ownerSeenAt?: number;
  startedAt: number;
  updatedAt: number;
}

export type RoomEventControl =
  | { kind: 'kick'; peerId: string; reason?: string }
  | { kind: 'closeRoom'; reason?: string }
  | { kind: 'admitLobby'; peerId: string }
  | { kind: 'rejectLobby'; peerId: string; reason?: string }
  | {
      kind: 'evictSession';
      peerId: string;
      /** Only connections of this session; without it, any session of the `peerId`. */
      sessionId?: string;
      keepConnectionId: string;
      reason?: string;
    }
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
