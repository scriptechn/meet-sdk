import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import {
  MeetProtocolError,
  type MediaAudioLevelsEvent,
  type MediaNodeHeartbeat,
} from '@scriptechn/meet-protocol';
import {
  DEFAULT_AUDIO_CONSUMER_PRIORITY,
  DEFAULT_INITIAL_AVAILABLE_OUTGOING_BITRATE,
  DEFAULT_MAX_INCOMING_BITRATE,
  DEFAULT_MEDIA_CODECS,
  DEFAULT_VIDEO_CONSUMER_PRIORITY,
  VIDEO_ORIENTATION_HEADER_EXTENSION_URI,
  cloneDefaultMediaCodecs,
  createEmbeddedMediaDriver,
  createRemoteMediaDriver,
  mediaNodeKey,
  normalizeAudioVolume,
  parseVideoCodecNames,
  resolveMediaCodecs,
  runMediaWorkerCli,
  startMediaWorker,
  type AudioLevelObserverLike,
  type ConsumerLike,
  type MediasoupEngineFactory,
  type PlainTransportLike,
  type ProducerLike,
  type RedisCommandClientLike,
  type RedisSubClientLike,
  type RouterLike,
  type WebRtcServerLike,
  type WebRtcTransportLike,
  type WorkerLike,
} from '../src/index.js';

interface MockAudioLevelObserverHandle {
  readonly routerId: string;
  readonly options?: { maxEntries?: number; threshold?: number; interval?: number };
  readonly observer: AudioLevelObserverLike;
  readonly emitter: EventEmitter;
  readonly addedProducerIds: string[];
  readonly getProducer: (producerId: string) => ProducerLike | undefined;
  emitVolumes: (entries: Array<{ producerId: string; volume: number }>) => void;
  emitSilence: () => void;
}

/**
 * Lightweight, spec-faithful mock mediasoup engine factory for fast deterministic tests.
 * Tracks listener counts on every emitter to prove zero listener leaks.
 */
function createMockMediasoupFactory(): {
  factory: MediasoupEngineFactory;
  createdCodecs: unknown[][];
  createdWebRtcTransportOptions: Array<{
    direction?: unknown;
    initialAvailableOutgoingBitrate?: number;
  }>;
  maxIncomingBitrateCalls: Array<{ transportId: string; bitrate: number }>;
  keyFrameRequests: string[];
  preferredLayersCalls: Array<{ consumerId: string; spatialLayer: number; temporalLayer?: number }>;
  priorityCalls: Array<{ consumerId: string; priority: number }>;
  createdPlainTransportOptions: Array<{ enableBwe?: boolean }>;
  audioLevelObservers: MockAudioLevelObserverHandle[];
  allEmitters: EventEmitter[];
} {
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;
  const createdCodecs: unknown[][] = [];
  const createdWebRtcTransportOptions: Array<{
    direction?: unknown;
    initialAvailableOutgoingBitrate?: number;
  }> = [];
  const maxIncomingBitrateCalls: Array<{ transportId: string; bitrate: number }> = [];
  const keyFrameRequests: string[] = [];
  const preferredLayersCalls: Array<{
    consumerId: string;
    spatialLayer: number;
    temporalLayer?: number;
  }> = [];
  const priorityCalls: Array<{ consumerId: string; priority: number }> = [];
  const createdPlainTransportOptions: Array<{ enableBwe?: boolean }> = [];
  const audioLevelObservers: MockAudioLevelObserverHandle[] = [];
  const allEmitters: EventEmitter[] = [];

  const trackEmitter = <T extends EventEmitter>(e: T): T => {
    allEmitters.push(e);
    return e;
  };

  const factory: MediasoupEngineFactory = {
    async createWorker() {
      const workerEmitter = trackEmitter(new EventEmitter());
      const workerObserver = trackEmitter(new EventEmitter());
      let workerClosed = false;

      const worker: WorkerLike = Object.assign(workerEmitter, {
        pid: 1000 + seq,
        get closed() {
          return workerClosed;
        },
        observer: workerObserver,
        async createWebRtcServer() {
          const srvEmitter = trackEmitter(new EventEmitter());
          const srvObserver = trackEmitter(new EventEmitter());
          let srvClosed = false;
          const server: WebRtcServerLike = Object.assign(srvEmitter, {
            id: nextId('wsrv'),
            get closed() {
              return srvClosed;
            },
            observer: srvObserver,
            close() {
              if (srvClosed) return;
              srvClosed = true;
              srvObserver.emit('close');
            },
          });
          return server;
        },
        async createRouter(options: { mediaCodecs: unknown[] }) {
          createdCodecs.push(options.mediaCodecs);
          const routerEmitter = trackEmitter(new EventEmitter());
          const routerObserver = trackEmitter(new EventEmitter());
          let routerClosed = false;
          const routerProducers = new Map<string, ProducerLike>();

          const rtpCapabilities: Record<string, unknown> = {
            codecs: options.mediaCodecs,
            headerExtensions: [
              {
                kind: 'video',
                uri: VIDEO_ORIENTATION_HEADER_EXTENSION_URI,
                preferredId: 4,
                preferredEncrypt: false,
                direction: 'sendrecv',
              },
              {
                kind: 'audio',
                uri: 'urn:ietf:params:rtp-hdrext:ssrc-audio-level',
                preferredId: 10,
                preferredEncrypt: false,
                direction: 'sendrecv',
              },
            ],
          };

          const makeProducer = (
            kind: 'audio' | 'video',
            appData: Record<string, unknown>,
            forcedId?: string,
          ): ProducerLike => {
            const pEmitter = trackEmitter(new EventEmitter());
            const pObserver = trackEmitter(new EventEmitter());
            let pClosed = false;
            let pPaused = false;
            const pid = forcedId ?? nextId('prod');
            const producer: ProducerLike = Object.assign(pEmitter, {
              id: pid,
              kind,
              get closed() {
                return pClosed;
              },
              get paused() {
                return pPaused;
              },
              appData,
              observer: pObserver,
              async pause() {
                pPaused = true;
              },
              async resume() {
                pPaused = false;
              },
              async getStats() {
                return [
                  { fractionLost: 200, bitrate: 0 },
                  { fractionLost: 64, bitrate: 90_000 },
                  { fractionLost: 13, bitrate: 400_000 },
                ];
              },
              close() {
                if (pClosed) return;
                pClosed = true;
                routerProducers.delete(pid);
                pObserver.emit('close');
              },
            });
            routerProducers.set(pid, producer);
            return producer;
          };

          const makeConsumer = (producerId: string, paused = true): ConsumerLike => {
            const cEmitter = trackEmitter(new EventEmitter());
            const cObserver = trackEmitter(new EventEmitter());
            let cClosed = false;
            const producer = routerProducers.get(producerId);
            const cid = nextId('cons');
            const consumer: ConsumerLike = Object.assign(cEmitter, {
              id: cid,
              producerId,
              kind: producer?.kind ?? 'video',
              rtpParameters: {
                codecs: [{ mimeType: producer?.kind === 'audio' ? 'audio/opus' : 'video/VP8' }],
                encodings: [{ ssrc: 12345 }],
              },
              type: 'simulcast',
              get closed() {
                return cClosed;
              },
              producerPaused: producer?.paused ?? paused,
              observer: cObserver,
              async pause() {},
              async resume() {},
              async setPreferredLayers(layers: { spatialLayer: number; temporalLayer?: number }) {
                preferredLayersCalls.push({ consumerId: cid, ...layers });
              },
              async setPriority(priority: number) {
                priorityCalls.push({ consumerId: cid, priority });
              },
              async getStats() {
                return [{ type: 'inbound-rtp', packetCount: 90 }, { type: 'outbound-rtp', packetCount: 12 }];
              },
              async requestKeyFrame() {
                keyFrameRequests.push(cid);
              },
              close() {
                if (cClosed) return;
                cClosed = true;
                cObserver.emit('close');
              },
            });
            return consumer;
          };

          const routerId = nextId('rtr');
          const router: RouterLike = Object.assign(routerEmitter, {
            id: routerId,
            get closed() {
              return routerClosed;
            },
            rtpCapabilities,
            observer: routerObserver,
            canConsume({ producerId }: { producerId: string }) {
              return routerProducers.has(producerId);
            },
            async createAudioLevelObserver(observerOpts?: {
              maxEntries?: number;
              threshold?: number;
              interval?: number;
            }) {
              const obsEmitter = trackEmitter(new EventEmitter());
              const obsObserver = trackEmitter(new EventEmitter());
              let obsClosed = false;
              const addedProducerIds: string[] = [];
              const audioLevelObserver: AudioLevelObserverLike = Object.assign(obsEmitter, {
                id: nextId('alo'),
                closed: false,
                observer: obsObserver,
                async addProducer({ producerId }: { producerId: string }) {
                  addedProducerIds.push(producerId);
                },
                async removeProducer({ producerId }: { producerId: string }) {
                  const idx = addedProducerIds.indexOf(producerId);
                  if (idx >= 0) addedProducerIds.splice(idx, 1);
                },
                close() {
                  if (obsClosed) return;
                  obsClosed = true;
                  obsObserver.emit('close');
                },
              });
              Object.defineProperty(audioLevelObserver, 'closed', {
                get: () => obsClosed,
                enumerable: true,
              });
              audioLevelObservers.push({
                routerId,
                options: observerOpts,
                observer: audioLevelObserver,
                emitter: obsEmitter,
                addedProducerIds,
                getProducer: (pid) => routerProducers.get(pid),
                emitVolumes: (entries) => {
                  const resolved = entries
                    .map((e) => {
                      const prod = routerProducers.get(e.producerId);
                      return prod ? { producer: prod, volume: e.volume } : null;
                    })
                    .filter((x): x is { producer: ProducerLike; volume: number } => x !== null);
                  obsEmitter.emit('volumes', resolved);
                },
                emitSilence: () => {
                  obsEmitter.emit('silence');
                },
              });
              return audioLevelObserver;
            },
            async createWebRtcTransport(opts: {
              initialAvailableOutgoingBitrate?: number;
              appData?: Record<string, unknown>;
            }) {
              createdWebRtcTransportOptions.push({
                direction: opts?.appData?.direction,
                initialAvailableOutgoingBitrate: opts?.initialAvailableOutgoingBitrate,
              });
              const tEmitter = trackEmitter(new EventEmitter());
              const tObserver = trackEmitter(new EventEmitter());
              let tClosed = false;
              const transportId = nextId('wtr');
              const transport: WebRtcTransportLike = Object.assign(tEmitter, {
                id: transportId,
                get closed() {
                  return tClosed;
                },
                iceParameters: { usernameFragment: 'ufrag1', password: 'pwd1' },
                iceCandidates: [{ ip: '127.0.0.1', port: 40000, protocol: 'udp' }],
                dtlsParameters: { role: 'auto', fingerprints: [] },
                observer: tObserver,
                async connect() {},
                async restartIce() {
                  return { usernameFragment: 'ufrag2', password: 'pwd2' };
                },
                async setMaxIncomingBitrate(bitrate: number) {
                  maxIncomingBitrateCalls.push({ transportId, bitrate });
                },
                async produce(params: {
                  kind: 'audio' | 'video';
                  rtpParameters: Record<string, unknown>;
                  appData?: Record<string, unknown>;
                }) {
                  return makeProducer(params.kind, params.appData ?? {});
                },
                async consume(params: { producerId: string; paused?: boolean }) {
                  return makeConsumer(params.producerId, params.paused);
                },
                close() {
                  if (tClosed) return;
                  tClosed = true;
                  tObserver.emit('close');
                },
              });
              return transport;
            },
            async createPlainTransport(opts: { enableSrtp?: boolean; rtcpMux?: boolean; enableBwe?: boolean }) {
              createdPlainTransportOptions.push(opts);
              const tEmitter = trackEmitter(new EventEmitter());
              const tObserver = trackEmitter(new EventEmitter());
              let tClosed = false;
              const port = 45000 + seq;
              const transport: PlainTransportLike = Object.assign(tEmitter, {
                id: nextId('ptr'),
                get closed() {
                  return tClosed;
                },
                tuple: { localAddress: '10.0.0.5', localPort: port },
                ...(opts.rtcpMux ? {} : { rtcpTuple: { localAddress: '10.0.0.5', localPort: port + 1 } }),
                ...(opts.enableSrtp
                  ? { srtpParameters: { cryptoSuite: 'AES_CM_128_HMAC_SHA1_80', keyBase64: 'AAAA' } }
                  : {}),
                observer: tObserver,
                async connect() {},
                async produce(params: {
                  kind: 'audio' | 'video';
                  rtpParameters: Record<string, unknown>;
                  appData?: Record<string, unknown>;
                }) {
                  return makeProducer(params.kind, params.appData ?? {});
                },
                async consume(params: { producerId: string; paused?: boolean }) {
                  return makeConsumer(params.producerId, params.paused);
                },
                close() {
                  if (tClosed) return;
                  tClosed = true;
                  tObserver.emit('close');
                },
              });
              return transport;
            },
            async pipeToRouter(opts: { producerId: string; router: RouterLike; keepId?: boolean }) {
              const orig = routerProducers.get(opts.producerId);
              if (!orig) throw new Error('Producer not found on source router');
              // Create piped producer directly on target router via temporary plain transport or direct hook
              const tempTransport = await opts.router.createPlainTransport({
                listenInfo: { protocol: 'udp', ip: '127.0.0.1' },
                rtcpMux: true,
              });
              const pipeProducer = await tempTransport.produce({
                kind: orig.kind,
                rtpParameters: {},
                appData: { pipedFrom: opts.producerId },
              });
              return { pipeProducer };
            },
            close() {
              if (routerClosed) return;
              routerClosed = true;
              routerObserver.emit('close');
            },
          });

          return router;
        },
        close() {
          if (workerClosed) return;
          workerClosed = true;
          workerObserver.emit('close');
        },
      });
      return worker;
    },
  };

  return {
    factory,
    createdCodecs,
    createdWebRtcTransportOptions,
    maxIncomingBitrateCalls,
    keyFrameRequests,
    createdPlainTransportOptions,
    preferredLayersCalls,
    priorityCalls,
    audioLevelObservers,
    allEmitters,
  };
}

/**
 * In-memory Redis mock supporting key TTLs, scan/mget, and pub/sub channels.
 */
class InMemoryRedisBroker {
  readonly kv = new Map<string, { value: string; expiresAt: number }>();
  private readonly subs = new Map<string, Set<(channel: string, message: string) => void>>();

  private getLive(key: string): string | null {
    const entry = this.kv.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.kv.delete(key);
      return null;
    }
    return entry.value;
  }

  createCommandClient(): RedisCommandClientLike {
    return {
      setex: async (key, seconds, value) => {
        this.kv.set(key, { value, expiresAt: Date.now() + seconds * 1000 });
        return 'OK';
      },
      del: async (...keys) => {
        let count = 0;
        for (const k of keys) {
          if (this.kv.delete(k)) count += 1;
        }
        return count;
      },
      get: async (key) => this.getLive(key),
      mget: async (...keys) => keys.map((k) => this.getLive(k)),
      scan: async (_cursor, ...args) => {
        const matchIdx = args.indexOf('MATCH');
        const pattern = matchIdx >= 0 ? String(args[matchIdx + 1] ?? '*') : '*';
        const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
        const matched: string[] = [];
        for (const key of Array.from(this.kv.keys())) {
          if (this.getLive(key) !== null && key.startsWith(prefix)) {
            matched.push(key);
          }
        }
        return ['0', matched];
      },
      publish: async (channel, message) => {
        const listeners = this.subs.get(channel);
        if (!listeners) return 0;
        for (const fn of Array.from(listeners)) {
          queueMicrotask(() => fn(channel, message));
        }
        return listeners.size;
      },
    };
  }

  createSubClient(): RedisSubClientLike {
    const localChannels = new Set<string>();
    const localHandlers = new Set<(channel: string, message: string) => void>();

    const dispatch = (channel: string, message: string) => {
      if (!localChannels.has(channel)) return;
      for (const fn of Array.from(localHandlers)) {
        fn(channel, message);
      }
    };

    return {
      subscribe: async (...channels) => {
        for (const ch of channels) {
          localChannels.add(ch);
          let set = this.subs.get(ch);
          if (!set) {
            set = new Set();
            this.subs.set(ch, set);
          }
          set.add(dispatch);
        }
      },
      unsubscribe: async (...channels) => {
        for (const ch of channels) {
          localChannels.delete(ch);
          this.subs.get(ch)?.delete(dispatch);
        }
      },
      on: (_event, listener) => {
        localHandlers.add(listener);
      },
      off: (_event, listener) => {
        localHandlers.delete(listener);
      },
    };
  }
}

describe('EmbeddedMediaDriver', () => {
  test('full SFU lifecycle preserves urn:3gpp:video-orientation and leaves zero leaked maps or listeners', async () => {
    const mock = createMockMediasoupFactory();
    const driver = createEmbeddedMediaDriver({
      nodeId: 'embedded-1',
      region: 'eu-central',
      announcedIp: '198.51.100.10',
      numWorkers: 2,
      engineFactory: mock.factory,
    });

    const healthy = await driver.listHealthyNodes('eu-central');
    expect(healthy).toHaveLength(1);
    expect(healthy[0]?.nodeId).toBe('embedded-1');
    expect(healthy[0]?.status).toBe('ready');

    // Create router & verify codecs + urn:3gpp:video-orientation preservation
    const { nodeId, routerId, rtpCapabilities } = await driver.createRouter({ roomId: 'room-1' });
    expect(nodeId).toBe('embedded-1');

    const headerExts = rtpCapabilities.headerExtensions as Array<{ uri: string }>;
    expect(headerExts.some((h) => h.uri === VIDEO_ORIENTATION_HEADER_EXTENSION_URI)).toBe(true);

    const fetchedCaps = await driver.getRouterRtpCapabilities({ nodeId, routerId });
    const fetchedExts = fetchedCaps.headerExtensions as Array<{ uri: string }>;
    expect(fetchedExts.some((h) => h.uri === VIDEO_ORIENTATION_HEADER_EXTENSION_URI)).toBe(true);
    expect(mock.createdCodecs[0]).toHaveLength(DEFAULT_MEDIA_CODECS.length);

    // WebRTC transport send + recv + connect + restartIce
    const sendT = await driver.createWebRtcTransport({
      nodeId,
      routerId,
      peerId: 'peer-a',
      direction: 'send',
    });
    await driver.connectWebRtcTransport({ nodeId, transportId: sendT.id, dtlsParameters: {} });
    const newIce = await driver.restartIce({ nodeId, transportId: sendT.id });
    expect(newIce.usernameFragment).toBe('ufrag2');

    const recvT = await driver.createWebRtcTransport({
      nodeId,
      routerId,
      peerId: 'peer-b',
      direction: 'recv',
      forceTcp: true,
    });
    await driver.connectWebRtcTransport({ nodeId, transportId: recvT.id, dtlsParameters: {} });

    // Produce + pause/resume
    const { producerId } = await driver.produce({
      nodeId,
      transportId: sendT.id,
      kind: 'video',
      source: 'webcam',
      rtpParameters: {},
    });
    await driver.pauseProducer({ nodeId, producerId });
    await driver.resumeProducer({ nodeId, producerId });
    // The worst layer that is being sent, not one switched off long ago
    expect(await driver.getProducerLoss!({ nodeId, producerId })).toBe(25);

    // Consume + pause/resume + layers + priority + keyframe
    const consumer = await driver.consume({
      nodeId,
      routerId,
      transportId: recvT.id,
      producerId,
      rtpCapabilities,
      paused: true,
    });
    await driver.resumeConsumer({ nodeId, consumerId: consumer.id });
    await driver.pauseConsumer({ nodeId, consumerId: consumer.id });
    await driver.setConsumerPreferredLayers({
      nodeId,
      consumerId: consumer.id,
      spatialLayer: 2,
      temporalLayer: 1,
    });
    await driver.setConsumerPriority({ nodeId, consumerId: consumer.id, priority: 200 });
    await driver.requestConsumerKeyFrame({ nodeId, consumerId: consumer.id });

    expect(mock.preferredLayersCalls).toEqual([
      { consumerId: consumer.id, spatialLayer: 2, temporalLayer: 1 },
    ]);
    expect(mock.priorityCalls).toEqual([
      { consumerId: consumer.id, priority: DEFAULT_VIDEO_CONSUMER_PRIORITY },
      { consumerId: consumer.id, priority: 200 },
    ]);
    expect(mock.keyFrameRequests).toEqual([consumer.id]);
    expect(await driver.getConsumerActivity!({ nodeId, consumerId: consumer.id })).toEqual({
      packets: 12,
      producerPaused: false,
    });
    expect(await driver.getConsumerActivity!({ nodeId, consumerId: 'gone' })).toBeNull();

    // PlainTransport + connect
    const plain = await driver.createPlainTransport({
      nodeId,
      routerId,
      enableSrtp: false,
      rtcpMux: false,
      comedia: false,
    });
    expect(plain.port).toBeGreaterThan(0);
    expect(plain.rtcpPort).toBeGreaterThan(0);
    await driver.connectPlainTransport({
      nodeId,
      transportId: plain.id,
      ip: '10.0.0.99',
      port: 50000,
      rtcpPort: 50001,
    });

    // Verify resources tracked before close
    const midStats = driver.getStats();
    expect(midStats.routers).toBe(1);
    expect(midStats.transports).toBe(3);
    expect(midStats.producers).toBe(1);
    expect(midStats.consumers).toBe(1);
    expect(midStats.activeListeners).toBeGreaterThan(0);

    // Close router cascades all transports, producers, consumers and removes their listeners
    await driver.closeRouter({ nodeId, routerId });
    const postRouterStats = driver.getStats();
    expect(postRouterStats.routers).toBe(0);
    expect(postRouterStats.transports).toBe(0);
    expect(postRouterStats.producers).toBe(0);
    expect(postRouterStats.consumers).toBe(0);

    // Close driver completely -> ZERO workers, ZERO maps, ZERO listeners
    await driver.close();
    const finalStats = driver.getStats();
    expect(finalStats).toEqual({
      workers: 0,
      routers: 0,
      transports: 0,
      producers: 0,
      consumers: 0,
      activeListeners: 0,
    });

    const totalEmitterListeners = mock.allEmitters.reduce(
      (sum, e) => sum + e.eventNames().reduce((s, name) => s + e.listenerCount(name), 0),
      0,
    );
    expect(totalEmitterListeners).toBe(0);
  });

  test('drain() excludes node from listHealthyNodes and rejects new routers while allowing active calls', async () => {
    const mock = createMockMediasoupFactory();
    const driver = createEmbeddedMediaDriver({
      nodeId: 'embedded-drain',
      engineFactory: mock.factory,
    });

    const { nodeId, routerId } = await driver.createRouter({ roomId: 'active-room' });
    const sendT = await driver.createWebRtcTransport({
      nodeId,
      routerId,
      peerId: 'p1',
      direction: 'send',
    });

    driver.drain();
    expect(driver.getStatus()).toBe('draining');
    expect(await driver.listHealthyNodes()).toEqual([]);

    // New rooms rejected
    await expect(driver.createRouter({ roomId: 'new-room' })).rejects.toThrow(MeetProtocolError);

    // Existing room continues working cleanly until finished
    const { producerId } = await driver.produce({
      nodeId,
      transportId: sendT.id,
      kind: 'audio',
      source: 'mic',
      rtpParameters: {},
    });
    expect(producerId).toBeTruthy();

    await driver.closeRouter({ nodeId, routerId });
    await driver.close();
  });

  test('AudioLevelObserver attaches audio producers, emits normalized levels + activeSpeaker, deduplicates silence, and cleans up with 0 leaks', async () => {
    const mock = createMockMediasoupFactory();
    const driver = createEmbeddedMediaDriver({
      nodeId: 'embedded-audio-levels',
      numWorkers: 1,
      engineFactory: mock.factory,
    });

    const received: MediaAudioLevelsEvent[] = [];
    const unsubscribe = driver.onAudioLevels((ev) => received.push(ev));

    const { nodeId, routerId } = await driver.createRouter({ roomId: 'room-audio' });
    expect(mock.audioLevelObservers).toHaveLength(1);
    const alo = mock.audioLevelObservers[0]!;
    expect(alo.options).toEqual({ maxEntries: 6, threshold: -50, interval: 200 });

    const trA = await driver.createWebRtcTransport({
      nodeId,
      routerId,
      peerId: 'peer-a',
      direction: 'send',
    });
    const trB = await driver.createWebRtcTransport({
      nodeId,
      routerId,
      peerId: 'peer-b',
      direction: 'send',
    });

    // Audio producers are attached; video producers are NOT attached
    const audioA = await driver.produce({
      nodeId,
      transportId: trA.id,
      kind: 'audio',
      source: 'mic',
      rtpParameters: {},
    });
    const videoA = await driver.produce({
      nodeId,
      transportId: trA.id,
      kind: 'video',
      source: 'webcam',
      rtpParameters: {},
    });
    const audioB = await driver.produce({
      nodeId,
      transportId: trB.id,
      kind: 'audio',
      source: 'mic',
      rtpParameters: {},
      appData: { peerId: 'peer-b' },
    });

    expect(alo.addedProducerIds).toEqual([audioA.producerId, audioB.producerId]);
    expect(alo.addedProducerIds).not.toContain(videoA.producerId);

    // Initial silence before anyone spoke -> skipped!
    alo.emitSilence();
    expect(received).toHaveLength(0);

    // Emit volumes for both speakers (peer-a louder than peer-b)
    alo.emitVolumes([
      { producerId: audioA.producerId, volume: -20 },
      { producerId: audioB.producerId, volume: -35 },
    ]);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      roomId: 'room-audio',
      activeSpeakerPeerId: 'peer-a',
      volume: -20,
      levels: {
        'peer-a': normalizeAudioVolume(-20),
        'peer-b': normalizeAudioVolume(-35),
      },
    });
    expect(received[0]!.levels['peer-a']).toBe(0.78);
    expect(received[0]!.levels['peer-b']).toBe(0.44);

    // Transition speaking -> silence emits ONCE, consecutive silences are deduplicated!
    alo.emitSilence();
    alo.emitSilence();
    alo.emitSilence();
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({
      roomId: 'room-audio',
      activeSpeakerPeerId: null,
      levels: {},
    });

    // Speaking resumes cleanly after silence
    alo.emitVolumes([{ producerId: audioB.producerId, volume: -10 }]);
    expect(received).toHaveLength(3);
    expect(received[2]).toEqual({
      roomId: 'room-audio',
      activeSpeakerPeerId: 'peer-b',
      volume: -10,
      levels: { 'peer-b': 1 },
    });

    // Close router -> closes AudioLevelObserver and drops all listeners cleanly
    await driver.closeRouter({ nodeId, routerId });
    expect(alo.observer.closed).toBe(true);
    expect(alo.emitter.listenerCount('volumes')).toBe(0);
    expect(alo.emitter.listenerCount('silence')).toBe(0);

    unsubscribe();
    await driver.close();
    expect(driver.getStats()).toEqual({
      workers: 0,
      routers: 0,
      transports: 0,
      producers: 0,
      consumers: 0,
      activeListeners: 0,
    });
    const totalEmitterListeners = mock.allEmitters.reduce(
      (sum, e) => sum + e.eventNames().reduce((s, name) => s + e.listenerCount(name), 0),
      0,
    );
    expect(totalEmitterListeners).toBe(0);
  });
});

describe('RemoteMediaDriver <-> MediaWorkerNode Redis RPC', () => {
  test('full RPC round-trip, region/load placement, drain exclusion, cross-node piping, timeout, and node-loss detection', async () => {
    const broker = new InMemoryRedisBroker();
    const mockA = createMockMediasoupFactory();
    const mockB = createMockMediasoupFactory();

    const nodeA = await startMediaWorker({
      nodeId: 'node-eu-1',
      region: 'eu-central',
      announcedIp: '10.1.0.1',
      numWorkers: 1,
      engineFactory: mockA.factory,
      redis: broker.createCommandClient(),
      subRedis: broker.createSubClient(),
      heartbeatIntervalMs: 60_000,
      heartbeatTtlSeconds: 10,
    });

    const nodeB = await startMediaWorker({
      nodeId: 'node-us-1',
      region: 'us-east',
      announcedIp: '10.2.0.1',
      numWorkers: 1,
      engineFactory: mockB.factory,
      redis: broker.createCommandClient(),
      subRedis: broker.createSubClient(),
      heartbeatIntervalMs: 60_000,
      heartbeatTtlSeconds: 10,
    });

    // Simulate node-eu-1 having lower CPU load by adjusting heartbeat directly
    const hbRaw = await broker.createCommandClient().get(mediaNodeKey('node-us-1'));
    const hbUs = JSON.parse(hbRaw!) as MediaNodeHeartbeat;
    await broker
      .createCommandClient()
      .setex(mediaNodeKey('node-us-1'), 10, JSON.stringify({ ...hbUs, cpuLoad: 0.75 }));

    const driver = await createRemoteMediaDriver({
      redis: broker.createCommandClient(),
      subRedis: broker.createSubClient(),
      rpcTimeoutMs: 200,
      heartbeatPollIntervalMs: 0,
    });

    const lostNodes: string[] = [];
    const unsubscribeLost = driver.onNodeLost!((id) => lostNodes.push(id));

    // Region-preferred placement
    const routerUs = await driver.createRouter({ roomId: 'room-us', region: 'us-east' });
    expect(routerUs.nodeId).toBe('node-us-1');

    const routerEu = await driver.createRouter({ roomId: 'room-eu', region: 'eu-central' });
    expect(routerEu.nodeId).toBe('node-eu-1');

    // Produce on EU node and pipe across nodes to US node!
    const euTransport = await driver.createWebRtcTransport({
      nodeId: routerEu.nodeId,
      routerId: routerEu.routerId,
      peerId: 'doc-1',
      direction: 'send',
    });
    const { producerId } = await driver.produce({
      nodeId: routerEu.nodeId,
      transportId: euTransport.id,
      kind: 'audio',
      source: 'mic',
      rtpParameters: {},
    });

    const lossOf = (id: string) =>
      driver.getProducerLoss!({ nodeId: routerEu.nodeId, producerId: id });
    expect(await lossOf(producerId)).toBe(25);
    expect(await lossOf('gone')).toBeNull();

    const piped = await driver.pipeProducerToRouter({
      sourceNodeId: routerEu.nodeId,
      sourceRouterId: routerEu.routerId,
      targetNodeId: routerUs.nodeId,
      targetRouterId: routerUs.routerId,
      producerId,
    });
    expect(piped.pipedProducerId).toBeTruthy();

    // Drain node-eu-1 -> immediately excluded from listHealthyNodes while active router finishes
    await nodeA.drain();
    const healthyAfterDrain = await driver.listHealthyNodes();
    expect(healthyAfterDrain.map((n) => n.nodeId)).toEqual(['node-us-1']);

    const drainPromise = nodeA.waitForDrain(2000);
    await driver.closeRouter({ nodeId: routerEu.nodeId, routerId: routerEu.routerId });
    expect(await drainPromise).toBe(true);

    // Timeout handling against a non-existent/unresponsive node
    try {
      await driver.createRouter({ nodeId: 'node-dead-999', roomId: 'room-timeout' });
      expect.unreachable('expected MEDIA_WORKER_TIMEOUT');
    } catch (err) {
      expect(err).toBeInstanceOf(MeetProtocolError);
      expect((err as MeetProtocolError).code).toBe('MEDIA_WORKER_TIMEOUT');
    }

    // Simulate node-us-1 TTL expiration -> triggers onNodeLost!
    await broker.createCommandClient().del(mediaNodeKey('node-us-1'));
    const lost = await driver.checkNodesNow();
    expect(lost).toEqual(['node-us-1']);
    expect(lostNodes).toEqual(['node-us-1']);

    unsubscribeLost();
    await driver.close();
    await nodeA.close();
    await nodeB.close();
  });

  test('worker and driver close while Redis is away', async () => {
    const broker = new InMemoryRedisBroker();
    // Without Redis, a connection that retries forever never finishes its commands
    const strandedSubClient = (): RedisSubClientLike => ({
      ...broker.createSubClient(),
      unsubscribe: () => new Promise(() => {}),
    });

    const node = await startMediaWorker({
      nodeId: 'node-stranded',
      announcedIp: '10.9.0.9',
      numWorkers: 1,
      engineFactory: createMockMediasoupFactory().factory,
      redis: broker.createCommandClient(),
      subRedis: strandedSubClient(),
    });
    const driver = await createRemoteMediaDriver({
      redis: broker.createCommandClient(),
      subRedis: strandedSubClient(),
    });

    await driver.close();
    await node.close();
  });

  test('streams live AudioLevelObserver events from MediaWorkerNode to RemoteMediaDriver over Redis Pub/Sub', async () => {
    const broker = new InMemoryRedisBroker();
    const mock = createMockMediasoupFactory();

    const node = await startMediaWorker({
      nodeId: 'node-audio-1',
      region: 'us-east',
      announcedIp: '10.9.0.1',
      numWorkers: 1,
      keyPrefix: 'custom:meet',
      engineFactory: mock.factory,
      redis: broker.createCommandClient(),
      subRedis: broker.createSubClient(),
      heartbeatIntervalMs: 60_000,
      heartbeatTtlSeconds: 10,
    });

    const driver = await createRemoteMediaDriver({
      keyPrefix: 'custom:meet',
      redis: broker.createCommandClient(),
      subRedis: broker.createSubClient(),
      rpcTimeoutMs: 500,
      heartbeatPollIntervalMs: 0,
    });

    const events: MediaAudioLevelsEvent[] = [];
    const unsub = driver.onAudioLevels((ev) => events.push(ev));

    const router = await driver.createRouter({ roomId: 'room-remote-audio' });
    const tr = await driver.createWebRtcTransport({
      nodeId: router.nodeId,
      routerId: router.routerId,
      peerId: 'peer-remote-1',
      direction: 'send',
    });
    const { producerId } = await driver.produce({
      nodeId: router.nodeId,
      transportId: tr.id,
      kind: 'audio',
      source: 'mic',
      rtpParameters: {},
    });

    const alo = mock.audioLevelObservers[0]!;
    alo.emitVolumes([{ producerId, volume: -15 }]);
    alo.emitSilence();
    alo.emitSilence(); // deduplicated on worker node before Redis publish!

    // Flush microtasks from InMemoryRedisBroker pub/sub
    await new Promise((r) => setTimeout(r, 10));

    expect(events).toEqual([
      {
        roomId: 'room-remote-audio',
        activeSpeakerPeerId: 'peer-remote-1',
        volume: -15,
        levels: { 'peer-remote-1': normalizeAudioVolume(-15) },
      },
      {
        roomId: 'room-remote-audio',
        activeSpeakerPeerId: null,
        levels: {},
      },
    ]);

    unsub();
    await driver.close();
    await node.close();
    expect(node.getStats().activeListeners).toBe(0);
  });
});

describe('Weak-network media-plane optimizations (codecs.ts + engine.ts)', () => {
  test('DEFAULT_MEDIA_CODECS configures mono Opus FEC/DTX, VP9 profile-id 0, H264 baseline+high, VP8, 600kbps start bitrate, and recorder compatibility', () => {
    const codecs = cloneDefaultMediaCodecs();
    const allowedRecorderMimes = new Set(['audio/opus', 'video/VP8', 'video/VP9', 'video/H264']);
    for (const c of codecs) {
      expect(allowedRecorderMimes.has(c.mimeType)).toBe(true);
    }

    // Audio Opus mono voice with in-band FEC + DTX + 36kbps cap
    const opus = codecs.find((c) => c.mimeType === 'audio/opus');
    expect(opus).toBeDefined();
    expect(opus?.channels).toBe(2);
    expect(opus?.clockRate).toBe(48000);
    expect(opus?.parameters).toEqual({
      useinbandfec: 1,
      usedtx: 1,
      stereo: 0,
      'sprop-stereo': 0,
      maxaveragebitrate: 36000,
      minptime: 10,
      ptime: 20,
    });

    // Video codecs: H264 Constrained Baseline FIRST (rock-solid hardware 3-rid simulcast on Android/iOS/Web),
    // VP8 SECOND, H264 High THIRD, VP9 profile-id 0 & 2 AFTER (never hijacking default 3-rid simulcast!)
    const videoCodecs = codecs.filter((c) => c.kind === 'video');
    expect(videoCodecs[0]?.mimeType).toBe('video/H264');
    expect(videoCodecs[0]?.parameters?.['profile-level-id']).toBe('42e01f');
    expect(videoCodecs[1]?.mimeType).toBe('video/VP8');
    expect(videoCodecs.some((c) => c.mimeType === 'video/VP9' && c.parameters?.['profile-id'] === 0)).toBe(true);
    expect(videoCodecs.some((c) => c.mimeType === 'video/VP9' && c.parameters?.['profile-id'] === 2)).toBe(true);
    expect(
      videoCodecs.some(
        (c) => c.mimeType === 'video/H264' && c.parameters?.['profile-level-id'] === '42e01f',
      ),
    ).toBe(true);
    expect(
      videoCodecs.some(
        (c) => c.mimeType === 'video/H264' && c.parameters?.['profile-level-id'] === '640032',
      ),
    ).toBe(true);
    expect(videoCodecs.some((c) => c.mimeType === 'video/VP8')).toBe(true);

    // Every video codec starts at conservative 600 kbps (no initial bufferbloat burst)
    for (const vc of videoCodecs) {
      expect(vc.parameters?.['x-google-start-bitrate']).toBe(600);
    }

    // Mutating cloned codecs must not mutate DEFAULT_MEDIA_CODECS
    videoCodecs[0]!.parameters!['x-google-start-bitrate'] = 9999;
    expect(DEFAULT_MEDIA_CODECS.find((c) => c.kind === 'video')?.parameters?.['x-google-start-bitrate']).toBe(600);
  });

  test('engine sets initialAvailableOutgoingBitrate=600k, applies setMaxIncomingBitrate on send transports only, and prioritizes audio consumers (255) over video (128)', async () => {
    const mock = createMockMediasoupFactory();
    const driver = createEmbeddedMediaDriver({
      nodeId: 'embedded-opt',
      numWorkers: 1,
      engineFactory: mock.factory,
    });

    const { nodeId, routerId, rtpCapabilities } = await driver.createRouter({ roomId: 'room-opt' });

    // Confirm urn:3gpp:video-orientation is intact
    const headerExts = rtpCapabilities.headerExtensions as Array<{ uri: string }>;
    expect(headerExts.some((h) => h.uri === VIDEO_ORIENTATION_HEADER_EXTENSION_URI)).toBe(true);

    const sendTr = await driver.createWebRtcTransport({
      nodeId,
      routerId,
      peerId: 'peer-sender',
      direction: 'send',
    });
    const recvTr = await driver.createWebRtcTransport({
      nodeId,
      routerId,
      peerId: 'peer-receiver',
      direction: 'recv',
    });

    // Both transports get conservative 600_000 initialAvailableOutgoingBitrate
    expect(DEFAULT_INITIAL_AVAILABLE_OUTGOING_BITRATE).toBe(600_000);
    expect(DEFAULT_MAX_INCOMING_BITRATE).toBe(2_500_000);
    expect(mock.createdWebRtcTransportOptions).toEqual([
      { direction: 'send', initialAvailableOutgoingBitrate: 600_000 },
      { direction: 'recv', initialAvailableOutgoingBitrate: 600_000 },
    ]);

    // setMaxIncomingBitrate called ONLY on the send transport with default 2.5 Mbps cap
    expect(mock.maxIncomingBitrateCalls).toEqual([
      { transportId: sendTr.id, bitrate: 2_500_000 },
    ]);

    // Produce audio + video, consume both on recv WebRtcTransport
    const audioProd = await driver.produce({
      nodeId,
      transportId: sendTr.id,
      kind: 'audio',
      source: 'mic',
      rtpParameters: {},
    });
    const videoProd = await driver.produce({
      nodeId,
      transportId: sendTr.id,
      kind: 'video',
      source: 'webcam',
      rtpParameters: {},
    });

    const audioCons = await driver.consume({
      nodeId,
      routerId,
      transportId: recvTr.id,
      producerId: audioProd.producerId,
      rtpCapabilities,
    });
    const videoCons = await driver.consume({
      nodeId,
      routerId,
      transportId: recvTr.id,
      producerId: videoProd.producerId,
      rtpCapabilities,
    });

    expect(DEFAULT_AUDIO_CONSUMER_PRIORITY).toBe(255);
    expect(DEFAULT_VIDEO_CONSUMER_PRIORITY).toBe(128);
    expect(mock.priorityCalls).toEqual([
      { consumerId: audioCons.id, priority: 255 },
      { consumerId: videoCons.id, priority: 128 },
    ]);

    await driver.close();

    // Also verify custom maxIncomingBitrate override
    const mockCustom = createMockMediasoupFactory();
    const customDriver = createEmbeddedMediaDriver({
      nodeId: 'embedded-custom-cap',
      numWorkers: 1,
      maxIncomingBitrate: 1_200_000,
      initialAvailableOutgoingBitrate: 400_000,
      engineFactory: mockCustom.factory,
    });
    const r2 = await customDriver.createRouter({ roomId: 'room-custom' });
    const sendTr2 = await customDriver.createWebRtcTransport({
      nodeId: r2.nodeId,
      routerId: r2.routerId,
      peerId: 'p1',
      direction: 'send',
    });
    expect(mockCustom.createdWebRtcTransportOptions[0]?.initialAvailableOutgoingBitrate).toBe(400_000);
    expect(mockCustom.maxIncomingBitrateCalls).toEqual([
      { transportId: sendTr2.id, bitrate: 1_200_000 },
    ]);
    await customDriver.close();
  });
});

describe('MS-06: Configurable media-worker video codecs (MEDIA_VIDEO_CODECS / videoCodecs)', () => {
  test('resolveMediaCodecs preserves default order when omitted and supports vp8, vp8+h264, case-insensitivity, and deduplication', () => {
    // 1. Default matches cloneDefaultMediaCodecs()
    expect(resolveMediaCodecs(undefined)).toEqual(cloneDefaultMediaCodecs());

    // 2. Single codec: vp8 -> Opus + VP8 only
    const vp8Only = resolveMediaCodecs('vp8');
    expect(vp8Only.map((c) => c.mimeType)).toEqual(['audio/opus', 'video/VP8']);

    // 3. Ordered preference: vp8,h264 -> Opus, VP8, H264 Baseline, H264 High
    const vp8H264 = resolveMediaCodecs('vp8,h264');
    expect(vp8H264.map((c) => c.mimeType)).toEqual([
      'audio/opus',
      'video/VP8',
      'video/H264',
      'video/H264',
    ]);
    expect(vp8H264[2]?.parameters?.['profile-level-id']).toBe('42e01f');
    expect(vp8H264[3]?.parameters?.['profile-level-id']).toBe('640032');

    // 4. Case-insensitivity, whitespace trimming, and deduplication
    const mixed = resolveMediaCodecs(' VP9 , h264 , vp9 , VP8 ');
    expect(parseVideoCodecNames(' VP9 , h264 , vp9 , VP8 ')).toEqual(['vp9', 'h264', 'vp8']);
    expect(mixed.map((c) => c.mimeType)).toEqual([
      'audio/opus',
      'video/VP9',
      'video/VP9',
      'video/H264',
      'video/H264',
      'video/VP8',
    ]);

    // 5. Rejects empty and unknown codec names cleanly
    expect(() => resolveMediaCodecs('')).toThrow(/at least one supported video codec/i);
    expect(() => resolveMediaCodecs('   ,  ')).toThrow(/at least one supported video codec/i);
    expect(() => resolveMediaCodecs([])).toThrow(/at least one supported video codec/i);
    expect(() => resolveMediaCodecs('av1')).toThrow(/Unsupported video codec "av1"/i);
    expect(() => resolveMediaCodecs('vp8,hevc')).toThrow(/Unsupported video codec "hevc"/i);
  });

  test('MediaWorkerEngine applies videoCodecs while preserving audio/opus and urn:3gpp:video-orientation, and CLI rejects invalid MEDIA_VIDEO_CODECS', async () => {
    const mock = createMockMediasoupFactory();
    const driver = createEmbeddedMediaDriver({
      nodeId: 'embedded-vp8',
      numWorkers: 1,
      videoCodecs: ['vp8', 'h264'],
      engineFactory: mock.factory,
    });

    const { rtpCapabilities } = await driver.createRouter({ roomId: 'room-vp8' });
    const codecs = rtpCapabilities.codecs as Array<{ mimeType: string }>;
    expect(codecs.map((c) => c.mimeType)).toEqual([
      'audio/opus',
      'video/VP8',
      'video/H264',
      'video/H264',
    ]);

    const headerExts = rtpCapabilities.headerExtensions as Array<{ uri: string }>;
    expect(headerExts.some((h) => h.uri === VIDEO_ORIENTATION_HEADER_EXTENSION_URI)).toBe(true);

    await driver.close();

    // CLI rejects unknown MEDIA_VIDEO_CODECS cleanly before connecting to Redis
    await expect(
      runMediaWorkerCli({
        REDIS_URL: 'redis://127.0.0.1:6379',
        MEDIA_VIDEO_CODECS: 'vp8,unknowncodec',
      }),
    ).rejects.toThrow(/Unsupported video codec "unknowncodec"/i);
  });

  test('sends to a recorder without limiting it to an estimate', async () => {
    const mock = createMockMediasoupFactory();
    const driver = createEmbeddedMediaDriver({ numWorkers: 1, engineFactory: mock.factory });
    const { nodeId, routerId } = await driver.createRouter({ roomId: 'room-recorded' });
    await driver.createPlainTransport({ nodeId, routerId });
    expect(mock.createdPlainTransportOptions).toEqual([expect.objectContaining({ enableBwe: false })]);
    await driver.close();
  });
});
