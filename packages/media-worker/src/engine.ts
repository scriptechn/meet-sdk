import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type { types as mediasoupTypes } from 'mediasoup';
import {
  MeetProtocolError,
  type CreatedConsumerInfo,
  type CreatedTransportInfo,
  type MediaAudioLevelsEvent,
  type MediaKind,
  type MediaNodeHeartbeat,
  type MediaSource,
  type PlainTransportInfo,
} from '@scriptechn/meet-protocol';
import { cloneDefaultMediaCodecs, resolveMediaCodecs } from './codecs.js';
import { createMediasoupEngineFactory } from './mediasoup-factory.js';
import type {
  AudioLevelObserverLike,
  AudioLevelObserverVolumeLike,
  ConsumerLike,
  EventEmitterLike,
  MediaEngineStats,
  MediaWorkerEngineConfig,
  MediaWorkerLogger,
  MediasoupEngineFactory,
  PlainTransportLike,
  ProducerLike,
  RouterLike,
  WebRtcServerLike,
  WebRtcTransportLike,
  WorkerLike,
} from './types.js';

interface WorkerRecord {
  index: number;
  worker: WorkerLike;
  webRtcServer?: WebRtcServerLike;
  routerIds: Set<string>;
  cleanups: Array<() => void>;
}

interface RouterRecord {
  id: string;
  roomId: string;
  workerIndex: number;
  router: RouterLike;
  audioLevelObserver?: AudioLevelObserverLike;
  audioProducerPeerIds: Map<string, string>;
  wasSpeaking: boolean;
  transportIds: Set<string>;
  cleanups: Array<() => void>;
}

interface TransportRecord {
  id: string;
  kind: 'webrtc' | 'plain';
  routerId: string;
  peerId?: string;
  transport: WebRtcTransportLike | PlainTransportLike;
  producerIds: Set<string>;
  consumerIds: Set<string>;
  cleanups: Array<() => void>;
}

interface ProducerRecord {
  id: string;
  routerId: string;
  transportId?: string;
  peerId?: string;
  producer: ProducerLike;
  cleanups: Array<() => void>;
}

interface ConsumerRecord {
  id: string;
  routerId: string;
  transportId: string;
  producerId: string;
  consumer: ConsumerLike;
  cleanups: Array<() => void>;
}

export const DEFAULT_INITIAL_AVAILABLE_OUTGOING_BITRATE = 600_000;
export const DEFAULT_MAX_INCOMING_BITRATE = 2_500_000;
export const DEFAULT_AUDIO_CONSUMER_PRIORITY = 255;
export const DEFAULT_VIDEO_CONSUMER_PRIORITY = 128;

/**
 * Normalizes a mediasoup AudioLevelObserver dBov value (typically `-127..0`, threshold `-50`)
 * into a UI-friendly `0..1` voice activity level.
 */
export function normalizeAudioVolume(volumeDb: number): number {
  if (!Number.isFinite(volumeDb)) return 0;
  return Math.max(0, Math.min(1, Number(((volumeDb + 55) / 45).toFixed(2))));
}

function removeListenerSafe(
  emitter: EventEmitterLike,
  event: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listener: (...args: any[]) => void,
): void {
  if (typeof emitter.off === 'function') {
    emitter.off(event, listener);
  } else if (typeof emitter.removeListener === 'function') {
    emitter.removeListener(event, listener);
  }
}

/**
 * Leak-free, single-node mediasoup SFU worker engine.
 *
 * Guarantees:
 * - Zero global singletons (all state is instance-scoped).
 * - Every attached event listener is tracked and removed on entity close.
 * - NEVER strips `urn:3gpp:video-orientation` header extensions from router capabilities.
 * - NEVER logs secrets or raw configuration objects.
 * - Supports graceful `drain()` so active calls finish naturally while new rooms are rejected.
 */
export class MediaWorkerEngine {
  readonly nodeId: string;
  readonly region: string;
  readonly listenIp: string;
  readonly announcedIp: string;

  private readonly rtcMinPort: number;
  private readonly rtcMaxPort: number;
  private readonly numWorkers: number;
  private readonly useWebRtcServer: boolean;
  private readonly mediaCodecs: mediasoupTypes.RouterRtpCodecCapability[];
  private readonly initialAvailableOutgoingBitrate: number;
  private readonly maxIncomingBitrate: number;
  private readonly logLevel: mediasoupTypes.WorkerLogLevel;
  private readonly logTags: mediasoupTypes.WorkerLogTag[];
  private readonly factory: MediasoupEngineFactory;
  private readonly logger?: MediaWorkerLogger;

  private readonly workers = new Map<number, WorkerRecord>();
  private readonly routers = new Map<string, RouterRecord>();
  private readonly transports = new Map<string, TransportRecord>();
  private readonly producers = new Map<string, ProducerRecord>();
  private readonly consumers = new Map<string, ConsumerRecord>();
  // O(1) secondary indices so closing a producer or router never scans all entities on the node
  private readonly consumerIdsByProducer = new Map<string, Set<string>>();
  private readonly pipedProducerIdsByRouter = new Map<string, Set<string>>();

  private status: 'ready' | 'draining' = 'ready';
  private initialized = false;
  private closed = false;
  private initPromise?: Promise<void>;
  private activeListenerCount = 0;
  private nextWorkerCursor = 0;
  private readonly drainWaiters = new Set<() => void>();
  private readonly audioLevelHandlers = new Set<(event: MediaAudioLevelsEvent) => void>();

  constructor(config: MediaWorkerEngineConfig = {}) {
    this.nodeId = config.nodeId?.trim() || `media-${randomUUID().slice(0, 8)}`;
    this.region = config.region?.trim() || 'default';
    this.listenIp = config.listenIp?.trim() || '0.0.0.0';
    this.announcedIp = config.announcedIp?.trim() || '127.0.0.1';
    this.rtcMinPort = config.rtcMinPort ?? 40000;
    this.rtcMaxPort = config.rtcMaxPort ?? 49999;
    this.numWorkers = Math.max(1, config.numWorkers ?? Math.min(2, Math.max(1, os.cpus().length)));
    this.useWebRtcServer = config.useWebRtcServer ?? true;
    this.mediaCodecs = config.mediaCodecs
      ? config.mediaCodecs.map((c) => ({ ...c, ...(c.parameters ? { parameters: { ...c.parameters } } : {}) }))
      : config.videoCodecs !== undefined
        ? resolveMediaCodecs(config.videoCodecs)
        : cloneDefaultMediaCodecs();
    this.initialAvailableOutgoingBitrate =
      config.initialAvailableOutgoingBitrate ?? DEFAULT_INITIAL_AVAILABLE_OUTGOING_BITRATE;
    this.maxIncomingBitrate = config.maxIncomingBitrate ?? DEFAULT_MAX_INCOMING_BITRATE;
    this.logLevel = config.logLevel ?? 'warn';
    this.logTags = config.logTags ?? ['ice', 'dtls', 'rtp', 'srtp', 'rtcp'];
    this.factory = config.engineFactory ?? createMediasoupEngineFactory();
    this.logger = config.logger;
  }

  private trackListener(
    emitter: EventEmitterLike | undefined,
    event: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (...args: any[]) => void,
    cleanups: Array<() => void>,
  ): void {
    if (!emitter) return;
    emitter.on(event, listener);
    this.activeListenerCount += 1;
    let removed = false;
    cleanups.push(() => {
      if (removed) return;
      removed = true;
      removeListenerSafe(emitter, event, listener);
      this.activeListenerCount = Math.max(0, this.activeListenerCount - 1);
    });
  }

  private runCleanups(cleanups: Array<() => void>): void {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {
        // Never allow cleanup error to skip subsequent listener removals
      }
    }
  }

  async init(): Promise<void> {
    if (this.closed) {
      throw new MeetProtocolError('MEDIA_WORKER_UNAVAILABLE', 'Media worker engine is closed');
    }
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const totalPorts = Math.max(this.numWorkers, this.rtcMaxPort - this.rtcMinPort + 1);
      const portsPerWorker = Math.max(1, Math.floor(totalPorts / this.numWorkers));

      for (let i = 0; i < this.numWorkers; i += 1) {
        const minPort = this.rtcMinPort + i * portsPerWorker;
        const maxPort =
          i === this.numWorkers - 1 ? this.rtcMaxPort : Math.min(this.rtcMaxPort, minPort + portsPerWorker - 1);

        const worker = await this.factory.createWorker({
          workerIndex: i,
          logLevel: this.logLevel,
          logTags: this.logTags,
          rtcMinPort: minPort,
          rtcMaxPort: maxPort,
        });

        const cleanups: Array<() => void> = [];
        let webRtcServer: WebRtcServerLike | undefined;

        if (this.useWebRtcServer) {
          const serverPort = minPort;
          webRtcServer = await worker.createWebRtcServer({
            listenInfos: [
              {
                protocol: 'udp',
                ip: this.listenIp,
                announcedAddress: this.announcedIp,
                port: serverPort,
              },
              {
                protocol: 'tcp',
                ip: this.listenIp,
                announcedAddress: this.announcedIp,
                port: serverPort,
              },
            ],
          });
        }

        const record: WorkerRecord = {
          index: i,
          worker,
          webRtcServer,
          routerIds: new Set(),
          cleanups,
        };
        this.workers.set(i, record);

        const onDied = () => {
          this.logger?.error('mediasoup worker died unexpectedly', {
            nodeId: this.nodeId,
            workerIndex: i,
          });
          this.cleanupWorkerRecord(i);
        };
        this.trackListener(worker, 'died', onDied, cleanups);
      }

      this.initialized = true;
    })();

    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = undefined;
      throw err;
    }
  }

  getStatus(): 'ready' | 'draining' {
    return this.status;
  }

  drain(): void {
    this.status = 'draining';
    this.checkDrainComplete();
  }

  onAudioLevels(handler: (event: MediaAudioLevelsEvent) => void): () => void {
    this.audioLevelHandlers.add(handler);
    return () => {
      this.audioLevelHandlers.delete(handler);
    };
  }

  private emitAudioLevels(event: MediaAudioLevelsEvent): void {
    if (this.closed || this.audioLevelHandlers.size === 0) return;
    for (const handler of Array.from(this.audioLevelHandlers)) {
      try {
        handler(event);
      } catch (err) {
        this.logger?.error('onAudioLevels handler threw error', {
          nodeId: this.nodeId,
          roomId: event.roomId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  getStats(): MediaEngineStats {
    return {
      workers: this.workers.size,
      routers: this.routers.size,
      transports: this.transports.size,
      producers: this.producers.size,
      consumers: this.consumers.size,
      activeListeners: this.activeListenerCount,
    };
  }

  getHeartbeat(): MediaNodeHeartbeat {
    const cpuCount = Math.max(1, os.cpus().length);
    const loadAvg1m = os.loadavg()[0] ?? 0;
    const cpuLoad = Math.min(1, Math.max(0, Number((loadAvg1m / cpuCount).toFixed(4))));

    return {
      nodeId: this.nodeId,
      region: this.region,
      announcedIp: this.announcedIp,
      status: this.status,
      cpuLoad,
      workerCount: Math.max(1, this.workers.size || this.numWorkers),
      activeRouters: this.routers.size,
      activeTransports: this.transports.size,
      updatedAt: Date.now(),
    };
  }

  waitForZeroRouters(timeoutMs = 60_000): Promise<boolean> {
    if (this.routers.size === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (result: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.drainWaiters.delete(onZero);
        resolve(result);
      };
      const onZero = () => done(true);
      const timer = setTimeout(() => done(this.routers.size === 0), timeoutMs);
      this.drainWaiters.add(onZero);
    });
  }

  private checkDrainComplete(): void {
    if (this.routers.size === 0) {
      for (const waiter of this.drainWaiters) {
        waiter();
      }
      this.drainWaiters.clear();
    }
  }

  private pickWorker(): WorkerRecord {
    const candidates = Array.from(this.workers.values()).filter((w) => !w.worker.closed);
    if (candidates.length === 0) {
      throw new MeetProtocolError('MEDIA_WORKER_UNAVAILABLE', 'No healthy mediasoup workers available');
    }
    // Prefer lowest active router count, tie-break with round-robin cursor
    let best = candidates[this.nextWorkerCursor % candidates.length]!;
    for (const candidate of candidates) {
      if (candidate.routerIds.size < best.routerIds.size) {
        best = candidate;
      }
    }
    this.nextWorkerCursor = (this.nextWorkerCursor + 1) % candidates.length;
    return best;
  }

  async createRouter(params: {
    roomId: string;
  }): Promise<{ nodeId: string; routerId: string; rtpCapabilities: Record<string, unknown> }> {
    if (this.closed || this.status === 'draining') {
      throw new MeetProtocolError(
        'MEDIA_WORKER_UNAVAILABLE',
        `Media worker node ${this.nodeId} is ${this.closed ? 'closed' : 'draining'}`,
      );
    }
    await this.init();
    const workerRec = this.pickWorker();

    // Pass full mediaCodecs and NEVER strip urn:3gpp:video-orientation
    const router = await workerRec.worker.createRouter({
      mediaCodecs: this.mediaCodecs,
      appData: { roomId: params.roomId },
    });

    const cleanups: Array<() => void> = [];
    let audioLevelObserver: AudioLevelObserverLike | undefined;
    if (typeof router.createAudioLevelObserver === 'function') {
      try {
        audioLevelObserver = await router.createAudioLevelObserver({
          maxEntries: 6,
          threshold: -50,
          interval: 200,
        });
      } catch (err) {
        this.logger?.warn('Failed to create AudioLevelObserver for router', {
          nodeId: this.nodeId,
          roomId: params.roomId,
          routerId: router.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (this.closed || router.closed) {
      if (audioLevelObserver && !audioLevelObserver.closed) {
        try {
          audioLevelObserver.close();
        } catch {
          // Ignore close errors during shutdown race
        }
      }
      if (!router.closed) {
        router.close();
      }
      throw new MeetProtocolError('MEDIA_WORKER_UNAVAILABLE', 'Media worker engine is closed');
    }

    const routerRec: RouterRecord = {
      id: router.id,
      roomId: params.roomId,
      workerIndex: workerRec.index,
      router,
      audioLevelObserver,
      audioProducerPeerIds: new Map(),
      wasSpeaking: false,
      transportIds: new Set(),
      cleanups,
    };

    this.routers.set(router.id, routerRec);
    workerRec.routerIds.add(router.id);

    this.trackListener(
      router.observer,
      'close',
      () => this.cleanupRouterRecord(router.id),
      cleanups,
    );

    if (audioLevelObserver) {
      const onVolumes = (volumes: AudioLevelObserverVolumeLike[]) => {
        if (this.closed || !this.routers.has(routerRec.id)) return;
        const levels: Record<string, number> = {};
        let activeSpeakerPeerId: string | null = null;
        let topVolume: number | undefined;

        for (const entry of volumes) {
          const producerId = entry?.producer?.id;
          if (!producerId) continue;
          const peerId =
            routerRec.audioProducerPeerIds.get(producerId) ??
            (typeof entry.producer.appData?.peerId === 'string'
              ? entry.producer.appData.peerId
              : undefined);
          if (!peerId) continue;

          const normalized = normalizeAudioVolume(entry.volume);
          const existing = levels[peerId];
          if (existing === undefined || normalized > existing) {
            levels[peerId] = normalized;
          }
          if (topVolume === undefined || entry.volume > topVolume) {
            topVolume = entry.volume;
            activeSpeakerPeerId = peerId;
          }
        }

        if (activeSpeakerPeerId === null) {
          if (routerRec.wasSpeaking) {
            routerRec.wasSpeaking = false;
            this.emitAudioLevels({
              roomId: routerRec.roomId,
              activeSpeakerPeerId: null,
              levels: {},
            });
          }
          return;
        }

        routerRec.wasSpeaking = true;
        this.emitAudioLevels({
          roomId: routerRec.roomId,
          activeSpeakerPeerId,
          ...(topVolume !== undefined ? { volume: topVolume } : {}),
          levels,
        });
      };

      const onSilence = () => {
        if (this.closed || !this.routers.has(routerRec.id)) return;
        if (!routerRec.wasSpeaking) return;
        routerRec.wasSpeaking = false;
        this.emitAudioLevels({
          roomId: routerRec.roomId,
          activeSpeakerPeerId: null,
          levels: {},
        });
      };

      this.trackListener(audioLevelObserver, 'volumes', onVolumes, cleanups);
      this.trackListener(audioLevelObserver, 'silence', onSilence, cleanups);
    }

    return {
      nodeId: this.nodeId,
      routerId: router.id,
      rtpCapabilities: router.rtpCapabilities,
    };
  }

  async closeRouter(params: { routerId: string }): Promise<void> {
    const routerRec = this.routers.get(params.routerId);
    if (!routerRec) return;
    if (!routerRec.router.closed) {
      routerRec.router.close();
    }
    this.cleanupRouterRecord(params.routerId);
  }

  async getRouterRtpCapabilities(params: { routerId: string }): Promise<Record<string, unknown>> {
    const routerRec = this.requireRouter(params.routerId);
    // Preserve router.rtpCapabilities intact (including urn:3gpp:video-orientation)
    return routerRec.router.rtpCapabilities;
  }

  async createWebRtcTransport(params: {
    routerId: string;
    peerId: string;
    direction: 'send' | 'recv';
    forceTcp?: boolean;
  }): Promise<CreatedTransportInfo> {
    const routerRec = this.requireRouter(params.routerId);
    const workerRec = this.workers.get(routerRec.workerIndex);

    const forceTcp = Boolean(params.forceTcp);
    const transport = await routerRec.router.createWebRtcTransport({
      ...(workerRec?.webRtcServer
        ? { webRtcServer: workerRec.webRtcServer }
        : {
            listenInfos: [
              {
                protocol: 'udp',
                ip: this.listenIp,
                announcedAddress: this.announcedIp,
              },
              {
                protocol: 'tcp',
                ip: this.listenIp,
                announcedAddress: this.announcedIp,
              },
            ],
          }),
      enableUdp: !forceTcp,
      enableTcp: true,
      preferUdp: !forceTcp,
      preferTcp: forceTcp,
      initialAvailableOutgoingBitrate: this.initialAvailableOutgoingBitrate,
      appData: { peerId: params.peerId, direction: params.direction },
    });

    if (
      params.direction === 'send' &&
      this.maxIncomingBitrate > 0 &&
      typeof transport.setMaxIncomingBitrate === 'function'
    ) {
      try {
        await transport.setMaxIncomingBitrate(this.maxIncomingBitrate);
      } catch (err) {
        this.logger?.warn('Failed to set maxIncomingBitrate on send WebRtcTransport', {
          nodeId: this.nodeId,
          transportId: transport.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.registerTransport(routerRec, 'webrtc', transport, params.peerId);

    return {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
      ...(transport.sctpParameters ? { sctpParameters: transport.sctpParameters } : {}),
    };
  }

  async connectWebRtcTransport(params: {
    transportId: string;
    dtlsParameters: Record<string, unknown>;
  }): Promise<void> {
    const rec = this.requireTransport(params.transportId);
    if (rec.kind !== 'webrtc') {
      throw new MeetProtocolError('INVALID_PAYLOAD', `Transport ${params.transportId} is not a WebRtcTransport`);
    }
    await (rec.transport as WebRtcTransportLike).connect({
      dtlsParameters: params.dtlsParameters,
    });
  }

  async restartIce(params: { transportId: string }): Promise<Record<string, unknown>> {
    const rec = this.requireTransport(params.transportId);
    if (rec.kind !== 'webrtc') {
      throw new MeetProtocolError('INVALID_PAYLOAD', `Transport ${params.transportId} is not a WebRtcTransport`);
    }
    return (rec.transport as WebRtcTransportLike).restartIce();
  }

  async closeTransport(params: { transportId: string }): Promise<void> {
    const rec = this.transports.get(params.transportId);
    if (!rec) return;
    if (!rec.transport.closed) {
      rec.transport.close();
    }
    this.cleanupTransportRecord(params.transportId);
  }

  async produce(params: {
    transportId: string;
    kind: MediaKind;
    source: MediaSource;
    rtpParameters: Record<string, unknown>;
    appData?: Record<string, unknown>;
  }): Promise<{ producerId: string }> {
    const rec = this.requireTransport(params.transportId);
    const peerId =
      typeof params.appData?.peerId === 'string' && params.appData.peerId
        ? params.appData.peerId
        : rec.peerId;
    const producer = await rec.transport.produce({
      kind: params.kind,
      rtpParameters: params.rtpParameters,
      appData: {
        ...(params.appData ?? {}),
        ...(peerId ? { peerId } : {}),
        source: params.source,
      },
    });

    this.registerProducer(rec.routerId, rec.id, producer, peerId);
    return { producerId: producer.id };
  }

  async closeProducer(params: { producerId: string }): Promise<void> {
    const rec = this.producers.get(params.producerId);
    if (!rec) return;
    if (!rec.producer.closed) {
      rec.producer.close();
    }
    this.cleanupProducerRecord(params.producerId);
  }

  async pauseProducer(params: { producerId: string }): Promise<void> {
    const rec = this.requireProducer(params.producerId);
    await rec.producer.pause();
  }

  async resumeProducer(params: { producerId: string }): Promise<void> {
    const rec = this.requireProducer(params.producerId);
    await rec.producer.resume();
  }

  async consume(params: {
    routerId: string;
    transportId: string;
    producerId: string;
    rtpCapabilities: Record<string, unknown>;
    paused?: boolean;
  }): Promise<CreatedConsumerInfo> {
    const routerRec = this.requireRouter(params.routerId);
    const transportRec = this.requireTransport(params.transportId);
    if (transportRec.routerId !== routerRec.id) {
      throw new MeetProtocolError(
        'INVALID_PAYLOAD',
        `Transport ${params.transportId} does not belong to router ${params.routerId}`,
      );
    }

    if (
      !routerRec.router.canConsume({
        producerId: params.producerId,
        rtpCapabilities: params.rtpCapabilities,
      })
    ) {
      throw new MeetProtocolError(
        'MEDIA_WORKER_ERROR',
        `Router ${params.routerId} cannot consume producer ${params.producerId} with supplied RTP capabilities`,
      );
    }

    const consumer = await transportRec.transport.consume({
      producerId: params.producerId,
      rtpCapabilities: params.rtpCapabilities,
      paused: params.paused ?? true,
    });

    this.registerConsumer(routerRec.id, transportRec.id, consumer);

    // Prioritize audio RTP packets (255) strictly ahead of video (128) under BWE congestion
    if (transportRec.kind === 'webrtc' && typeof consumer.setPriority === 'function') {
      const defaultPriority =
        consumer.kind === 'audio'
          ? DEFAULT_AUDIO_CONSUMER_PRIORITY
          : DEFAULT_VIDEO_CONSUMER_PRIORITY;
      try {
        await consumer.setPriority(defaultPriority);
      } catch (err) {
        this.logger?.warn('Failed to apply default consumer RTP priority', {
          nodeId: this.nodeId,
          consumerId: consumer.id,
          kind: consumer.kind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      id: consumer.id,
      producerId: consumer.producerId,
      kind: consumer.kind,
      rtpParameters: consumer.rtpParameters,
      type: consumer.type,
      producerPaused: consumer.producerPaused,
    };
  }

  async closeConsumer(params: { consumerId: string }): Promise<void> {
    const rec = this.consumers.get(params.consumerId);
    if (!rec) return;
    if (!rec.consumer.closed) {
      rec.consumer.close();
    }
    this.cleanupConsumerRecord(params.consumerId);
  }

  async pauseConsumer(params: { consumerId: string }): Promise<void> {
    const rec = this.requireConsumer(params.consumerId);
    await rec.consumer.pause();
  }

  async resumeConsumer(params: { consumerId: string }): Promise<void> {
    const rec = this.requireConsumer(params.consumerId);
    await rec.consumer.resume();
  }

  async setConsumerPreferredLayers(params: {
    consumerId: string;
    spatialLayer: number;
    temporalLayer?: number;
  }): Promise<void> {
    const rec = this.requireConsumer(params.consumerId);
    await rec.consumer.setPreferredLayers({
      spatialLayer: params.spatialLayer,
      ...(params.temporalLayer !== undefined ? { temporalLayer: params.temporalLayer } : {}),
    });
  }

  async setConsumerPriority(params: { consumerId: string; priority: number }): Promise<void> {
    const rec = this.requireConsumer(params.consumerId);
    await rec.consumer.setPriority(params.priority);
  }

  async getProducerLoss(params: { producerId: string }): Promise<number | null> {
    const rec = this.producers.get(params.producerId);
    if (!rec || rec.producer.closed || typeof rec.producer.getStats !== 'function') return null;
    const streams = await rec.producer.getStats();
    const losses = streams
      .filter((s) => typeof s.fractionLost === 'number' && (s.bitrate === undefined || s.bitrate > 0))
      .map((s) => (s.fractionLost! / 256) * 100);
    return losses.length > 0 ? Math.round(Math.max(...losses) * 10) / 10 : null;
  }

  async getConsumerActivity(params: {
    consumerId: string;
  }): Promise<{ packets: number; producerPaused: boolean } | null> {
    const consumer = this.consumers.get(params.consumerId)?.consumer;
    if (!consumer || consumer.closed || typeof consumer.getStats !== 'function') return null;
    const stats = await consumer.getStats();
    return {
      packets: stats
        .filter((s) => s.type === 'outbound-rtp')
        .reduce((sum, s) => sum + (s.packetCount ?? 0), 0),
      producerPaused: consumer.producerPaused,
    };
  }

  async requestConsumerKeyFrame(params: { consumerId: string }): Promise<void> {
    const rec = this.requireConsumer(params.consumerId);
    await rec.consumer.requestKeyFrame();
  }

  async createPlainTransport(params: {
    routerId: string;
    enableSrtp?: boolean;
    rtcpMux?: boolean;
    comedia?: boolean;
  }): Promise<PlainTransportInfo> {
    const routerRec = this.requireRouter(params.routerId);
    const transport = await routerRec.router.createPlainTransport({
      listenInfo: {
        protocol: 'udp',
        ip: this.listenIp,
        announcedAddress: this.announcedIp,
      },
      rtcpMux: params.rtcpMux ?? false,
      comedia: params.comedia ?? false,
      enableSrtp: params.enableSrtp ?? false,
      // It leads to a recorder in the same network. With the estimate on, mediasoup assumes 600 kbps
      // and sends nothing above it, so a sender's only video size could never reach the recorder.
      enableBwe: false,
    });

    this.registerTransport(routerRec, 'plain', transport);

    const ip = transport.tuple.localAddress ?? transport.tuple.localIp ?? this.announcedIp;
    return {
      id: transport.id,
      ip,
      port: transport.tuple.localPort,
      ...(transport.rtcpTuple ? { rtcpPort: transport.rtcpTuple.localPort } : {}),
      ...(transport.srtpParameters ? { srtpParameters: transport.srtpParameters } : {}),
    };
  }

  async connectPlainTransport(params: {
    transportId: string;
    ip: string;
    port: number;
    rtcpPort?: number;
    srtpParameters?: Record<string, unknown>;
  }): Promise<void> {
    const rec = this.requireTransport(params.transportId);
    if (rec.kind !== 'plain') {
      throw new MeetProtocolError('INVALID_PAYLOAD', `Transport ${params.transportId} is not a PlainTransport`);
    }
    await (rec.transport as PlainTransportLike).connect({
      ip: params.ip,
      port: params.port,
      ...(params.rtcpPort !== undefined ? { rtcpPort: params.rtcpPort } : {}),
      ...(params.srtpParameters ? { srtpParameters: params.srtpParameters } : {}),
    });
  }

  async pipeProducerToRouter(params: {
    sourceRouterId: string;
    targetRouterId: string;
    producerId: string;
  }): Promise<{ pipedProducerId: string }> {
    const sourceRouter = this.requireRouter(params.sourceRouterId);
    const targetRouter = this.requireRouter(params.targetRouterId);
    const sourceProducer = this.requireProducer(params.producerId);

    if (sourceRouter.id === targetRouter.id) {
      return { pipedProducerId: params.producerId };
    }

    const keepId = sourceRouter.workerIndex !== targetRouter.workerIndex;
    const { pipeProducer } = await sourceRouter.router.pipeToRouter({
      producerId: params.producerId,
      router: targetRouter.router,
      keepId,
      listenInfo: { protocol: 'udp', ip: '127.0.0.1' },
    });

    if (!pipeProducer) {
      throw new MeetProtocolError(
        'MEDIA_WORKER_ERROR',
        `Failed to pipe producer ${params.producerId} to router ${params.targetRouterId}`,
      );
    }

    const pipedPeerId =
      sourceProducer.peerId ??
      (typeof pipeProducer.appData?.peerId === 'string' ? pipeProducer.appData.peerId : undefined);
    this.registerProducer(targetRouter.id, undefined, pipeProducer, pipedPeerId);
    return { pipedProducerId: pipeProducer.id };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.status = 'draining';

    for (const routerId of Array.from(this.routers.keys())) {
      await this.closeRouter({ routerId });
    }
    for (const workerIdx of Array.from(this.workers.keys())) {
      this.cleanupWorkerRecord(workerIdx, true);
    }

    this.routers.clear();
    this.transports.clear();
    this.producers.clear();
    this.consumers.clear();
    this.consumerIdsByProducer.clear();
    this.pipedProducerIdsByRouter.clear();
    this.workers.clear();
    this.audioLevelHandlers.clear();
    this.checkDrainComplete();
  }

  // --- Internal registration & leak-free cleanup helpers ---

  private registerTransport(
    routerRec: RouterRecord,
    kind: 'webrtc' | 'plain',
    transport: WebRtcTransportLike | PlainTransportLike,
    peerId?: string,
  ): void {
    const cleanups: Array<() => void> = [];
    const rec: TransportRecord = {
      id: transport.id,
      kind,
      routerId: routerRec.id,
      ...(peerId ? { peerId } : {}),
      transport,
      producerIds: new Set(),
      consumerIds: new Set(),
      cleanups,
    };
    this.transports.set(transport.id, rec);
    routerRec.transportIds.add(transport.id);

    this.trackListener(
      transport.observer,
      'close',
      () => this.cleanupTransportRecord(transport.id),
      cleanups,
    );
    this.trackListener(
      transport,
      'routerclose',
      () => this.cleanupTransportRecord(transport.id),
      cleanups,
    );
  }

  private registerProducer(
    routerId: string,
    transportId: string | undefined,
    producer: ProducerLike,
    peerId?: string,
  ): void {
    const resolvedPeerId =
      peerId ??
      (typeof producer.appData?.peerId === 'string' && producer.appData.peerId
        ? producer.appData.peerId
        : undefined);
    const cleanups: Array<() => void> = [];
    const rec: ProducerRecord = {
      id: producer.id,
      routerId,
      transportId,
      ...(resolvedPeerId ? { peerId: resolvedPeerId } : {}),
      producer,
      cleanups,
    };
    this.producers.set(producer.id, rec);
    if (transportId) {
      this.transports.get(transportId)?.producerIds.add(producer.id);
    } else {
      let set = this.pipedProducerIdsByRouter.get(routerId);
      if (!set) {
        set = new Set();
        this.pipedProducerIdsByRouter.set(routerId, set);
      }
      set.add(producer.id);
    }

    if (producer.kind === 'audio') {
      const routerRec = this.routers.get(routerId);
      if (routerRec) {
        if (resolvedPeerId) {
          routerRec.audioProducerPeerIds.set(producer.id, resolvedPeerId);
        }
        if (routerRec.audioLevelObserver && !routerRec.audioLevelObserver.closed) {
          void routerRec.audioLevelObserver
            .addProducer({ producerId: producer.id })
            .catch(() => {});
        }
      }
    }

    this.trackListener(
      producer.observer,
      'close',
      () => this.cleanupProducerRecord(producer.id),
      cleanups,
    );
    this.trackListener(
      producer,
      'transportclose',
      () => this.cleanupProducerRecord(producer.id),
      cleanups,
    );
  }

  private registerConsumer(routerId: string, transportId: string, consumer: ConsumerLike): void {
    const cleanups: Array<() => void> = [];
    const rec: ConsumerRecord = {
      id: consumer.id,
      routerId,
      transportId,
      producerId: consumer.producerId,
      consumer,
      cleanups,
    };
    this.consumers.set(consumer.id, rec);
    this.transports.get(transportId)?.consumerIds.add(consumer.id);
    let prodConsumers = this.consumerIdsByProducer.get(consumer.producerId);
    if (!prodConsumers) {
      prodConsumers = new Set();
      this.consumerIdsByProducer.set(consumer.producerId, prodConsumers);
    }
    prodConsumers.add(consumer.id);

    this.trackListener(
      consumer.observer,
      'close',
      () => this.cleanupConsumerRecord(consumer.id),
      cleanups,
    );
    this.trackListener(
      consumer,
      'transportclose',
      () => this.cleanupConsumerRecord(consumer.id),
      cleanups,
    );
    this.trackListener(
      consumer,
      'producerclose',
      () => this.cleanupConsumerRecord(consumer.id),
      cleanups,
    );
  }

  private cleanupConsumerRecord(consumerId: string): void {
    const rec = this.consumers.get(consumerId);
    if (!rec) return;
    this.consumers.delete(consumerId);
    this.transports.get(rec.transportId)?.consumerIds.delete(consumerId);
    const prodConsumers = this.consumerIdsByProducer.get(rec.producerId);
    if (prodConsumers) {
      prodConsumers.delete(consumerId);
      if (prodConsumers.size === 0) {
        this.consumerIdsByProducer.delete(rec.producerId);
      }
    }
    this.runCleanups(rec.cleanups);
  }

  private cleanupProducerRecord(producerId: string): void {
    const rec = this.producers.get(producerId);
    if (!rec) return;
    this.producers.delete(producerId);
    this.routers.get(rec.routerId)?.audioProducerPeerIds.delete(producerId);
    if (rec.transportId) {
      this.transports.get(rec.transportId)?.producerIds.delete(producerId);
    } else {
      const pipedSet = this.pipedProducerIdsByRouter.get(rec.routerId);
      if (pipedSet) {
        pipedSet.delete(producerId);
        if (pipedSet.size === 0) {
          this.pipedProducerIdsByRouter.delete(rec.routerId);
        }
      }
    }
    this.runCleanups(rec.cleanups);
    // Clean up any consumers bound to this producer in O(k) via secondary index
    const boundConsumers = this.consumerIdsByProducer.get(producerId);
    if (boundConsumers) {
      this.consumerIdsByProducer.delete(producerId);
      for (const cid of Array.from(boundConsumers)) {
        const consumerRec = this.consumers.get(cid);
        if (consumerRec) {
          if (!consumerRec.consumer.closed) {
            consumerRec.consumer.close();
          }
          this.cleanupConsumerRecord(cid);
        }
      }
    }
  }

  private cleanupTransportRecord(transportId: string): void {
    const rec = this.transports.get(transportId);
    if (!rec) return;
    this.transports.delete(transportId);
    this.routers.get(rec.routerId)?.transportIds.delete(transportId);
    this.runCleanups(rec.cleanups);

    for (const producerId of Array.from(rec.producerIds)) {
      const prodRec = this.producers.get(producerId);
      if (prodRec && !prodRec.producer.closed) {
        prodRec.producer.close();
      }
      this.cleanupProducerRecord(producerId);
    }
    for (const consumerId of Array.from(rec.consumerIds)) {
      const consRec = this.consumers.get(consumerId);
      if (consRec && !consRec.consumer.closed) {
        consRec.consumer.close();
      }
      this.cleanupConsumerRecord(consumerId);
    }
  }

  private cleanupRouterRecord(routerId: string): void {
    const rec = this.routers.get(routerId);
    if (!rec) return;
    this.routers.delete(routerId);
    this.workers.get(rec.workerIndex)?.routerIds.delete(routerId);
    this.runCleanups(rec.cleanups);
    if (rec.audioLevelObserver && !rec.audioLevelObserver.closed) {
      try {
        rec.audioLevelObserver.close();
      } catch {
        // Ignore close errors if router already closed observer
      }
    }
    rec.audioLevelObserver = undefined;
    rec.audioProducerPeerIds.clear();
    rec.wasSpeaking = false;

    for (const transportId of Array.from(rec.transportIds)) {
      const tRec = this.transports.get(transportId);
      if (tRec && !tRec.transport.closed) {
        tRec.transport.close();
      }
      this.cleanupTransportRecord(transportId);
    }
    // Also clean any piped producers created directly on this router without a user transport in O(k)
    const pipedProducers = this.pipedProducerIdsByRouter.get(routerId);
    if (pipedProducers) {
      this.pipedProducerIdsByRouter.delete(routerId);
      for (const producerId of Array.from(pipedProducers)) {
        const prodRec = this.producers.get(producerId);
        if (prodRec) {
          if (!prodRec.producer.closed) {
            prodRec.producer.close();
          }
          this.cleanupProducerRecord(producerId);
        }
      }
    }

    this.checkDrainComplete();
  }

  /**
   * Self-fencing helper: closes all local routers cleanly (e.g. if Redis heartbeat lease expires).
   */
  async closeAllRouters(): Promise<void> {
    for (const routerId of Array.from(this.routers.keys())) {
      await this.closeRouter({ routerId }).catch(() => {});
    }
  }

  private cleanupWorkerRecord(workerIndex: number, closeResources = false): void {
    const rec = this.workers.get(workerIndex);
    if (!rec) return;
    this.workers.delete(workerIndex);
    this.runCleanups(rec.cleanups);

    for (const routerId of Array.from(rec.routerIds)) {
      const rRec = this.routers.get(routerId);
      if (rRec && closeResources && !rRec.router.closed) {
        rRec.router.close();
      }
      this.cleanupRouterRecord(routerId);
    }

    if (closeResources) {
      if (rec.webRtcServer && !rec.webRtcServer.closed) {
        rec.webRtcServer.close();
      }
      if (!rec.worker.closed) {
        rec.worker.close();
      }
    }
  }

  private requireRouter(routerId: string): RouterRecord {
    const rec = this.routers.get(routerId);
    if (!rec || rec.router.closed) {
      throw new MeetProtocolError('ROOM_NOT_FOUND', `Router not found: ${routerId}`);
    }
    return rec;
  }

  private requireTransport(transportId: string): TransportRecord {
    const rec = this.transports.get(transportId);
    if (!rec || rec.transport.closed) {
      throw new MeetProtocolError('TRANSPORT_NOT_FOUND', `Transport not found: ${transportId}`);
    }
    return rec;
  }

  private requireProducer(producerId: string): ProducerRecord {
    const rec = this.producers.get(producerId);
    if (!rec || rec.producer.closed) {
      throw new MeetProtocolError('PRODUCER_NOT_FOUND', `Producer not found: ${producerId}`);
    }
    return rec;
  }

  private requireConsumer(consumerId: string): ConsumerRecord {
    const rec = this.consumers.get(consumerId);
    if (!rec || rec.consumer.closed) {
      throw new MeetProtocolError('CONSUMER_NOT_FOUND', `Consumer not found: ${consumerId}`);
    }
    return rec;
  }
}
