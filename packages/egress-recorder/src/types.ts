import type { RecordingStopReason } from '@scriptechn/meet-protocol';

export interface RecorderLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export type RecorderTrackKind = 'mic' | 'webcam' | 'screen';

export type WireStopReason =
  | 'user'
  | 'room_closed'
  | 'media_node_lost'
  | 'recorder_lost'
  | 'room_server_lost'
  | 'disk_full'
  | 'max_duration'
  | 'retention';

export interface RecorderPeerInfo {
  peerId: string;
  userId?: string;
  name?: string;
  picture?: string;
  userType?: string;
}

export interface RecorderPolicy {
  name: string;
  version: number;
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
  /** Direct recorder URL (e.g. 'http://127.0.0.1:3100') for simple/dev deployments */
  recorderUrl?: string;
  /** Optional static recorder ID when using `recorderUrl` (defaults to 'direct') */
  recorderId?: string;
  /** Redis connection URL for recorder discovery & `<db>:recording-events` channel (NEVER logged) */
  redisUrl?: string;
  /** Optional Redis DB index for `<db>:recording-events` scoping (parsed from `redisUrl` or defaults to 0) */
  redisDb?: number;
  /** Optional pre-connected Redis command client */
  redis?: RecorderRedisCommandClientLike;
  /** Optional pre-connected Redis subscriber client */
  subRedis?: RecorderRedisSubClientLike;
  /** Redis hash key holding active recorder instances (defaults to 'recorders:') */
  recordersHashKey?: string;
  /** Explicit Redis pub/sub channel override (defaults to listening on `<db>:recording-events` and `recording-events`) */
  recordingEventsChannel?: string;
  /** Optional SFU RTCP listen/announced IP override sent in `capture.trackConnected` */
  sfuRtcpIp?: string;
  /** Layout policy passed in `capture.start` (defaults to `{ name: 'auto', version: 1 }`) */
  policy?: RecorderPolicy;
  /** Enable SRTP on PlainTransports (default false, matching mediasoup-recorder 1.x) */
  enableSrtp?: boolean;
  /** Enable RTCP-mux on PlainTransports (default false; mediasoup-recorder 1.x requires rtcpMux: false) */
  rtcpMux?: boolean;
  /** Socket.IO connection + `recorderReady` timeout in ms (default 8000ms) */
  connectTimeoutMs?: number;
  /** Socket.IO request ack timeout in ms (default 8000ms) */
  ackTimeoutMs?: number;
  /**
   * How long a recorded track may stay without a single packet, while its producer isn't paused,
   * before `onTrackSilent` reports it (default 10000ms, 0 turns the check off)
   */
  silentTrackAfterMs?: number;
  /** Optional injectable Socket.IO factory (defaults to `socket.io-client`) */
  socketFactory?: RecorderSocketFactory;
  logger?: RecorderLogger;
}

export interface CaptureStartPayload {
  recordingId: string;
  startedAt: number;
  prefix?: string;
  accountId?: string;
  scopeId?: string;
  callId?: string;
  sessionId?: string;
  title?: string;
  startedByName?: string;
  policy?: RecorderPolicy;
  metadata?: Record<string, unknown>;
  peers?: RecorderPeerInfo[];
}

export interface CaptureStartAck {
  ok?: boolean;
  load?: number;
  error?: string;
}

export interface AllocateTrackPayload {
  recordingId: string;
  trackId: string;
  peerId: string;
  kind: RecorderTrackKind;
  codec: string;
  clockRate: number;
  rtpParameters: Record<string, unknown>;
}

export interface AllocateTrackAck {
  ip: string;
  port: number;
  rtcpPort: number;
  load?: number;
}

export interface TrackConnectedPayload {
  recordingId: string;
  trackId: string;
  consumerId?: string;
  rtcp: {
    ip: string;
    port: number;
  };
}

export interface ReleaseTrackPayload {
  recordingId: string;
  trackId: string;
}

export interface CaptureEventPayload {
  recordingId: string;
  event: {
    type: string;
    at?: number;
    [key: string]: unknown;
  };
}

export interface CaptureStopPayload {
  recordingId: string;
  reason: WireStopReason;
}

export interface RecorderRequestEnvelope<TData = Record<string, unknown>> {
  method: string;
  data: TData;
}

export interface RecorderNotificationEnvelope<TData = Record<string, unknown>> {
  method: string;
  data?: TData;
}

export interface RecorderReadyPayload {
  load?: number;
}

export interface NeedKeyFramePayload {
  recordingId?: string;
  trackId?: string;
  consumerId?: string;
  producerId?: string;
}

export interface CaptureEndedPayload {
  recordingId: string;
  roomId?: string;
  prefix?: string;
  status?: string;
  reason?: WireStopReason | RecordingStopReason | string;
  stopReason?: WireStopReason | RecordingStopReason | string;
  failReason?: string;
  failDetail?: string;
  artifacts?: string[];
  manifestKey?: string;
  eventsKey?: string;
  compositeKey?: string;
  mixedAudioKey?: string;
  thumbnailKey?: string;
  durationMs?: number;
  startedAt?: number;
  completedAt?: number;
  at?: number;
}
