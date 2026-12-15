import { describe, expect, test } from 'bun:test';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import {
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  type RoomStateSnapshot,
  type WireEventFrame,
  type WireResponseFrame,
} from '@scriptechn/meet-protocol';
import { MeetingServer, RedisRoomStateStore } from '@scriptechn/meet-server';
import {
  createRemoteMediaDriver,
  startMediaWorker,
  type MediasoupEngineFactory,
  type WorkerLike,
} from '@scriptechn/meet-media-worker';

const REDIS_URL = process.env.REDIS_TEST_URL;

function createMockMediasoupFactory(): MediasoupEngineFactory {
  let idSeq = 1;
  return {
    async createWorker() {
      const workerEmitter = new EventEmitter();
      const workerObserver = new EventEmitter();
      const worker: WorkerLike = {
        pid: 10000 + idSeq++,
        closed: false,
        observer: workerObserver,
        on: workerEmitter.on.bind(workerEmitter),
        off: workerEmitter.off.bind(workerEmitter),
        async createWebRtcServer() {
          const e = new EventEmitter();
          return {
            id: `wrs-${idSeq++}`,
            closed: false,
            observer: new EventEmitter(),
            on: e.on.bind(e),
            off: e.off.bind(e),
            close() {},
          };
        },
        async createRouter({ mediaCodecs }) {
          const routerEmitter = new EventEmitter();
          const routerObserver = new EventEmitter();
          return {
            id: `router-${idSeq++}`,
            closed: false,
            rtpCapabilities: {
              codecs: mediaCodecs,
              headerExtensions: [{ uri: 'urn:3gpp:video-orientation', preferredId: 4 }],
            },
            observer: routerObserver,
            on: routerEmitter.on.bind(routerEmitter),
            off: routerEmitter.off.bind(routerEmitter),
            canConsume: () => true,
            async createWebRtcTransport() {
              const te = new EventEmitter();
              const to = new EventEmitter();
              return {
                id: `tr-${idSeq++}`,
                closed: false,
                iceParameters: { usernameFragment: 'ufrag', password: 'pwd' },
                iceCandidates: [{ ip: '127.0.0.1', port: 40001, protocol: 'udp' }],
                dtlsParameters: { fingerprints: [] },
                observer: to,
                on: te.on.bind(te),
                off: te.off.bind(te),
                async connect() {},
                async restartIce() {
                  return { usernameFragment: 'ufrag-new', password: 'pwd-new' };
                },
                async produce({ kind, appData }) {
                  const pe = new EventEmitter();
                  return {
                    id: `prod-${idSeq++}`,
                    kind,
                    closed: false,
                    paused: false,
                    appData: appData ?? {},
                    observer: new EventEmitter(),
                    on: pe.on.bind(pe),
                    off: pe.off.bind(pe),
                    async pause() {},
                    async resume() {},
                    close() {},
                  };
                },
                async consume({ producerId, paused }) {
                  const ce = new EventEmitter();
                  return {
                    id: `cons-${idSeq++}`,
                    producerId,
                    kind: 'video',
                    rtpParameters: { codecs: [] },
                    type: 'simulcast',
                    closed: false,
                    producerPaused: Boolean(paused),
                    observer: new EventEmitter(),
                    on: ce.on.bind(ce),
                    off: ce.off.bind(ce),
                    async pause() {},
                    async resume() {},
                    async setPreferredLayers() {},
                    async setPriority() {},
                    async requestKeyFrame() {},
                    close() {},
                  };
                },
                close() {},
              };
            },
            async createPlainTransport() {
              const pe = new EventEmitter();
              return {
                id: `plain-${idSeq++}`,
                closed: false,
                tuple: { localIp: '127.0.0.1', localPort: 41000 },
                rtcpTuple: { localIp: '127.0.0.1', localPort: 41001 },
                observer: new EventEmitter(),
                on: pe.on.bind(pe),
                off: pe.off.bind(pe),
                async connect() {},
                async produce() {
                  throw new Error('unused');
                },
                async consume() {
                  throw new Error('unused');
                },
                close() {},
              };
            },
            async pipeToRouter() {
              return {};
            },
            close() {},
          };
        },
        close() {},
      };
      return worker;
    },
  };
}

class TestWsClient {
  readonly ws: WebSocket;
  readonly events: WireEventFrame[] = [];
  private reqId = 1;
  private readonly pending = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const frame = JSON.parse(String(ev.data)) as WireResponseFrame | WireEventFrame;
      if (frame.type === 'res') {
        const entry = this.pending.get(frame.id);
        if (!entry) return;
        this.pending.delete(frame.id);
        if (frame.ok) entry.resolve(frame.data);
        else entry.reject(frame.error);
      } else if (frame.type === 'evt') {
        this.events.push(frame);
      }
    });
  }

  static connect(url: string): Promise<TestWsClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new TestWsClient(ws)), { once: true });
      ws.addEventListener('error', (err) => reject(err), { once: true });
    });
  }

  request<T = any>(action: string, data: Record<string, unknown> = {}): Promise<T> {
    const id = `r-${this.reqId++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ type: 'req', id, action, data }));
    });
  }

  async waitForEvent(name: string, timeoutMs = 4000): Promise<WireEventFrame> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = this.events.find((e) => e.event === name);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for event ${name}`);
  }

  close(): void {
    this.ws.close();
  }
}

describe.skipIf(!REDIS_URL)('Live Redis Multi-Pod + Remote MediaWorker Integration', () => {
  test('2 stateless MeetingServer pods + 1 remote MediaWorkerNode over REAL Redis: cross-pod signaling, ECDH chat, pod-kill resume, and graceful drain', async () => {
    const prefix = `meet_it_${Date.now()}:`;
    const redisA = new Redis(REDIS_URL!);
    const redisB = new Redis(REDIS_URL!);

    const mediaWorker = await startMediaWorker({
      nodeId: `mw-it-${Date.now()}`,
      region: 'me-central-1',
      announcedIp: '127.0.0.1',
      redisUrl: REDIS_URL!,
      heartbeatTtlSeconds: 10,
      heartbeatIntervalMs: 2000,
      engineFactory: createMockMediasoupFactory(),
    });

    const remoteDriverA = await createRemoteMediaDriver({
      redisUrl: REDIS_URL!,
      heartbeatPollIntervalMs: 0,
    });
    const remoteDriverB = await createRemoteMediaDriver({
      redisUrl: REDIS_URL!,
      heartbeatPollIntervalMs: 0,
    });

    const auth = {
      async authorizeJoin({ token }: { token: string }) {
        if (token === 'doc-token') {
          return {
            participantId: 'doc-1',
            displayName: 'Dr. Layla',
            role: 'doctor',
            permissions: ['media:audio', 'media:video', 'chat:send', 'room:moderate'] as any,
          };
        }
        return {
          participantId: 'pat-1',
          displayName: 'Omar',
          role: 'patient',
          permissions: ['media:audio', 'media:video', 'chat:send'] as any,
        };
      },
    };
    const ice = {
      async getIceServers() {
        return [{ urls: 'turns:turn.scriptechn.example:443', username: 'u', credential: 'c' }];
      },
    };

    const podA = new MeetingServer({
      stateStore: new RedisRoomStateStore({ redis: redisA, keyPrefix: prefix }),
      media: remoteDriverA,
      auth,
      ice,
      encryption: { mode: 'required' },
    });
    const podB = new MeetingServer({
      stateStore: new RedisRoomStateStore({ redis: redisB, keyPrefix: prefix }),
      media: remoteDriverB,
      auth,
      ice,
      encryption: { mode: 'required' },
    });

    const httpA = http.createServer();
    const httpB = http.createServer();
    podA.attach(httpA, { path: '/meet-ws' });
    podB.attach(httpB, { path: '/meet-ws' });

    await new Promise<void>((r) => httpA.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => httpB.listen(0, '127.0.0.1', r));
    const portA = (httpA.address() as any).port;
    const portB = (httpB.address() as any).port;

    try {
      const docKeys = await generateEcdhKeyPair();
      const docWs = await TestWsClient.connect(`ws://127.0.0.1:${portA}/meet-ws`);
      const docSnap = await docWs.request<RoomStateSnapshot>('session.join', {
        roomId: 'visit-live-redis',
        token: 'doc-token',
        clientPublicKey: docKeys.publicKeyRaw,
      });
      expect(docSnap.status).toBe('joined');
      expect(docSnap.iceServers[0]?.urls).toBe('turns:turn.scriptechn.example:443');
      expect(docSnap.serverPublicKey).toBeDefined();

      const docAes = await deriveSessionAesKey({
        privateKey: docKeys.privateKey,
        peerPublicKeyRaw: docSnap.serverPublicKey!,
        salt: `visit-live-redis:${docSnap.sessionId}`,
      });

      const patKeys = await generateEcdhKeyPair();
      const patWs = await TestWsClient.connect(`ws://127.0.0.1:${portB}/meet-ws`);
      const patSnap = await patWs.request<RoomStateSnapshot>('session.join', {
        roomId: 'visit-live-redis',
        token: 'pat-token',
        clientPublicKey: patKeys.publicKeyRaw,
      });
      expect(patSnap.participants.length).toBe(2);

      const patAes = await deriveSessionAesKey({
        privateKey: patKeys.privateKey,
        peerPublicKeyRaw: patSnap.serverPublicKey!,
        salt: `visit-live-redis:${patSnap.sessionId}`,
      });

      const tr = await docWs.request<{ id: string }>('media.createTransport', { direction: 'send' });
      const prod = await docWs.request<{ producerId: string }>('media.produce', {
        transportId: tr.id,
        kind: 'audio',
        source: 'mic',
        rtpParameters: { codecs: [] },
      });
      expect(prod.producerId).toBeTruthy();
      const newProdEvt = await patWs.waitForEvent('media.newProducer');
      expect((newProdEvt.data as any).producerId).toBe(prod.producerId);

      const env = await encryptEnvelope({
        key: docAes,
        kid: docSnap.encryptionKeyId!,
        payload: { text: 'BP looks healthy today (118/76).' },
        aad: 'visit-live-redis',
      });
      await docWs.request('chat.send', { envelope: env });
      const chatEvt = await patWs.waitForEvent('chat.message');
      const decrypted = await decryptEnvelope<{ text: string }>({
        key: patAes,
        envelope: (chatEvt.data as any).envelope,
        expectedAad: 'visit-live-redis',
      });
      expect(decrypted.text).toBe('BP looks healthy today (118/76).');

      // Kill API Pod A -> Doctor resumes seamlessly on Pod B from REAL Redis!
      docWs.close();
      await podA.close();
      await new Promise<void>((r) => httpA.close(() => r()));

      const docResumeKeys = await generateEcdhKeyPair();
      const docWsOnPodB = await TestWsClient.connect(`ws://127.0.0.1:${portB}/meet-ws`);
      const resumed = await docWsOnPodB.request<RoomStateSnapshot>('session.resume', {
        roomId: 'visit-live-redis',
        sessionId: docSnap.sessionId,
        token: 'doc-token',
        clientPublicKey: docResumeKeys.publicKeyRaw,
      });
      expect(resumed.status).toBe('joined');
      expect(resumed.participants.length).toBe(2);
      expect(resumed.producers.some((p) => p.producerId === prod.producerId)).toBe(true);

      // Verify MediaWorkerNode graceful drain in REAL Redis!
      const beforeDrain = await remoteDriverB.listHealthyNodes('me-central-1');
      expect(beforeDrain.some((n) => n.nodeId === mediaWorker.nodeId)).toBe(true);
      await mediaWorker.drain();
      const afterDrain = await remoteDriverB.listHealthyNodes('me-central-1');
      expect(afterDrain.some((n) => n.nodeId === mediaWorker.nodeId)).toBe(false);

      docWsOnPodB.close();
      patWs.close();
    } finally {
      await podB.close().catch(() => {});
      await new Promise<void>((r) => httpB.close(() => r()));
      await remoteDriverA.close().catch(() => {});
      await remoteDriverB.close().catch(() => {});
      await mediaWorker.close().catch(() => {});
      await redisA.quit().catch(() => {});
      await redisB.quit().catch(() => {});
    }
  });
});
