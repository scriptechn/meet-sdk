import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import {
  VIDEO_ORIENTATION_HEADER_EXTENSION_URI,
  createEmbeddedMediaDriver,
  type ConsumerLike,
  type MediasoupEngineFactory,
  type PlainTransportLike,
  type ProducerLike,
  type RouterLike,
  type WebRtcServerLike,
  type WebRtcTransportLike,
  type WorkerLike,
} from '../src/index.js';

function createPerfMockFactory(): {
  factory: MediasoupEngineFactory;
  allEmitters: EventEmitter[];
} {
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${++seq}`;
  const allEmitters: EventEmitter[] = [];

  const track = <T extends EventEmitter>(e: T): T => {
    allEmitters.push(e);
    return e;
  };

  const factory: MediasoupEngineFactory = {
    async createWorker() {
      const workerEmitter = track(new EventEmitter());
      const workerObserver = track(new EventEmitter());
      let workerClosed = false;

      const worker: WorkerLike = Object.assign(workerEmitter, {
        pid: 2000 + seq,
        get closed() {
          return workerClosed;
        },
        observer: workerObserver,
        async createWebRtcServer() {
          const srvEmitter = track(new EventEmitter());
          const srvObserver = track(new EventEmitter());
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
          const routerEmitter = track(new EventEmitter());
          const routerObserver = track(new EventEmitter());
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
            ],
          };

          const makeProducer = (
            kind: 'audio' | 'video',
            appData: Record<string, unknown>,
          ): ProducerLike => {
            const pEmitter = track(new EventEmitter());
            const pObserver = track(new EventEmitter());
            let pClosed = false;
            let pPaused = false;
            const pid = nextId('prod');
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
            const cEmitter = track(new EventEmitter());
            const cObserver = track(new EventEmitter());
            let cClosed = false;
            const producer = routerProducers.get(producerId);
            const cid = nextId('cons');
            const consumer: ConsumerLike = Object.assign(cEmitter, {
              id: cid,
              producerId,
              kind: producer?.kind ?? 'video',
              rtpParameters: {
                codecs: [{ mimeType: producer?.kind === 'audio' ? 'audio/opus' : 'video/VP8' }],
              },
              type: 'simulcast',
              get closed() {
                return cClosed;
              },
              producerPaused: producer?.paused ?? paused,
              observer: cObserver,
              async pause() {},
              async resume() {},
              async setPreferredLayers() {},
              async setPriority() {},
              async requestKeyFrame() {},
              close() {
                if (cClosed) return;
                cClosed = true;
                cObserver.emit('close');
              },
            });
            return consumer;
          };

          const router: RouterLike = Object.assign(routerEmitter, {
            id: nextId('rtr'),
            get closed() {
              return routerClosed;
            },
            rtpCapabilities,
            observer: routerObserver,
            canConsume({ producerId }: { producerId: string }) {
              return routerProducers.has(producerId);
            },
            async createWebRtcTransport() {
              const tEmitter = track(new EventEmitter());
              const tObserver = track(new EventEmitter());
              let tClosed = false;
              const transport: WebRtcTransportLike = Object.assign(tEmitter, {
                id: nextId('wtr'),
                get closed() {
                  return tClosed;
                },
                iceParameters: { usernameFragment: 'u', password: 'p' },
                iceCandidates: [{ ip: '127.0.0.1', port: 40000, protocol: 'udp' }],
                dtlsParameters: { role: 'auto', fingerprints: [] },
                observer: tObserver,
                async connect() {},
                async restartIce() {
                  return { usernameFragment: 'u2', password: 'p2' };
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
            async createPlainTransport(): Promise<PlainTransportLike> {
              const tEmitter = track(new EventEmitter());
              const tObserver = track(new EventEmitter());
              let tClosed = false;
              return Object.assign(tEmitter, {
                id: nextId('ptr'),
                get closed() {
                  return tClosed;
                },
                tuple: { localAddress: '127.0.0.1', localPort: 45000 },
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
            },
            async pipeToRouter() {
              return {};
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

  return { factory, allEmitters };
}

describe('media-worker zero-leak engine stress performance', () => {
  test('100 full router -> 2 transports -> 4 producers -> 4 consumers -> close cycles finish in < 500ms with strictly zero leaks', async () => {
    const { factory, allEmitters } = createPerfMockFactory();
    const driver = createEmbeddedMediaDriver({
      nodeId: 'media-perf-stress',
      numWorkers: 2,
      engineFactory: factory,
    });

    const nodeId = driver.getNodeId();
    const rtpCapabilities = { codecs: [{ mimeType: 'audio/opus' }, { mimeType: 'video/VP8' }] };

    const startedAt = performance.now();

    for (let cycle = 0; cycle < 100; cycle += 1) {
      const { routerId } = await driver.createRouter({
        nodeId,
        roomId: `stress-room-${cycle}`,
      });

      const [sendTr, recvTr] = await Promise.all([
        driver.createWebRtcTransport({
          nodeId,
          routerId,
          peerId: `peer-send-${cycle}`,
          direction: 'send',
        }),
        driver.createWebRtcTransport({
          nodeId,
          routerId,
          peerId: `peer-recv-${cycle}`,
          direction: 'recv',
        }),
      ]);

      await Promise.all([
        driver.connectWebRtcTransport({
          nodeId,
          transportId: sendTr.id,
          dtlsParameters: { role: 'client', fingerprints: [] },
        }),
        driver.connectWebRtcTransport({
          nodeId,
          transportId: recvTr.id,
          dtlsParameters: { role: 'client', fingerprints: [] },
        }),
      ]);

      const producers = await Promise.all([
        driver.produce({
          nodeId,
          transportId: sendTr.id,
          kind: 'audio',
          source: 'mic',
          rtpParameters: {},
        }),
        driver.produce({
          nodeId,
          transportId: sendTr.id,
          kind: 'video',
          source: 'webcam',
          rtpParameters: {},
        }),
        driver.produce({
          nodeId,
          transportId: sendTr.id,
          kind: 'video',
          source: 'screen',
          rtpParameters: {},
        }),
        driver.produce({
          nodeId,
          transportId: sendTr.id,
          kind: 'audio',
          source: 'screen-audio',
          rtpParameters: {},
        }),
      ]);

      const consumers = await Promise.all(
        producers.map((p) =>
          driver.consume({
            nodeId,
            routerId,
            transportId: recvTr.id,
            producerId: p.producerId,
            rtpCapabilities,
            paused: true,
          }),
        ),
      );

      // Exercise hot consumer control paths
      await driver.resumeConsumer({ nodeId, consumerId: consumers[1]!.id });
      await driver.setConsumerPreferredLayers({
        nodeId,
        consumerId: consumers[1]!.id,
        spatialLayer: 2,
      });
      await driver.pauseConsumer({ nodeId, consumerId: consumers[1]!.id });

      if (cycle % 2 === 0) {
        // Explicit tear-down path: consumers -> producers -> transports -> router
        await Promise.all(
          consumers.map((c) => driver.closeConsumer({ nodeId, consumerId: c.id })),
        );
        await Promise.all(
          producers.map((p) => driver.closeProducer({ nodeId, producerId: p.producerId })),
        );
        await Promise.all([
          driver.closeTransport({ nodeId, transportId: sendTr.id }),
          driver.closeTransport({ nodeId, transportId: recvTr.id }),
        ]);
        await driver.closeRouter({ nodeId, routerId });
      } else {
        // Cascading router close path: closing router must tear down all child transports/producers/consumers & listeners
        await driver.closeRouter({ nodeId, routerId });
      }
    }

    // Mid-flight check before shutting down workers: 0 routers/transports/producers/consumers
    const midStats = driver.getStats();
    expect(midStats.routers).toBe(0);
    expect(midStats.transports).toBe(0);
    expect(midStats.producers).toBe(0);
    expect(midStats.consumers).toBe(0);
    expect(midStats.activeListeners).toBe(midStats.workers); // only worker 'died' listeners remain

    await driver.close();
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);

    // Strictly zero across every counter after close!
    expect(driver.getStats()).toEqual({
      workers: 0,
      routers: 0,
      transports: 0,
      producers: 0,
      consumers: 0,
      activeListeners: 0,
    });

    // Verify ZERO lingering listeners on all ~2,200 EventEmitters created across the 100 cycles!
    let leakedListeners = 0;
    for (const emitter of allEmitters) {
      for (const evt of emitter.eventNames()) {
        leakedListeners += emitter.listenerCount(evt);
      }
    }
    expect(leakedListeners).toBe(0);
  });
});
