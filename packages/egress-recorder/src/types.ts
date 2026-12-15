import type { MediaKind, MediaSource, RecordingStopReason } from '@scriptechn/meet-protocol';

export interface RecorderLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface RecorderEndpoint {
  id: string;
  host: string;
  port: number;
  tls?: boolean;
  load: number;
  url: string;
}

export interface RecorderSocketLike {
  readonly connected: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  emit(event: string, ...args: any[]): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off?(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  disconnect(): unknown;
}

export type RecorderSocketFactory = (
  url: string,
  options: {
    query: { clientId: string; secret: string };
    transports: string[];
    reconnection: boolean;
  },
) => RecorderSocketLike;

export interface RecorderRedisCommandClientLike {
  hgetall(key: string): Promise<Record<string, string>>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface RecorderRedisSubClientLike {
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
  off?(event: 'message', listener: (channel: string, message: string) => void): unknown;
  removeListener?(event: 'message', listener: (channel: string, message: string) => void): unknown;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface RecorderEgressConfig {
  /** Client identifier sent in Socket.IO handshake query */
  clientId: string;
  /** Shared secret sent in Socket.IO handshake query (NEVER logged) */
  secret: string;
  /** Direct recorder URL (e.g. 'http://localhost:4000') for simple/dev deployments */
  recorderUrl?: string;
  /** Optional static recorder ID when using `recorderUrl` (defaults to 'direct') */
  recorderId?: string;
  /** Redis connection URL for recorder discovery & `recording-events` channel (NEVER logged) */
  redisUrl?: string;
  /** Optional pre-connected Redis command client */
  redis?: RecorderRedisCommandClientLike;
  /** Optional pre-connected Redis subscriber client */
  subRedis?: RecorderRedisSubClientLike;
  /** Redis hash key holding active recorder instances (defaults to 'recorders:') */
  recordersHashKey?: string;
  /** Redis pub/sub channel for finalized recording artifacts (defaults to 'recording-events') */
  recordingEventsChannel?: string;
  /** Enable SRTP on PlainTransports (default false, matching mediasoup-recorder 1.1.x; future-proofed) */
  enableSrtp?: boolean;
  /** Enable RTCP-mux on PlainTransports (default false) */
  rtcpMux?: boolean;
  /** Socket.IO connection timeout in ms (default 8000ms) */
  connectTimeoutMs?: number;
  /** Socket.IO ack timeout in ms (default 8000ms) */
  ackTimeoutMs?: number;
  /** Optional injectable Socket.IO factory (defaults to `socket.io-client`) */
  socketFactory?: RecorderSocketFactory;
  logger?: RecorderLogger;
}

export interface CaptureStartPayload {
  recordingId: string;
  roomId: string;
  startedAt: number;
  prefix: string;
  title?: string;
  startedByName?: string;
  audioOnly?: boolean;
  metadata?: Record<string, unknown>;
  peers: Array<{
    peerId: string;
    participantId: string;
    displayName: string;
    role?: string;
  }>;
}

export interface CaptureStartAck {
  ok?: boolean;
  error?: string;
  rtpCapabilities?: Record<string, unknown>;
}

export interface AllocateTrackPayload {
  recordingId: string;
  peerId: string;
  producerId: string;
  kind: MediaKind;
  source: MediaSource;
  enableSrtp?: boolean;
  srtpParameters?: Record<string, unknown>;
}

export interface AllocateTrackAck {
  ok?: boolean;
  error?: string;
  trackId: string;
  ip: string;
  port: number;
  rtcpPort?: number;
  srtpParameters?: Record<string, unknown>;
  rtpCapabilities?: Record<string, unknown>;
}

export interface TrackConnectedPayload {
  recordingId: string;
  trackId: string;
  peerId: string;
  producerId: string;
  consumerId: string;
  kind: MediaKind;
  source: MediaSource;
  rtpParameters: Record<string, unknown>;
}

export interface NeedKeyFramePayload {
  recordingId?: string;
  consumerId?: string;
  producerId?: string;
  trackId?: string;
}

export interface CaptureEndedPayload {
  recordingId: string;
  roomId?: string;
  prefix?: string;
  status?: string;
  reason?: RecordingStopReason | string;
  stopReason?: RecordingStopReason | string;
  failReason?: string;
  artifacts?: string[];
  manifestKey?: string;
  eventsKey?: string;
  compositeKey?: string;
  mixedAudioKey?: string;
  thumbnailKey?: string;
  durationMs?: number;
  startedAt?: number;
  completedAt?: number;
}
