import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import type { Redis } from 'ioredis';
import {
  ALL_PERMISSIONS,
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  type CreatedConsumerInfo,
  type CreatedTransportInfo,
  type EncryptedEnvelope,
  type MediaNodeHeartbeat,
  type MediaPlaneDriver,
  type PlainTransportInfo,
  type RoomStateSnapshot,
  type WireEventFrame,
  type WireResponseFrame,
} from '@scriptechn/meet-protocol';
import {
  MeetingServer,
  MemoryRoomStateStore,
  RedisRoomStateStore,
} from '../src/index.js';

class FastMockMediaDriver implements MediaPlaneDriver {
  readonly mode = 'embedded' as const;
  private seq = 0;
  readonly closedConsumers: string[] = [];

  async listHealthyNodes(): Promise<MediaNodeHeartbeat[]> {
    return [
      {
        nodeId: 'media-perf-1',
        region: 'us-east',
        announcedIp: '127.0.0.1',
        status: 'ready',
        cpuLoad: 0.05,
        workerCount: 2,
        activeRouters: 0,
        activeTransports: 0,
        updatedAt: Date.now(),
      },
    ];
  }
  async createRouter(params: { roomId: string }) {
    return {
      nodeId: 'media-perf-1',
      routerId: `rtr_${++this.seq}_${params.roomId}`,
      rtpCapabilities: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000 }] },
    };
  }
  async closeRouter(): Promise<void> {}
  async getRouterRtpCapabilities(): Promise<Record<string, unknown>> {
    return { codecs: [{ mimeType: 'audio/opus', clockRate: 48000 }] };
  }
  async createWebRtcTransport(): Promise<CreatedTransportInfo> {
    return {
      id: `tr_${++this.seq}`,
      iceParameters: { usernameFragment: 'u', password: 'p' },
      iceCandidates: [{ ip: '127.0.0.1', port: 40000, protocol: 'udp' }],
      dtlsParameters: { fingerprints: [] },
    };
  }
  async connectWebRtcTransport(): Promise<void> {}
  async restartIce(): Promise<Record<string, unknown>> {
    return { usernameFragment: 'u2', password: 'p2' };
  }
  async closeTransport(): Promise<void> {}
  async produce(): Promise<{ producerId: string }> {
    return { producerId: `prod_${++this.seq}` };
  }
  async closeProducer(): Promise<void> {}
  async pauseProducer(): Promise<void> {}
  async resumeProducer(): Promise<void> {}
  async consume(params: { producerId: string }): Promise<CreatedConsumerInfo> {
    return {
      id: `cons_${++this.seq}`,
      producerId: params.producerId,
      kind: 'video',
      rtpParameters: { codecs: [] },
      type: 'simulcast',
      producerPaused: false,
    };
  }
  async closeConsumer(params: { consumerId: string }): Promise<void> {
    this.closedConsumers.push(params.consumerId);
  }
  async pauseConsumer(): Promise<void> {}
  async resumeConsumer(): Promise<void> {}
  async setConsumerPreferredLayers(): Promise<void> {}
  async setConsumerPriority(): Promise<void> {}
  async requestConsumerKeyFrame(): Promise<void> {}
  async createPlainTransport(): Promise<PlainTransportInfo> {
    return { id: `plain_${++this.seq}`, ip: '127.0.0.1', port: 45000 };
  }
  async connectPlainTransport(): Promise<void> {}
  async pipeProducerToRouter(): Promise<{ pipedProducerId: string }> {
    return { pipedProducerId: `piped_${++this.seq}` };
  }
  async close(): Promise<void> {}
}

class StressWsClient {
  readonly ws: WebSocket;
  readonly events: WireEventFrame[] = [];
  private reqSeq = 0;
  private readonly pending = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  private upgradeHeaders: Record<string, string | string[] | undefined> = {};

  private constructor(ws: WebSocket, headers: Record<string, string | string[] | undefined>) {
    this.ws = ws;
    this.upgradeHeaders = headers;

    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString('utf8')) as WireResponseFrame | WireEventFrame;
      if (parsed.type === 'res') {
        const entry = this.pending.get(parsed.id);
        if (entry) {
          this.pending.delete(parsed.id);
          if (parsed.ok) {
            entry.resolve(parsed.data);
          } else {
            entry.reject(new Error(`${parsed.error?.code ?? 'ERR'}: ${parsed.error?.message ?? ''}`));
          }
        }
      } else if (parsed.type === 'evt') {
        this.events.push(parsed);
      }
    });

    ws.on('close', () => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error('Socket closed'));
      }
      this.pending.clear();
    });
  }

  get responseHeaders(): Record<string, string | string[] | undefined> {
    return this.upgradeHeaders;
  }

  static connect(url: string): Promise<StressWsClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { perMessageDeflate: true });
      let headers: Record<string, string | string[] | undefined> = {};
      ws.once('upgrade', (res) => {
        headers = res.headers;
      });
      ws.once('open', () => resolve(new StressWsClient(ws, headers)));
      ws.once('error', reject);
    });
  }

  rpc<T = unknown>(action: string, data: unknown = {}): Promise<T> {
    const id = `r_${++this.reqSeq}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
      });
      this.ws.send(JSON.stringify({ type: 'req', id, action, data }));
    });
  }

  sendFireAndForget(action: string, data: unknown = {}): void {
    const id = `ff_${++this.reqSeq}`;
    this.ws.send(JSON.stringify({ type: 'req', id, action, data }));
  }

  closeAndWait(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close(1000, 'done');
    });
  }
}

async function waitForStatsZero(server: MeetingServer, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = server.getStats();
    if (
      s.connections === 0 &&
      s.roomLocalConnections === 0 &&
      s.roomSubscriptions === 0 &&
      s.disconnectTimers === 0 &&
      s.ipConnectionEntries === 0
    ) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('server high-throughput WS & zero-leak stress performance', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test('50 rapid concurrent joins/leaves + 500 RPCs + 200 encrypted chat messages finish in < 3s with ZERO leaks', async () => {
    const stateStore = new MemoryRoomStateStore();
    const media = new FastMockMediaDriver();
    const server = new MeetingServer({
      stateStore,
      media,
      encryption: { mode: 'required' },
      maxConnectionsPerIp: 250,
      maxTransportsPerPeer: 100,
      maxProducersPerPeer: 100,
      maxConsumersPerPeer: 100,
      rateLimit: {
        rpcCapacity: 2000,
        rpcRefillPerSecond: 2000,
        messageCapacity: 500,
        messageRefillPerSecond: 500,
      },
      auth: {
        async authorizeJoin({ token }) {
          return {
            participantId: `user_${token}`,
            peerId: `peer_${token}`,
            displayName: `User ${token}`,
            role: 'doctor',
            permissions: [...ALL_PERMISSIONS],
          };
        },
      },
      ice: {
        async getIceServers() {
          return [{ urls: 'stun:stun.local:3478' }];
        },
      },
    });

    const httpServer = http.createServer();
    server.attach(httpServer, { path: '/meet-ws' });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const { port } = httpServer.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${port}/meet-ws`;

    cleanups.push(async () => {
      await server.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    const startedAt = performance.now();

    // 1. 50 rapid concurrent joins & leaves across 5 rooms (including leave+immediate-close churn)
    const churnTasks = Array.from({ length: 50 }, async (_, idx) => {
      const roomId = `churn-room-${idx % 5}`;
      const client = await StressWsClient.connect(wsUrl);
      const ecdh = await generateEcdhKeyPair();
      const snap = await client.rpc<RoomStateSnapshot>('session.join', {
        roomId,
        token: `churn_${idx}`,
        clientPublicKey: ecdh.publicKeyRaw,
      });
      expect(snap.status).toBe('joined');
      if (idx % 2 === 0) {
        // Explicit leave awaited then close
        await client.rpc('session.leave', {});
        await client.closeAndWait();
      } else {
        // Fire session.leave and immediately close TCP socket (tests serialized leave+close cleanup!)
        client.sendFireAndForget('session.leave', {});
        await client.closeAndWait();
      }
    });
    await Promise.all(churnTasks);

    // Also verify disconnect -> immediate resume clears disconnectTimers cleanly
    const dropClient = await StressWsClient.connect(wsUrl);
    const dropEcdh = await generateEcdhKeyPair();
    const dropSnap = await dropClient.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'resume-room',
      token: 'resume_peer',
      clientPublicKey: dropEcdh.publicKeyRaw,
    });
    await dropClient.closeAndWait();
    const resumeClient = await StressWsClient.connect(wsUrl);
    const resumeEcdh = await generateEcdhKeyPair();
    await resumeClient.rpc<RoomStateSnapshot>('session.resume', {
      roomId: 'resume-room',
      sessionId: dropSnap.sessionId,
      token: 'resume_peer',
      clientPublicKey: resumeEcdh.publicKeyRaw,
    });
    expect(server.getStats().disconnectTimers).toBe(0);
    await resumeClient.rpc('session.leave', {});
    await resumeClient.closeAndWait();

    // 2. Open 10 clients across 5 rooms (2 peers/room) for 500 RPCs + 200 encrypted chat messages
    interface LivePeer {
      roomId: string;
      peerId: string;
      client: StressWsClient;
      aesKey: CryptoKey;
      kid: string;
    }

    const peers: LivePeer[] = await Promise.all(
      Array.from({ length: 10 }, async (_, idx) => {
        const roomId = `load-room-${idx % 5}`;
        const client = await StressWsClient.connect(wsUrl);
        // Verify server disabled perMessageDeflate even though client offered it!
        expect(client.responseHeaders['sec-websocket-extensions']).toBeUndefined();

        const ecdh = await generateEcdhKeyPair();
        const snap = await client.rpc<RoomStateSnapshot>('session.join', {
          roomId,
          token: `load_${idx}`,
          clientPublicKey: ecdh.publicKeyRaw,
        });
        const aesKey = await deriveSessionAesKey({
          privateKey: ecdh.privateKey,
          peerPublicKeyRaw: snap.serverPublicKey!,
          salt: `${roomId}:${snap.sessionId}`,
        });
        return {
          roomId,
          peerId: snap.peerId,
          client,
          aesKey,
          kid: snap.encryptionKeyId ?? snap.sessionId,
        };
      }),
    );

    // Create 1 send + 1 recv transport and 1 producer per peer, then exercise media.consume + closeConsumer
    const peerMedia = await Promise.all(
      peers.map(async (p) => {
        const sendTr = await p.client.rpc<CreatedTransportInfo>('media.createTransport', {
          direction: 'send',
        });
        const recvTr = await p.client.rpc<CreatedTransportInfo>('media.createTransport', {
          direction: 'recv',
        });
        const prod = await p.client.rpc<{ producerId: string }>('media.produce', {
          transportId: sendTr.id,
          kind: 'video',
          source: 'webcam',
          rtpParameters: { codecs: [] },
        });
        return { peer: p, sendTr, recvTr, producerId: prod.producerId };
      }),
    );

    // Exercise media.closeConsumer on an owned consumer end-to-end
    const samplePeerA = peerMedia[0]!;
    const samplePeerB = peerMedia[5]!; // same room: load-room-0
    const consumed = await samplePeerA.peer.client.rpc<CreatedConsumerInfo>('media.consume', {
      producerId: samplePeerB.producerId,
      transportId: samplePeerA.recvTr.id,
      rtpCapabilities: { codecs: [] },
    });
    const closeConsRes = await samplePeerA.peer.client.rpc<{ consumerId: string; closed: boolean }>(
      'media.closeConsumer',
      { consumerId: consumed.id },
    );
    expect(closeConsRes.closed).toBe(true);
    expect(media.closedConsumers).toContain(consumed.id);

    // Fire 500 RPCs concurrently across the 10 active connections (50 RPCs per peer)
    const rpcPromises: Array<Promise<unknown>> = [];
    for (let i = 0; i < 500; i += 1) {
      const p = peers[i % peers.length]!;
      const action = i % 2 === 0 ? 'session.heartbeat' : 'media.getRouterRtpCapabilities';
      rpcPromises.push(p.client.rpc(action, {}));
    }
    await Promise.all(rpcPromises);

    // Fire 200 encrypted AES-256-GCM chat messages across the 5 rooms (20 per peer)
    const chatPromises: Array<Promise<unknown>> = [];
    for (let i = 0; i < 200; i += 1) {
      const p = peers[i % peers.length]!;
      chatPromises.push(
        (async () => {
          const envelope = await encryptEnvelope({
            key: p.aesKey,
            kid: p.kid,
            payload: { text: `Encrypted stress msg #${i}` },
            aad: p.roomId,
          });
          await p.client.rpc('chat.send', { envelope });
        })(),
      );
    }
    await Promise.all(chatPromises);

    // Verify encrypted chat broadcasts arrived and decrypt cleanly on a receiver
    const receiver = peers[5]!; // load-room-0 partner of peers[0]
    const deadline = Date.now() + 1000;
    while (
      receiver.client.events.filter((e) => e.event === 'chat.message').length < 40 &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const chatEvents = receiver.client.events.filter((e) => e.event === 'chat.message');
    expect(chatEvents.length).toBeGreaterThanOrEqual(40);
    const sampleEvtData = chatEvents[0]!.data as { envelope: EncryptedEnvelope };
    const decrypted = await decryptEnvelope<{ text: string }>({
      key: receiver.aesKey,
      envelope: sampleEvtData.envelope,
      expectedAad: receiver.roomId,
    });
    expect(decrypted.text).toContain('Encrypted stress msg #');

    // Leave & close all 10 persistent clients
    await Promise.all(
      peers.map(async (p) => {
        await p.client.rpc('session.leave', {});
        await p.client.closeAndWait();
      }),
    );

    // Also churn 20 unauthenticated sockets that connect and immediately disconnect
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        const raw = await StressWsClient.connect(wsUrl);
        await raw.closeAndWait();
      }),
    );

    await waitForStatsZero(server);
    const totalElapsedMs = performance.now() - startedAt;

    expect(totalElapsedMs).toBeLessThan(3_000);
    expect(server.getStats()).toEqual({
      connections: 0,
      roomLocalConnections: 0,
      roomSubscriptions: 0,
      disconnectTimers: 0,
      ipConnectionEntries: 0,
    });
  });

  test('RedisRoomStateStore pipelines snapshot reads and batch media deletes into single round-trips', async () => {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    const sets = new Map<string, Set<string>>();
    let pipelineExecCount = 0;

    const mockRedis = {
      async get(key: string) {
        return kv.get(key) ?? null;
      },
      async mget(...keys: string[]) {
        return keys.map((k) => kv.get(k) ?? null);
      },
      async smembers(key: string) {
        return [...(sets.get(key) ?? [])];
      },
      pipeline() {
        const ops: Array<() => unknown> = [];
        const pipe = {
          set(key: string, val: string) {
            ops.push(() => {
              kv.set(key, val);
              return 'OK';
            });
            return pipe;
          },
          get(key: string) {
            ops.push(() => kv.get(key) ?? null);
            return pipe;
          },
          hset(key: string, field: string, val: string) {
            ops.push(() => {
              let h = hashes.get(key);
              if (!h) {
                h = new Map();
                hashes.set(key, h);
              }
              h.set(field, val);
              return 1;
            });
            return pipe;
          },
          hvals(key: string) {
            ops.push(() => [...(hashes.get(key)?.values() ?? [])]);
            return pipe;
          },
          hdel(key: string, field: string) {
            ops.push(() => (hashes.get(key)?.delete(field) ? 1 : 0));
            return pipe;
          },
          sadd(key: string, val: string) {
            ops.push(() => {
              let s = sets.get(key);
              if (!s) {
                s = new Set();
                sets.set(key, s);
              }
              s.add(val);
              return 1;
            });
            return pipe;
          },
          srem(key: string, val: string) {
            ops.push(() => (sets.get(key)?.delete(val) ? 1 : 0));
            return pipe;
          },
          expire() {
            ops.push(() => 1);
            return pipe;
          },
          async exec() {
            pipelineExecCount += 1;
            return ops.map((fn) => [null, fn()]);
          },
        };
        return pipe;
      },
      async quit() {
        return 'OK';
      },
      disconnect() {},
    };

    const store = new RedisRoomStateStore({
      redis: mockRedis as unknown as Redis,
    });

    await store.upsertParticipant('room-p', {
      peerId: 'p1',
      participantId: 'u1',
      displayName: 'Dr. Ada',
      permissions: ['media:audio'],
      joinedAt: 1,
    });
    await store.setProducer({
      producerId: 'prod1',
      roomId: 'room-p',
      peerId: 'p1',
      transportId: 'tr1',
      mediaNodeId: 'n1',
      kind: 'audio',
      source: 'mic',
      paused: false,
      createdAt: 1,
    });
    await store.setConsumer({
      consumerId: 'cons1',
      roomId: 'room-p',
      peerId: 'p1',
      transportId: 'tr2',
      producerId: 'prod0',
      mediaNodeId: 'n1',
      kind: 'video',
      paused: false,
      createdAt: 1,
    });
    await store.setTransport({
      transportId: 'tr1',
      roomId: 'room-p',
      peerId: 'p1',
      mediaNodeId: 'n1',
      routerId: 'r1',
      direction: 'send',
      createdAt: 1,
    });

    // 1. Single pipeline RTT for getRoomSnapshotData
    const beforeSnap = pipelineExecCount;
    const snap = await store.getRoomSnapshotData('room-p', true);
    expect(pipelineExecCount - beforeSnap).toBe(1);
    expect(snap.participants.length).toBe(1);
    expect(snap.producers.length).toBe(1);
    expect(snap.lobbyPeers.length).toBe(0);
    expect(snap.recording).toBeNull();

    // 2. Single pipeline RTT for deleteMediaObjectsBatch across producers + consumers + transports
    const beforeDel = pipelineExecCount;
    await store.deleteMediaObjectsBatch('room-p', {
      producerIds: ['prod1'],
      consumerIds: ['cons1'],
      transportIds: ['tr1'],
    });
    expect(pipelineExecCount - beforeDel).toBe(1);
    expect(hashes.get('meet:room:room-p:producers')?.size ?? 0).toBe(0);
    expect(hashes.get('meet:room:room-p:consumers')?.size ?? 0).toBe(0);
    expect(hashes.get('meet:room:room-p:transports')?.size ?? 0).toBe(0);

    await store.close();
  });
});
