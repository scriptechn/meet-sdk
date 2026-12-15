import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import Redis from 'ioredis';
import type { MediaPlaneDriver } from '@scriptechn/meet-protocol';
import {
  createEmbeddedMediaDriver,
  createMediasoupEngineFactory,
  createRemoteMediaDriver,
  type ConsumerLike,
  type MediasoupEngineFactory,
  type PlainTransportLike,
  type ProducerLike,
  type RouterLike,
  type WebRtcServerLike,
  type WebRtcTransportLike,
  type WorkerLike,
} from '@scriptechn/meet-media-worker';

export interface ResolvedMediaPlane {
  readonly mode: 'embedded' | 'remote';
  readonly driver: MediaPlaneDriver;
  readonly redis?: Redis;
  readonly usingNativeMediasoup: boolean;
  close(): Promise<void>;
}

function hasNativeMediasoupWorkerBinary(): boolean {
  if (process.env.MEDIA_ENGINE === 'mock') {
    return false;
  }
  try {
    const req = createRequire(import.meta.url);
    const mediaWorkerEntry = req.resolve('@scriptechn/meet-media-worker');
    const ms = createRequire(mediaWorkerEntry)('mediasoup') as { workerBin?: string };
    return typeof ms.workerBin === 'string' && existsSync(ms.workerBin);
  } catch {
    return false;
  }
}

/**
 * Lightweight in-memory `MediasoupEngineFactory` fallback used ONLY when the native
 * C++ `mediasoup-worker` binary is not compiled in the local dev/CI environment.
 * Allows signaling, encrypted chat, file upload, moderation, and tests to run seamlessly.
 */
export function createInMemoryMediasoupFactory(): MediasoupEngineFactory {
  return {
    async createWorker(options): Promise<WorkerLike> {
      const workerEmitter = new EventEmitter();
      const workerObserver = new EventEmitter();
      let workerClosed = false;

      const worker: WorkerLike = {
        pid: 10_000 + options.workerIndex,
        get closed() {
          return workerClosed;
        },
        observer: workerObserver,
        on: workerEmitter.on.bind(workerEmitter),
        off: workerEmitter.off.bind(workerEmitter),

        async createWebRtcServer(): Promise<WebRtcServerLike> {
          const srvEmitter = new EventEmitter();
          const srvObserver = new EventEmitter();
          let srvClosed = false;
          return {
            id: `wrs_${crypto.randomUUID().slice(0, 8)}`,
            get closed() {
              return srvClosed;
            },
            observer: srvObserver,
            on: srvEmitter.on.bind(srvEmitter),
            off: srvEmitter.off.bind(srvEmitter),
            close() {
              if (srvClosed) return;
              srvClosed = true;
              srvObserver.emit('close');
            },
          };
        },

        async createRouter({ mediaCodecs }): Promise<RouterLike> {
          const routerEmitter = new EventEmitter();
          const routerObserver = new EventEmitter();
          let routerClosed = false;
          const producers = new Map<string, ProducerLike>();

          const rtpCapabilities: Record<string, unknown> = {
            codecs: mediaCodecs.map((c, idx) => ({
              ...c,
              preferredPayloadType: 96 + idx,
            })),
            headerExtensions: [
              {
                kind: 'video',
                uri: 'urn:3gpp:video-orientation',
                preferredId: 4,
                preferredEncrypt: false,
                direction: 'sendrecv',
              },
            ],
          };

          const router: RouterLike = {
            id: `router_${crypto.randomUUID().slice(0, 10)}`,
            get closed() {
              return routerClosed;
            },
            rtpCapabilities,
            observer: routerObserver,
            on: routerEmitter.on.bind(routerEmitter),
            off: routerEmitter.off.bind(routerEmitter),

            canConsume({ producerId }): boolean {
              return producers.has(producerId);
            },

            async createWebRtcTransport(): Promise<WebRtcTransportLike> {
              const trEmitter = new EventEmitter();
              const trObserver = new EventEmitter();
              let trClosed = false;
              const trId = `tr_${crypto.randomUUID().slice(0, 10)}`;

              const transport: WebRtcTransportLike = {
                id: trId,
                get closed() {
                  return trClosed;
                },
                iceParameters: {
                  usernameFragment: crypto.randomBytes(4).toString('hex'),
                  password: crypto.randomBytes(12).toString('hex'),
                  iceLite: true,
                },
                iceCandidates: [
                  {
                    foundation: 'udpcandidate',
                    ip: '127.0.0.1',
                    port: 40000,
                    priority: 1076302079,
                    protocol: 'udp',
                    type: 'host',
                  },
                ],
                dtlsParameters: {
                  role: 'auto',
                  fingerprints: [
                    {
                      algorithm: 'sha-256',
                      value: '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
                    },
                  ],
                },
                observer: trObserver,
                on: trEmitter.on.bind(trEmitter),
                off: trEmitter.off.bind(trEmitter),

                async connect() {},

                async restartIce() {
                  return {
                    usernameFragment: crypto.randomBytes(4).toString('hex'),
                    password: crypto.randomBytes(12).toString('hex'),
                    iceLite: true,
                  };
                },

                async produce({ kind, appData = {} }): Promise<ProducerLike> {
                  const pEmitter = new EventEmitter();
                  const pObserver = new EventEmitter();
                  let pClosed = false;
                  let pPaused = false;
                  const id = `prod_${crypto.randomUUID().slice(0, 10)}`;

                  const producer: ProducerLike = {
                    id,
                    kind,
                    get closed() {
                      return pClosed;
                    },
                    get paused() {
                      return pPaused;
                    },
                    appData,
                    observer: pObserver,
                    on: pEmitter.on.bind(pEmitter),
                    off: pEmitter.off.bind(pEmitter),
                    async pause() {
                      pPaused = true;
                    },
                    async resume() {
                      pPaused = false;
                    },
                    close() {
                      if (pClosed) return;
                      pClosed = true;
                      producers.delete(id);
                      pObserver.emit('close');
                    },
                  };

                  producers.set(id, producer);
                  return producer;
                },

                async consume({ producerId, paused = true }): Promise<ConsumerLike> {
                  const sourceProducer = producers.get(producerId);
                  const cEmitter = new EventEmitter();
                  const cObserver = new EventEmitter();
                  let cClosed = false;
                  let cPaused = paused;
                  const id = `cons_${crypto.randomUUID().slice(0, 10)}`;

                  return {
                    id,
                    producerId,
                    kind: sourceProducer?.kind ?? 'video',
                    rtpParameters: { codecs: [], encodings: [] },
                    type: sourceProducer?.kind === 'video' ? 'simulcast' : 'simple',
                    get closed() {
                      return cClosed;
                    },
                    get producerPaused() {
                      return sourceProducer?.paused ?? false;
                    },
                    observer: cObserver,
                    on: cEmitter.on.bind(cEmitter),
                    off: cEmitter.off.bind(cEmitter),
                    async pause() {
                      cPaused = true;
                    },
                    async resume() {
                      cPaused = false;
                    },
                    async setPreferredLayers() {},
                    async setPriority() {},
                    async requestKeyFrame() {},
                    close() {
                      if (cClosed) return;
                      cClosed = true;
                      void cPaused;
                      cObserver.emit('close');
                    },
                  };
                },

                close() {
                  if (trClosed) return;
                  trClosed = true;
                  trObserver.emit('close');
                },
              };

              return transport;
            },

            async createPlainTransport(): Promise<PlainTransportLike> {
              const pEmitter = new EventEmitter();
              const pObserver = new EventEmitter();
              let pClosed = false;
              return {
                id: `plain_${crypto.randomUUID().slice(0, 10)}`,
                get closed() {
                  return pClosed;
                },
                tuple: { localIp: '127.0.0.1', localPort: 41000 },
                observer: pObserver,
                on: pEmitter.on.bind(pEmitter),
                off: pEmitter.off.bind(pEmitter),
                async connect() {},
                async produce({ kind, appData = {} }) {
                  const emitter = new EventEmitter();
                  const obs = new EventEmitter();
                  return {
                    id: `pprod_${crypto.randomUUID().slice(0, 8)}`,
                    kind,
                    closed: false,
                    paused: false,
                    appData,
                    observer: obs,
                    on: emitter.on.bind(emitter),
                    off: emitter.off.bind(emitter),
                    async pause() {},
                    async resume() {},
                    close() {
                      obs.emit('close');
                    },
                  };
                },
                async consume({ producerId }) {
                  const emitter = new EventEmitter();
                  const obs = new EventEmitter();
                  return {
                    id: `pcons_${crypto.randomUUID().slice(0, 8)}`,
                    producerId,
                    kind: 'audio',
                    rtpParameters: {},
                    type: 'simple',
                    closed: false,
                    producerPaused: false,
                    observer: obs,
                    on: emitter.on.bind(emitter),
                    off: emitter.off.bind(emitter),
                    async pause() {},
                    async resume() {},
                    async setPreferredLayers() {},
                    async setPriority() {},
                    async requestKeyFrame() {},
                    close() {
                      obs.emit('close');
                    },
                  };
                },
                close() {
                  if (pClosed) return;
                  pClosed = true;
                  pObserver.emit('close');
                },
              };
            },

            async pipeToRouter() {
              return {};
            },

            close() {
              if (routerClosed) return;
              routerClosed = true;
              routerObserver.emit('close');
            },
          };

          return router;
        },

        close() {
          if (workerClosed) return;
          workerClosed = true;
          workerObserver.emit('close');
        },
      };

      return worker;
    },
  };
}

/**
 * Builds the configured MediaPlaneDriver:
 * - `MEDIA_MODE=remote` -> Redis-backed `createRemoteMediaDriver` + shared `Redis` state store
 * - `MEDIA_MODE=embedded` (default) -> in-process `createEmbeddedMediaDriver`
 */
export async function createConfiguredMediaPlane(): Promise<ResolvedMediaPlane> {
  const mode = process.env.MEDIA_MODE === 'remote' ? 'remote' : 'embedded';

  if (mode === 'remote') {
    const redisUrl = process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379';
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    const driver = await createRemoteMediaDriver({ redisUrl });

    return {
      mode: 'remote',
      driver,
      redis,
      usingNativeMediasoup: true,
      async close() {
        await driver.close();
        try {
          await redis.quit();
        } catch {
          redis.disconnect();
        }
      },
    };
  }

  const useNative = hasNativeMediasoupWorkerBinary();
  const engineFactory = useNative
    ? createMediasoupEngineFactory()
    : createInMemoryMediasoupFactory();

  const driver = createEmbeddedMediaDriver({
    announcedIp: process.env.MEDIASOUP_ANNOUNCED_IP?.trim() || '127.0.0.1',
    listenIp: process.env.MEDIASOUP_LISTEN_IP?.trim() || '0.0.0.0',
    numWorkers: Number(process.env.MEDIASOUP_WORKERS ?? '1') || 1,
    engineFactory,
  });

  return {
    mode: 'embedded',
    driver,
    usingNativeMediasoup: useNative,
    async close() {
      await driver.close();
    },
  };
}
