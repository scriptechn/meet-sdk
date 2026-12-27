import type { types as mediasoupTypes } from 'mediasoup';
import type {
  MediaAudioLevelsEvent,
  MediaKind,
  MediaPlaneDriver,
} from '@scriptechn/meet-protocol';
import type { VideoCodecName } from './codecs.js';

export interface MediaWorkerLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface EventEmitterLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off?(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

export interface ProducerLike extends EventEmitterLike {
  readonly id: string;
  readonly kind: MediaKind;
  readonly closed: boolean;
  readonly paused: boolean;
  readonly appData: Record<string, unknown>;
  readonly observer: EventEmitterLike;
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** One entry per received stream (simulcast layer). `fractionLost` counts 256ths. */
  getStats?(): Promise<ReadonlyArray<{ readonly fractionLost?: number; readonly bitrate?: number }>>;
  close(): void;
}

export interface ConsumerLike extends EventEmitterLike {
  readonly id: string;
  readonly producerId: string;
  readonly kind: MediaKind;
  readonly rtpParameters: Record<string, unknown>;
  readonly type: string;
  readonly closed: boolean;
  readonly producerPaused: boolean;
  readonly observer: EventEmitterLike;
  /** The stream sent to the consumer (`outbound-rtp`), next to the producer's own. */
  getStats?(): Promise<ReadonlyArray<{ readonly type?: string; readonly packetCount?: number }>>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  setPreferredLayers(layers: { spatialLayer: number; temporalLayer?: number }): Promise<void>;
  setPriority(priority: number): Promise<void>;
  requestKeyFrame(): Promise<void>;
  close(): void;
}

export interface WebRtcTransportLike extends EventEmitterLike {
  readonly id: string;
  readonly closed: boolean;
  readonly iceParameters: Record<string, unknown>;
  readonly iceCandidates: unknown[];
  readonly dtlsParameters: Record<string, unknown>;
  readonly sctpParameters?: Record<string, unknown>;
  readonly observer: EventEmitterLike;
  connect(params: { dtlsParameters: Record<string, unknown> }): Promise<void>;
  restartIce(): Promise<Record<string, unknown>>;
  setMaxIncomingBitrate?(bitrate: number): Promise<void>;
  produce(params: {
    kind: MediaKind;
    rtpParameters: Record<string, unknown>;
    appData?: Record<string, unknown>;
  }): Promise<ProducerLike>;
  consume(params: {
    producerId: string;
    rtpCapabilities: Record<string, unknown>;
    paused?: boolean;
  }): Promise<ConsumerLike>;
  close(): void;
}

export interface PlainTransportLike extends EventEmitterLike {
  readonly id: string;
  readonly closed: boolean;
  readonly tuple: { localIp?: string; localAddress?: string; localPort: number };
  readonly rtcpTuple?: { localIp?: string; localAddress?: string; localPort: number };
  readonly srtpParameters?: Record<string, unknown>;
  readonly observer: EventEmitterLike;
  connect(params: {
    ip?: string;
    port?: number;
    rtcpPort?: number;
    srtpParameters?: Record<string, unknown>;
  }): Promise<void>;
  produce(params: {
    kind: MediaKind;
    rtpParameters: Record<string, unknown>;
    appData?: Record<string, unknown>;
  }): Promise<ProducerLike>;
  consume(params: {
    producerId: string;
    rtpCapabilities: Record<string, unknown>;
    paused?: boolean;
  }): Promise<ConsumerLike>;
  close(): void;
}

export interface WebRtcServerLike extends EventEmitterLike {
  readonly id: string;
  readonly closed: boolean;
  readonly observer: EventEmitterLike;
  close(): void;
}

export interface AudioLevelObserverVolumeLike {
  readonly producer: ProducerLike;
  readonly volume: number;
}

export interface AudioLevelObserverLike extends EventEmitterLike {
  readonly id?: string;
  readonly closed: boolean;
  readonly observer?: EventEmitterLike;
  addProducer(params: { producerId: string }): Promise<void>;
  removeProducer?(params: { producerId: string }): Promise<void>;
  close(): void;
}

export interface RouterLike extends EventEmitterLike {
  readonly id: string;
  readonly closed: boolean;
  readonly rtpCapabilities: Record<string, unknown>;
  readonly observer: EventEmitterLike;
  canConsume(params: { producerId: string; rtpCapabilities: Record<string, unknown> }): boolean;
  createWebRtcTransport(options: {
    webRtcServer?: WebRtcServerLike;
    listenInfos?: mediasoupTypes.TransportListenInfo[];
    enableUdp?: boolean;
    enableTcp?: boolean;
    preferUdp?: boolean;
    preferTcp?: boolean;
    initialAvailableOutgoingBitrate?: number;
    appData?: Record<string, unknown>;
  }): Promise<WebRtcTransportLike>;
  createPlainTransport(options: {
    listenInfo: mediasoupTypes.TransportListenInfo;
    rtcpMux?: boolean;
    comedia?: boolean;
    enableSrtp?: boolean;
    /** Estimate what the connection can carry, and send no more than that. */
    enableBwe?: boolean;
    appData?: Record<string, unknown>;
  }): Promise<PlainTransportLike>;
  pipeToRouter(options: {
    producerId: string;
    router: RouterLike;
    keepId?: boolean;
    listenInfo?: mediasoupTypes.TransportListenInfo;
  }): Promise<{ pipeConsumer?: ConsumerLike; pipeProducer?: ProducerLike }>;
  createAudioLevelObserver?(options?: {
    maxEntries?: number;
    threshold?: number;
    interval?: number;
    appData?: Record<string, unknown>;
  }): Promise<AudioLevelObserverLike>;
  close(): void;
}

export interface WorkerLike extends EventEmitterLike {
  readonly pid: number;
  readonly closed: boolean;
  readonly observer: EventEmitterLike;
  createWebRtcServer(options: {
    listenInfos: mediasoupTypes.TransportListenInfo[];
  }): Promise<WebRtcServerLike>;
  createRouter(options: {
    mediaCodecs: mediasoupTypes.RouterRtpCodecCapability[];
    appData?: Record<string, unknown>;
  }): Promise<RouterLike>;
  getResourceUsage?(): Promise<{ ru_utime: number; ru_stime: number }>;
  close(): void;
}

export interface MediasoupEngineFactory {
  createWorker(options: {
    workerIndex: number;
    logLevel: mediasoupTypes.WorkerLogLevel;
    logTags: mediasoupTypes.WorkerLogTag[];
    rtcMinPort: number;
    rtcMaxPort: number;
  }): Promise<WorkerLike>;
}

export interface MediaWorkerEngineConfig {
  nodeId?: string;
  region?: string;
  listenIp?: string;
  announcedIp?: string;
  rtcMinPort?: number;
  rtcMaxPort?: number;
  numWorkers?: number;
  useWebRtcServer?: boolean;
  /**
   * Optional ordered allowlist of video codec families (`'h264' | 'vp8' | 'vp9'`) to expose
   * on created routers while always preserving `audio/opus` and `urn:3gpp:video-orientation`.
   * Ignored when explicit `mediaCodecs` are supplied.
   */
  videoCodecs?: readonly VideoCodecName[];
  mediaCodecs?: mediasoupTypes.RouterRtpCodecCapability[];
  initialAvailableOutgoingBitrate?: number;
  maxIncomingBitrate?: number;
  logLevel?: mediasoupTypes.WorkerLogLevel;
  logTags?: mediasoupTypes.WorkerLogTag[];
  engineFactory?: MediasoupEngineFactory;
  logger?: MediaWorkerLogger;
}

export interface MediaEngineStats {
  workers: number;
  routers: number;
  transports: number;
  producers: number;
  consumers: number;
  activeListeners: number;
}

export interface EmbeddedMediaDriver extends MediaPlaneDriver {
  readonly mode: 'embedded';
  getNodeId(): string;
  getStatus(): 'ready' | 'draining';
  drain(): void;
  getStats(): MediaEngineStats;
  onAudioLevels(handler: (event: MediaAudioLevelsEvent) => void): () => void;
}

export interface RedisCommandClientLike {
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  get(key: string): Promise<string | null>;
  mget?(...keys: string[]): Promise<Array<string | null>>;
  scan?(cursor: string | number, ...args: (string | number)[]): Promise<[string, string[]]>;
  keys?(pattern: string): Promise<string[]>;
  publish(channel: string, message: string): Promise<number>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface RedisSubClientLike {
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
  off?(event: 'message', listener: (channel: string, message: string) => void): unknown;
  removeListener?(event: 'message', listener: (channel: string, message: string) => void): unknown;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface MediaWorkerNodeConfig extends MediaWorkerEngineConfig {
  /** Redis connection URL (never logged) */
  redisUrl?: string;
  /** Optional pre-connected Redis command client (takes precedence over redisUrl) */
  redis?: RedisCommandClientLike;
  /** Optional pre-connected Redis subscriber client (takes precedence over redisUrl) */
  subRedis?: RedisSubClientLike;
  /** Optional Redis key/channel prefix for audio-levels pub/sub (defaults to 'meet:media') */
  keyPrefix?: string;
  /** Heartbeat TTL in seconds (default 10s so crashed nodes vanish automatically) */
  heartbeatTtlSeconds?: number;
  /** Heartbeat refresh interval in ms (default 3000ms) */
  heartbeatIntervalMs?: number;
}

export interface MediaWorkerNode {
  readonly nodeId: string;
  readonly region: string;
  getStatus(): 'ready' | 'draining';
  getStats(): MediaEngineStats;
  drain(): Promise<void>;
  waitForDrain(timeoutMs?: number): Promise<boolean>;
  publishHeartbeatNow(): Promise<void>;
  close(): Promise<void>;
}

export interface RemoteMediaDriverConfig {
  /** Redis connection URL (never logged) */
  redisUrl?: string;
  /** Optional pre-connected Redis command client */
  redis?: RedisCommandClientLike;
  /** Optional pre-connected Redis subscriber client */
  subRedis?: RedisSubClientLike;
  /** Optional Redis key/channel prefix for audio-levels pub/sub (defaults to 'meet:media') */
  keyPrefix?: string;
  /** RPC call timeout in ms (default 8000ms) */
  rpcTimeoutMs?: number;
  /** Periodic node-loss polling interval in ms (default 3000ms; set 0 to disable auto polling) */
  heartbeatPollIntervalMs?: number;
  /** Optional unique ID for this control-plane driver instance */
  driverId?: string;
  logger?: MediaWorkerLogger;
}

export interface RemoteMediaDriver extends MediaPlaneDriver {
  readonly mode: 'remote';
  checkNodesNow(): Promise<string[]>;
  onAudioLevels(handler: (event: MediaAudioLevelsEvent) => void): () => void;
}
