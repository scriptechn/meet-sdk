import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import {
  ALL_PERMISSIONS,
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  type ChatMessage,
  type CreatedConsumerInfo,
  type CreatedTransportInfo,
  type EgressStartParams,
  type HeadObjectResult,
  type MediaAudioLevelsEvent,
  type MediaNodeHeartbeat,
  type MediaPlaneDriver,
  type Permission,
  type PlainTransportInfo,
  type RecorderEgressDriver,
  type RecordingArtifact,
  type RecordingStopReason,
  type RoomStateSnapshot,
  type StorageAdapter,
  type WireEventFrame,
  type WireResponseFrame,
} from '@scriptechn/meet-protocol';
import {
  MeetingServer,
  MemoryEventBus,
  MemoryRoomStateStore,
  RedisRoomStateStore,
  type AuditEvent,
  type AuthorizeJoinContext,
  type AuthorizeJoinResult,
} from '../src/index.js';
import type { Redis } from 'ioredis';

// --- Test Doubles ---

class MockMediaDriver implements MediaPlaneDriver {
  readonly mode = 'embedded' as const;
  private counter = 0;
  private nodeLostHandlers = new Set<(nodeId: string) => void>();
  private audioLevelHandlers = new Set<(event: MediaAudioLevelsEvent) => void>();
  private nextNodeSeq = 1;

  readonly createdRouters: Array<{ nodeId: string; routerId: string; roomId: string }> = [];
  readonly closedRouters: Array<{ nodeId: string; routerId: string }> = [];
  readonly closedProducers: string[] = [];
  readonly pausedProducers: string[] = [];
  readonly consumerPriorityCalls: Array<{ nodeId: string; consumerId: string; priority: number }> = [];

  async listHealthyNodes(): Promise<MediaNodeHeartbeat[]> {
    return [
      {
        nodeId: `media-node-${this.nextNodeSeq}`,
        region: 'us-east',
        announcedIp: '127.0.0.1',
        status: 'ready',
        cpuLoad: 0.1,
        workerCount: 2,
        activeRouters: this.createdRouters.length,
        activeTransports: 0,
        updatedAt: Date.now(),
      },
    ];
  }

  async createRouter(params: {
    nodeId?: string;
    roomId: string;
    region?: string;
  }): Promise<{ nodeId: string; routerId: string; rtpCapabilities: Record<string, unknown> }> {
    const nodeId = params.nodeId ?? `media-node-${this.nextNodeSeq}`;
    const routerId = `router_${++this.counter}`;
    this.createdRouters.push({ nodeId, routerId, roomId: params.roomId });
    return {
      nodeId,
      routerId,
      rtpCapabilities: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000 }] },
    };
  }

  async closeRouter(params: { nodeId: string; routerId: string }): Promise<void> {
    this.closedRouters.push(params);
  }

  async getRouterRtpCapabilities(): Promise<Record<string, unknown>> {
    return { codecs: [{ mimeType: 'audio/opus', clockRate: 48000 }] };
  }

  async createWebRtcTransport(): Promise<CreatedTransportInfo> {
    return {
      id: `transport_${++this.counter}`,
      iceParameters: { usernameFragment: 'ufrag', password: 'pwd' },
      iceCandidates: [{ ip: '127.0.0.1', port: 40000, protocol: 'udp' }],
      dtlsParameters: { fingerprints: [] },
    };
  }

  async connectWebRtcTransport(): Promise<void> {}

  async restartIce(params: {
    nodeId: string;
    transportId: string;
  }): Promise<Record<string, unknown>> {
    return {
      usernameFragment: `restarted_${params.transportId}`,
      password: 'new-ice-password',
      iceLite: true,
    };
  }

  async closeTransport(): Promise<void> {}

  async produce(): Promise<{ producerId: string }> {
    return { producerId: `producer_${++this.counter}` };
  }

  async closeProducer(params: { nodeId: string; producerId: string }): Promise<void> {
    this.closedProducers.push(params.producerId);
  }

  async pauseProducer(params: { nodeId: string; producerId: string }): Promise<void> {
    this.pausedProducers.push(params.producerId);
  }

  async resumeProducer(): Promise<void> {}

  async consume(params: {
    nodeId: string;
    routerId: string;
    transportId: string;
    producerId: string;
    rtpCapabilities: Record<string, unknown>;
    paused?: boolean;
  }): Promise<CreatedConsumerInfo> {
    return {
      id: `consumer_${++this.counter}`,
      producerId: params.producerId,
      kind: 'audio',
      rtpParameters: { codecs: [] },
      type: 'simple',
      producerPaused: false,
    };
  }

  async closeConsumer(): Promise<void> {}
  async pauseConsumer(): Promise<void> {}
  async resumeConsumer(): Promise<void> {}
  async setConsumerPreferredLayers(): Promise<void> {}
  async setConsumerPriority(params: { nodeId: string; consumerId: string; priority: number }): Promise<void> {
    this.consumerPriorityCalls.push(params);
  }
  async requestConsumerKeyFrame(): Promise<void> {}

  async createPlainTransport(): Promise<PlainTransportInfo> {
    return { id: `plain_${++this.counter}`, ip: '127.0.0.1', port: 45000 };
  }

  async connectPlainTransport(): Promise<void> {}

  async pipeProducerToRouter(): Promise<{ pipedProducerId: string }> {
    return { pipedProducerId: `piped_${++this.counter}` };
  }

  onNodeLost(handler: (nodeId: string) => void): () => void {
    this.nodeLostHandlers.add(handler);
    return () => {
      this.nodeLostHandlers.delete(handler);
    };
  }

  onAudioLevels(handler: (event: MediaAudioLevelsEvent) => void): () => void {
    this.audioLevelHandlers.add(handler);
    return () => {
      this.audioLevelHandlers.delete(handler);
    };
  }

  get audioLevelHandlerCount(): number {
    return this.audioLevelHandlers.size;
  }

  simulateAudioLevels(event: MediaAudioLevelsEvent): void {
    for (const handler of this.audioLevelHandlers) {
      handler(event);
    }
  }

  simulateNodeLost(deadNodeId: string): void {
    this.nextNodeSeq += 1;
    for (const handler of this.nodeLostHandlers) {
      handler(deadNodeId);
    }
  }

  async close(): Promise<void> {}
}

class MockStorageAdapter implements StorageAdapter {
  readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();

  async createPresignedUpload(params: {
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds: number;
    metadata?: Record<string, string>;
  }): Promise<{ uploadUrl: string; headers: Record<string, string>; expiresAt: number }> {
    return {
      uploadUrl: `https://s3.mock.local/upload/${encodeURIComponent(params.key)}`,
      headers: { 'content-type': params.contentType },
      expiresAt: Date.now() + params.expiresInSeconds * 1000,
    };
  }

  async headObject(key: string): Promise<HeadObjectResult> {
    const obj = this.objects.get(key);
    if (!obj) return { exists: false };
    return {
      exists: true,
      size: obj.body.byteLength,
      contentType: obj.contentType,
      etag: `"etag-${obj.body.byteLength}"`,
    };
  }

  async createPresignedDownload(params: {
    key: string;
    fileName?: string;
    expiresInSeconds: number;
  }): Promise<{ downloadUrl: string; expiresAt: number }> {
    return {
      downloadUrl: `https://s3.mock.local/download/${encodeURIComponent(params.key)}?fn=${encodeURIComponent(params.fileName ?? '')}`,
      expiresAt: Date.now() + params.expiresInSeconds * 1000,
    };
  }

  async putObject(params: {
    key: string;
    body: Uint8Array | string;
    contentType: string;
  }): Promise<void> {
    const bytes =
      typeof params.body === 'string' ? new TextEncoder().encode(params.body) : params.body;
    this.objects.set(params.key, { body: bytes, contentType: params.contentType });
  }

  async getObject(key: string): Promise<Uint8Array> {
    const obj = this.objects.get(key);
    if (!obj) throw new Error('Not found');
    return obj.body;
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

class MockRecorderDriver implements RecorderEgressDriver {
  readonly startCalls: EgressStartParams[] = [];
  readonly attachedProducers: Array<{ recordingId: string; producerId: string }> = [];
  readonly detachedProducers: Array<{ recordingId: string; producerId: string }> = [];
  readonly stopCalls: Array<{ recordingId: string; reason: RecordingStopReason }> = [];
  readonly emittedEvents: Array<{ recordingId: string; event: Record<string, unknown> }> = [];
  readonly lostMediaNodes: string[] = [];
  private artifactHandlers = new Set<(artifact: RecordingArtifact) => void>();

  async startRecording(params: EgressStartParams): Promise<{ recorderId: string }> {
    this.startCalls.push(params);
    return { recorderId: `recorder_${this.startCalls.length}` };
  }

  async attachProducer(params: {
    recordingId: string;
    producerId: string;
    peerId: string;
    kind: 'audio' | 'video';
    source: 'mic' | 'webcam' | 'screen' | 'screen-audio';
  }): Promise<void> {
    this.attachedProducers.push({ recordingId: params.recordingId, producerId: params.producerId });
  }

  async detachProducer(params: { recordingId: string; producerId: string }): Promise<void> {
    this.detachedProducers.push(params);
  }

  async emitEvent(recordingId: string, event: Record<string, unknown>): Promise<void> {
    this.emittedEvents.push({ recordingId, event });
  }

  async stopRecording(recordingId: string, reason: RecordingStopReason): Promise<void> {
    this.stopCalls.push({ recordingId, reason });
  }

  async handleMediaNodeLost(mediaNodeId: string): Promise<string[]> {
    this.lostMediaNodes.push(mediaNodeId);
    return [];
  }

  onArtifactEvent(handler: (artifact: RecordingArtifact) => void): () => void {
    this.artifactHandlers.add(handler);
    return () => {
      this.artifactHandlers.delete(handler);
    };
  }

  emitArtifact(artifact: RecordingArtifact): void {
    for (const h of this.artifactHandlers) h(artifact);
  }

  async close(): Promise<void> {}
}

// --- Test WS Client Helper ---

class TestWsClient {
  readonly ws: WebSocket;
  readonly rawFrames: string[] = [];
  readonly events: WireEventFrame[] = [];
  private reqCounter = 0;
  private pending = new Map<
    string,
    { resolve: (res: WireResponseFrame) => void; reject: (err: Error) => void }
  >();
  private eventWaiters: Array<{
    predicate: (evt: WireEventFrame) => boolean;
    resolve: (evt: WireEventFrame) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      this.rawFrames.push(text);
      const parsed = JSON.parse(text) as WireResponseFrame | WireEventFrame;
      if (parsed.type === 'res') {
        const waiter = this.pending.get(parsed.id);
        if (waiter) {
          this.pending.delete(parsed.id);
          waiter.resolve(parsed);
        }
      } else if (parsed.type === 'evt') {
        this.events.push(parsed);
        for (let i = this.eventWaiters.length - 1; i >= 0; i--) {
          const w = this.eventWaiters[i]!;
          if (w.predicate(parsed)) {
            clearTimeout(w.timer);
            this.eventWaiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      }
    });
  }

  static async connect(url: string): Promise<TestWsClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.once('open', () => resolve(new TestWsClient(ws)));
      ws.once('error', (err) => reject(err));
    });
  }

  async sendRaw(frame: Record<string, unknown>): Promise<WireResponseFrame> {
    const id = (frame.id as string) ?? `req_${++this.reqCounter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for response to ${String(frame.action)}`));
      }, 5000);

      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.ws.send(JSON.stringify({ ...frame, id }));
    });
  }

  async rpc<T = unknown>(action: string, data: unknown = {}): Promise<T> {
    const res = await this.sendRaw({ type: 'req', action, data });
    if (!res.ok) {
      const err = new Error(res.error?.message ?? 'RPC failed') as Error & { code?: string };
      err.code = res.error?.code;
      throw err;
    }
    return res.data as T;
  }

  async rpcExpectError(action: string, data: unknown = {}): Promise<{ code: string; message: string }> {
    const res = await this.sendRaw({ type: 'req', action, data });
    if (res.ok) {
      throw new Error(`Expected action "${action}" to fail, but it succeeded`);
    }
    return {
      code: res.error?.code ?? 'UNKNOWN',
      message: res.error?.message ?? '',
    };
  }

  waitForEvent(
    eventName: string,
    predicate?: (data: unknown) => boolean,
    timeoutMs = 3000,
  ): Promise<WireEventFrame> {
    const existing = this.events.find(
      (e) => e.event === eventName && (!predicate || predicate(e.data)),
    );
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for event "${eventName}"`));
      }, timeoutMs);

      this.eventWaiters.push({
        predicate: (e) => e.event === eventName && (!predicate || predicate(e.data)),
        resolve,
        timer,
      });
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

async function startHttpServer(): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { server, port };
}

async function closeHttpServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

const DOCTOR_PERMISSIONS: Permission[] = [...ALL_PERMISSIONS];
const PATIENT_PERMISSIONS: Permission[] = [
  'media:audio',
  'media:video',
  'chat:send',
  'plugin:message',
];

function createTokenAuthorizer() {
  return {
    async authorizeJoin(ctx: AuthorizeJoinContext): Promise<AuthorizeJoinResult> {
      if (ctx.token === 'tok_doctor') {
        return {
          participantId: 'user_doctor_1',
          displayName: 'Dr. Rivera',
          role: 'clinician',
          permissions: DOCTOR_PERMISSIONS,
          opaqueMetadata: { secretChartId: 'PHI-CHART-9991' },
        };
      }
      if (ctx.token === 'tok_patient') {
        return {
          participantId: 'user_patient_1',
          displayName: 'Alex Patient',
          role: 'patient',
          permissions: PATIENT_PERMISSIONS,
          opaqueMetadata: { mrn: 'PHI-MRN-12345' },
        };
      }
      if (ctx.token === 'tok_lobby') {
        return {
          lobby: true,
          participant: {
            participantId: 'user_guest_1',
            displayName: 'Waiting Guest',
            role: 'guest',
            permissions: ['media:audio', 'chat:send'],
          },
        };
      }
      return { denied: true, reason: 'Invalid meeting token' };
    },
  };
}

const ICE_CONFIG = {
  async getIceServers() {
    return [
      { urls: 'stun:stun.example.org:3478' },
      {
        urls: ['turn:turn.example.org:3478?transport=udp', 'turns:turn.example.org:5349'],
        username: 'ephemeral-user',
        credential: 'ephemeral-pass',
      },
    ];
  },
};

// Track resources to clean up after each test
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe('MeetingServer (@scriptechn/meet-server)', () => {
  test('1. Multi-pod stateless operation: cross-pod presence, encrypted chat/plugin, and pod failover via session.resume', async () => {
    const eventBus = new MemoryEventBus();
    const sharedStore = new MemoryRoomStateStore({ eventBus });
    const media = new MockMediaDriver();
    const auth = createTokenAuthorizer();

    const pod1 = new MeetingServer({
      podId: 'api-pod-1',
      stateStore: sharedStore,
      media,
      auth,
      ice: ICE_CONFIG,
    });
    const pod2 = new MeetingServer({
      podId: 'api-pod-2',
      stateStore: sharedStore,
      media,
      auth,
      ice: ICE_CONFIG,
    });

    const http1 = await startHttpServer();
    const http2 = await startHttpServer();
    pod1.attach(http1.server, { path: '/meet-ws' });
    pod2.attach(http2.server, { path: '/meet-ws' });

    cleanups.push(async () => {
      await pod1.close();
      await pod2.close();
      await closeHttpServer(http1.server);
      await closeHttpServer(http2.server);
    });

    // Doctor connects to Pod #1 with ECDH keypair
    const doctorKeys = await generateEcdhKeyPair();
    const doctorWs = await TestWsClient.connect(`ws://127.0.0.1:${http1.port}/meet-ws`);
    cleanups.push(() => doctorWs.close());

    const doctorJoin = await doctorWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'visit-101',
      token: 'tok_doctor',
      clientPublicKey: doctorKeys.publicKeyRaw,
    });

    expect(doctorJoin.status).toBe('joined');
    expect(doctorJoin.iceServers.length).toBe(2);
    expect(doctorJoin.serverPublicKey).toBeDefined();
    expect(doctorJoin.encryptionKeyId).toBeDefined();

    const doctorAesKey = await deriveSessionAesKey({
      privateKey: doctorKeys.privateKey,
      peerPublicKeyRaw: doctorJoin.serverPublicKey!,
      salt: `${doctorJoin.roomId}:${doctorJoin.sessionId}`,
    });

    // Patient connects to Pod #2 with ECDH keypair
    const patientKeys = await generateEcdhKeyPair();
    const patientWs = await TestWsClient.connect(`ws://127.0.0.1:${http2.port}/meet-ws`);
    cleanups.push(() => patientWs.close());

    const peerJoinedPromise = doctorWs.waitForEvent('peer.joined');

    const patientJoin = await patientWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'visit-101',
      token: 'tok_patient',
      clientPublicKey: patientKeys.publicKeyRaw,
    });

    expect(patientJoin.status).toBe('joined');
    expect(patientJoin.participants.length).toBe(2);
    expect(patientJoin.iceServers.length).toBe(2);

    const patientAesKey = await deriveSessionAesKey({
      privateKey: patientKeys.privateKey,
      peerPublicKeyRaw: patientJoin.serverPublicKey!,
      salt: `${patientJoin.roomId}:${patientJoin.sessionId}`,
    });

    // Doctor on Pod #1 receives cross-pod peer.joined for Patient on Pod #2
    const peerJoinedEvt = await peerJoinedPromise;
    expect((peerJoinedEvt.data as { peer: { peerId: string } }).peer.peerId).toBe(
      patientJoin.peerId,
    );

    // Doctor creates transport, tests restartIce, and produces mic on Pod #1
    const sendTransport = await doctorWs.rpc<CreatedTransportInfo>('media.createTransport', {
      direction: 'send',
    });
    const restarted = await doctorWs.rpc<{ iceParameters: Record<string, unknown> }>(
      'media.restartIce',
      { transportId: sendTransport.id },
    );
    expect(restarted.iceParameters.usernameFragment).toBe(`restarted_${sendTransport.id}`);

    const newProdPromise = patientWs.waitForEvent('media.newProducer');
    const { producerId: doctorMicId } = await doctorWs.rpc<{ producerId: string }>(
      'media.produce',
      {
        transportId: sendTransport.id,
        kind: 'audio',
        source: 'mic',
        rtpParameters: { codecs: [] },
      },
    );
    const newProdEvt = await newProdPromise;
    expect((newProdEvt.data as { producerId: string }).producerId).toBe(doctorMicId);

    // Cross-pod encrypted chat: Doctor (Pod #1) -> Patient (Pod #2)
    const secretChatText = 'Blood pressure looks great at 118/76';
    const chatEnvelope = await encryptEnvelope({
      key: doctorAesKey,
      kid: doctorJoin.encryptionKeyId!,
      payload: { text: secretChatText, clientMessageId: 'cmsg-1' },
      aad: 'visit-101',
    });

    const patientChatPromise = patientWs.waitForEvent('chat.message');
    await doctorWs.rpc('chat.send', { envelope: chatEnvelope });
    const patientChatEvt = await patientChatPromise;

    // Verify wire frames received by Patient NEVER contain plaintext secret
    expect(patientWs.rawFrames.some((f) => f.includes(secretChatText))).toBe(false);

    const encryptedChatData = patientChatEvt.data as {
      messageId: string;
      envelope: Parameters<typeof decryptEnvelope>[0]['envelope'];
    };
    const decryptedChat = await decryptEnvelope<ChatMessage>({
      key: patientAesKey,
      envelope: encryptedChatData.envelope,
      expectedAad: 'visit-101',
    });
    expect(decryptedChat.text).toBe(secretChatText);
    expect(decryptedChat.senderPeerId).toBe(doctorJoin.peerId);
    expect(decryptedChat.clientMessageId).toBe('cmsg-1');

    // Cross-pod encrypted plugin message: Doctor (Pod #1) -> Patient (Pod #2)
    const pluginSecret = { rxCode: 'RX-AMOX-500', dosage: '500mg BID' };
    const pluginEnvelope = await encryptEnvelope({
      key: doctorAesKey,
      kid: doctorJoin.encryptionKeyId!,
      payload: pluginSecret,
      aad: 'visit-101',
    });

    const patientPluginPromise = patientWs.waitForEvent('plugin.message');
    await doctorWs.rpc('plugin.send', {
      pluginId: 'ehr-prescription',
      topic: 'draft-rx',
      targetPeerId: patientJoin.peerId,
      envelope: pluginEnvelope,
    });

    const patientPluginEvt = await patientPluginPromise;
    expect(patientWs.rawFrames.some((f) => f.includes('RX-AMOX-500'))).toBe(false);
    const pluginEvtData = patientPluginEvt.data as {
      pluginId: string;
      topic: string;
      envelope: Parameters<typeof decryptEnvelope>[0]['envelope'];
    };
    expect(pluginEvtData.pluginId).toBe('ehr-prescription');
    expect(pluginEvtData.topic).toBe('draft-rx');
    const decryptedPlugin = await decryptEnvelope<typeof pluginSecret>({
      key: patientAesKey,
      envelope: pluginEvtData.envelope,
      expectedAad: 'visit-101',
    });
    expect(decryptedPlugin).toEqual(pluginSecret);

    // KILL Pod #1! Doctor seamlessly resumes on Pod #2 without losing room state or producers!
    await pod1.close();
    await closeHttpServer(http1.server);

    const doctorResumeKeys = await generateEcdhKeyPair();
    const doctorResumedWs = await TestWsClient.connect(`ws://127.0.0.1:${http2.port}/meet-ws`);
    cleanups.push(() => doctorResumedWs.close());

    const resumedSnapshot = await doctorResumedWs.rpc<RoomStateSnapshot>('session.resume', {
      roomId: 'visit-101',
      sessionId: doctorJoin.sessionId,
      token: 'tok_doctor',
      clientPublicKey: doctorResumeKeys.publicKeyRaw,
    });

    expect(resumedSnapshot.peerId).toBe(doctorJoin.peerId);
    expect(resumedSnapshot.sessionId).toBe(doctorJoin.sessionId);
    expect(resumedSnapshot.participants.length).toBe(2);
    expect(resumedSnapshot.producers.some((p) => p.producerId === doctorMicId)).toBe(true);
    expect(resumedSnapshot.iceServers.length).toBe(2);
    expect(resumedSnapshot.serverPublicKey).toBeDefined();

    // Doctor can still control their original producer from Pod #2!
    const pauseRes = await doctorResumedWs.rpc<{ paused: boolean }>('media.pauseProducer', {
      producerId: doctorMicId,
    });
    expect(pauseRes.paused).toBe(true);
  });

  test('2. Default-deny authorization, ownership checks, lobby isolation, and non-clobbering WS paths', async () => {
    const media = new MockMediaDriver();
    const storage = new MockStorageAdapter();
    const recorder = new MockRecorderDriver();

    const server = new MeetingServer({
      media,
      auth: createTokenAuthorizer(),
      ice: ICE_CONFIG,
      storage,
      recorder,
    });

    const { server: httpServer, port } = await startHttpServer();

    // Attach a SEPARATE host WS server at /ws to prove MeetingServer doesn't clobber host WS paths
    const hostWss = new WebSocketServer({ noServer: true });
    hostWss.on('connection', (ws) => {
      ws.send('hello-from-host-ws');
    });
    httpServer.on('upgrade', (req, socket, head) => {
      if (req.url === '/ws') {
        hostWss.handleUpgrade(req, socket, head, (ws) => hostWss.emit('connection', ws, req));
      }
    });

    server.attach(httpServer, { path: '/meet-ws' });
    cleanups.push(async () => {
      await server.close();
      await new Promise<void>((resolve) => hostWss.close(() => resolve()));
      await closeHttpServer(httpServer);
    });

    // Verify host /ws still works cleanly!
    const hostMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.once('message', (d) => {
        ws.close();
        resolve(d.toString('utf8'));
      });
      ws.once('error', reject);
    });
    expect(hostMsg).toBe('hello-from-host-ws');

    // Unauthenticated client checks
    const unauthWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(() => unauthWs.close());

    expect((await unauthWs.rpcExpectError('chat.send', { text: 'hi' })).code).toBe('UNAUTHORIZED');
    expect((await unauthWs.rpcExpectError('unknown.hackAction', {})).code).toBe('UNKNOWN_ACTION');
    expect(
      (
        await unauthWs.rpcExpectError('session.join', {
          roomId: 'sec-room',
          token: 'invalid_token',
        })
      ).code,
    ).toBe('UNAUTHORIZED');

    // Doctor joins and creates a producer
    const doctorWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(() => doctorWs.close());
    const doctor = await doctorWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'sec-room',
      token: 'tok_doctor',
    });
    const docTransport = await doctorWs.rpc<CreatedTransportInfo>('media.createTransport', {
      direction: 'send',
    });
    const { producerId: doctorProdId } = await doctorWs.rpc<{ producerId: string }>(
      'media.produce',
      {
        transportId: docTransport.id,
        kind: 'audio',
        source: 'mic',
        rtpParameters: {},
      },
    );

    // Patient joins (lacks moderation, room:lock, room:close, recording:control, chat:file, media:screen)
    const patientWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(() => patientWs.close());
    const patient = await patientWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'sec-room',
      token: 'tok_patient',
    });

    // Patient CANNOT perform privileged actions
    expect(
      (await patientWs.rpcExpectError('moderator.kickPeer', { peerId: doctor.peerId })).code,
    ).toBe('FORBIDDEN');
    expect((await patientWs.rpcExpectError('moderator.closeRoom', {})).code).toBe('FORBIDDEN');
    expect((await patientWs.rpcExpectError('room.lock', {})).code).toBe('FORBIDDEN');
    expect((await patientWs.rpcExpectError('recording.start', {})).code).toBe('FORBIDDEN');
    expect(
      (
        await patientWs.rpcExpectError('chat.requestUpload', {
          fileName: 'a.pdf',
          mimeType: 'application/pdf',
          size: 100,
        })
      ).code,
    ).toBe('FORBIDDEN');

    // Patient CANNOT produce screen without media:screen
    const patTransport = await patientWs.rpc<CreatedTransportInfo>('media.createTransport', {
      direction: 'send',
    });
    expect(
      (
        await patientWs.rpcExpectError('media.produce', {
          transportId: patTransport.id,
          kind: 'video',
          source: 'screen',
          rtpParameters: {},
        })
      ).code,
    ).toBe('FORBIDDEN');

    // Patient CANNOT close or pause Doctor's producer!
    expect(
      (await patientWs.rpcExpectError('media.closeProducer', { producerId: doctorProdId })).code,
    ).toBe('FORBIDDEN');
    expect(
      (await patientWs.rpcExpectError('media.pauseProducer', { producerId: doctorProdId })).code,
    ).toBe('FORBIDDEN');

    // Forged attachment ID fails with FILE_NOT_VERIFIED
    expect(
      (
        await patientWs.rpcExpectError('chat.send', {
          text: 'forged file',
          attachmentIds: ['forged-file-id-123'],
        })
      ).code,
    ).toBe('FILE_NOT_VERIFIED');

    // Lobby peer CANNOT produce, chat, or see participants
    const lobbyWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(() => lobbyWs.close());
    const waitingNotif = doctorWs.waitForEvent('lobby.peerWaiting');
    const lobbySnap = await lobbyWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'sec-room',
      token: 'tok_lobby',
    });

    expect(lobbySnap.status).toBe('lobby');
    expect(lobbySnap.participants).toEqual([]);
    expect(lobbySnap.producers).toEqual([]);
    await waitingNotif;

    expect(
      (await lobbyWs.rpcExpectError('media.createTransport', { direction: 'send' })).code,
    ).toBe('FORBIDDEN');
    expect((await lobbyWs.rpcExpectError('chat.send', { text: 'sneak' })).code).toBe('FORBIDDEN');
    expect((await lobbyWs.rpcExpectError('chat.getHistory', {})).code).toBe('FORBIDDEN');

    // Doctor admits lobby peer -> lobby peer receives lobby.peerAdmitted + room.state and can chat!
    const admittedPromise = lobbyWs.waitForEvent('lobby.peerAdmitted');
    const statePromise = lobbyWs.waitForEvent('room.state');
    await doctorWs.rpc('lobby.admit', { peerId: lobbySnap.peerId });
    await admittedPromise;
    const admittedState = (await statePromise).data as RoomStateSnapshot;
    expect(admittedState.status).toBe('joined');
    expect(admittedState.participants.length).toBe(3);

    const sendAfterAdmit = await lobbyWs.rpc<{ messageId: string }>('chat.send', {
      text: 'Hello after admission!',
    });
    expect(sendAfterAdmit.messageId).toBeDefined();

    // Doctor locks room -> new patient join rejected with ROOM_LOCKED
    await doctorWs.rpc('room.lock', {});
    const lockedOutWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(() => lockedOutWs.close());
    expect(
      (
        await lockedOutWs.rpcExpectError('session.join', {
          roomId: 'sec-room',
          token: 'tok_patient',
        })
      ).code,
    ).toBe('ROOM_LOCKED');

    // Patient still in room gets kicked by Doctor
    const kickedPromise = patientWs.waitForEvent('moderator.kicked');
    await doctorWs.rpc('moderator.kickPeer', { peerId: patient.peerId });
    await kickedPromise;
  });

  test('3. S3 presigned upload, HEAD verification, Option B host chat persistence, and room-scoped download', async () => {
    const media = new MockMediaDriver();
    const storage = new MockStorageAdapter();
    const hostPersistedMessages: ChatMessage[] = [];

    const server = new MeetingServer({
      media,
      auth: createTokenAuthorizer(),
      ice: ICE_CONFIG,
      storage,
      uploadPolicy: {
        maxFileSizeBytes: 5 * 1024 * 1024,
      },
      chat: {
        onMessage: async (_roomId, message) => {
          hostPersistedMessages.push(message);
        },
        loadHistory: async (roomId, opts) => {
          return hostPersistedMessages
            .filter((m) => m.roomId === roomId)
            .slice(-(opts.limit ?? 100));
        },
      },
    });

    const { server: httpServer, port } = await startHttpServer();
    server.attach(httpServer, { path: '/meet-ws' });
    cleanups.push(async () => {
      await server.close();
      await closeHttpServer(httpServer);
    });

    const doctorWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    const patientWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    const otherRoomWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(
      () => doctorWs.close(),
      () => patientWs.close(),
      () => otherRoomWs.close(),
    );

    await doctorWs.rpc('session.join', { roomId: 'room-files', token: 'tok_doctor' });
    await patientWs.rpc('session.join', { roomId: 'room-files', token: 'tok_patient' });
    await otherRoomWs.rpc('session.join', { roomId: 'room-other', token: 'tok_doctor' });

    // Policy violation checks
    expect(
      (
        await doctorWs.rpcExpectError('chat.requestUpload', {
          fileName: 'malware.exe',
          mimeType: 'application/x-msdownload',
          size: 512,
        })
      ).code,
    ).toBe('FILE_POLICY_VIOLATION');

    expect(
      (
        await doctorWs.rpcExpectError('chat.requestUpload', {
          fileName: 'huge.pdf',
          mimeType: 'application/pdf',
          size: 10 * 1024 * 1024,
        })
      ).code,
    ).toBe('FILE_POLICY_VIOLATION');

    // Request presigned upload with path traversal characters -> sanitized!
    const upload = await doctorWs.rpc<{
      fileId: string;
      storageKey: string;
      uploadUrl: string;
      method: 'PUT';
      headers: Record<string, string>;
      expiresAt: number;
    }>('chat.requestUpload', {
      fileName: '../../secret/lab-results.pdf',
      mimeType: 'application/pdf',
      size: 20,
    });

    expect(upload.method).toBe('PUT');
    expect(upload.storageKey).toBe(`meet/room-files/files/${upload.fileId}/lab-results.pdf`);
    expect(upload.storageKey.includes('..')).toBe(false);

    // Sending before actual S3 upload fails HEAD verification!
    expect(
      (
        await doctorWs.rpcExpectError('chat.send', {
          text: 'Premature attach',
          attachmentIds: [upload.fileId],
        })
      ).code,
    ).toBe('FILE_NOT_VERIFIED');

    // Simulate direct client PUT upload to S3
    await storage.putObject({
      key: upload.storageKey,
      body: '%PDF-1.7 mock bytes!',
      contentType: 'application/pdf',
    });

    // Now chat.send verifies HEAD, fires Option B onMessage callback, and broadcasts!
    const patientEvtPromise = patientWs.waitForEvent('chat.message');
    const sent = await doctorWs.rpc<{ message: ChatMessage }>('chat.send', {
      text: 'Attached your lab results',
      attachmentIds: [upload.fileId],
    });
    expect(sent.message.attachments.length).toBe(1);
    expect(sent.message.attachments[0]!.fileName).toBe('lab-results.pdf');
    expect(sent.message.attachments[0]!.size).toBe(20);

    // Host Option B callback persisted the message
    expect(hostPersistedMessages.length).toBe(1);
    expect(hostPersistedMessages[0]!.attachments[0]!.fileId).toBe(upload.fileId);

    const received = (await patientEvtPromise).data as ChatMessage;
    expect(received.attachments[0]!.fileId).toBe(upload.fileId);

    // Patient in the same room can request a short-lived presigned download URL
    const download = await patientWs.rpc<{
      fileId: string;
      downloadUrl: string;
      expiresAt: number;
    }>('chat.requestDownload', { fileId: upload.fileId });
    expect(download.fileId).toBe(upload.fileId);
    expect(download.downloadUrl).toContain(encodeURIComponent(upload.storageKey));

    // Peer in a DIFFERENT room CANNOT download files belonging to room-files!
    expect(
      (await otherRoomWs.rpcExpectError('chat.requestDownload', { fileId: upload.fileId })).code,
    ).toBe('FILE_NOT_FOUND');

    // chat.getHistory delegates to Option B loadHistory
    const history = await patientWs.rpc<{ messages: ChatMessage[] }>('chat.getHistory', {
      limit: 50,
    });
    expect(history.messages.length).toBe(1);
    expect(history.messages[0]!.messageId).toBe(sent.message.messageId);
  });

  test('4. Required ECDH + AES-256-GCM envelope encryption, key exchange, tamper rejection, and zero sensitive logs', async () => {
    const media = new MockMediaDriver();
    const auditLogs: AuditEvent[] = [];
    const serverLogs: string[] = [];

    const server = new MeetingServer({
      media,
      auth: createTokenAuthorizer(),
      ice: ICE_CONFIG,
      encryption: { mode: 'required' },
      events: {
        onAuditEvent: (evt) => {
          auditLogs.push(evt);
        },
      },
      logger: {
        debug: (msg, meta) => serverLogs.push(JSON.stringify({ msg, meta })),
        info: (msg, meta) => serverLogs.push(JSON.stringify({ msg, meta })),
        warn: (msg, meta) => serverLogs.push(JSON.stringify({ msg, meta })),
        error: (msg, meta) => serverLogs.push(JSON.stringify({ msg, meta })),
      },
    });

    const { server: httpServer, port } = await startHttpServer();
    server.attach(httpServer, { path: '/meet-ws' });
    cleanups.push(async () => {
      await server.close();
      await closeHttpServer(httpServer);
    });

    const doctorWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    const patientWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(
      () => doctorWs.close(),
      () => patientWs.close(),
    );

    // H14: Joining without clientPublicKey when mode === 'required' MUST be rejected
    expect(
      (await doctorWs.rpcExpectError('session.join', { roomId: 'enc-room', token: 'tok_doctor' }))
        .code,
    ).toBe('ENCRYPTION_REQUIRED');

    const docInitKeys = await generateEcdhKeyPair();
    const patInitKeys = await generateEcdhKeyPair();
    const docJoin = await doctorWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'enc-room',
      token: 'tok_doctor',
      clientPublicKey: docInitKeys.publicKeyRaw,
    });
    const patJoin = await patientWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'enc-room',
      token: 'tok_patient',
      clientPublicKey: patInitKeys.publicKeyRaw,
    });

    // Plaintext chat.send / plugin.send still rejected when mode === 'required'
    expect((await doctorWs.rpcExpectError('chat.send', { text: 'plaintext!' })).code).toBe(
      'ENCRYPTION_REQUIRED',
    );
    expect(
      (
        await doctorWs.rpcExpectError('plugin.send', {
          pluginId: 'notes',
          topic: 'update',
          payload: { a: 1 },
        })
      ).code,
    ).toBe('ENCRYPTION_REQUIRED');

    // Perform explicit chat.keyExchange key rotation on both clients
    const docKeys = await generateEcdhKeyPair();
    const docEx = await doctorWs.rpc<{ serverPublicKey: string; encryptionKeyId: string }>(
      'chat.keyExchange',
      { clientPublicKey: docKeys.publicKeyRaw },
    );
    const docAes = await deriveSessionAesKey({
      privateKey: docKeys.privateKey,
      peerPublicKeyRaw: docEx.serverPublicKey,
      salt: `enc-room:${docJoin.sessionId}`,
    });

    const patKeys = await generateEcdhKeyPair();
    const patEx = await patientWs.rpc<{ serverPublicKey: string; encryptionKeyId: string }>(
      'chat.keyExchange',
      { clientPublicKey: patKeys.publicKeyRaw },
    );
    const patAes = await deriveSessionAesKey({
      privateKey: patKeys.privateKey,
      peerPublicKeyRaw: patEx.serverPublicKey,
      salt: `enc-room:${patJoin.sessionId}`,
    });

    // Wrong AAD rejected with DECRYPTION_FAILED
    const badAadEnv = await encryptEnvelope({
      key: docAes,
      kid: docEx.encryptionKeyId,
      payload: { text: 'wrong aad' },
      aad: 'wrong-room',
    });
    expect((await doctorWs.rpcExpectError('chat.send', { envelope: badAadEnv })).code).toBe(
      'DECRYPTION_FAILED',
    );

    // Valid encrypted message round-trip + encrypted chat.getHistory
    const sensitiveText = 'SUPER-SENSITIVE-PHI-DIAGNOSIS-XYZ';
    const goodEnv = await encryptEnvelope({
      key: docAes,
      kid: docEx.encryptionKeyId,
      payload: { text: sensitiveText },
      aad: 'enc-room',
    });

    const patChatPromise = patientWs.waitForEvent('chat.message');
    await doctorWs.rpc('chat.send', { envelope: goodEnv });
    const patChat = await patChatPromise;
    const decrypted = await decryptEnvelope<ChatMessage>({
      key: patAes,
      envelope: (patChat.data as { envelope: Parameters<typeof decryptEnvelope>[0]['envelope'] })
        .envelope,
      expectedAad: 'enc-room',
    });
    expect(decrypted.text).toBe(sensitiveText);

    const historyRes = await patientWs.rpc<{
      envelope: Parameters<typeof decryptEnvelope>[0]['envelope'];
    }>('chat.getHistory', { limit: 10 });
    const decryptedHistory = await decryptEnvelope<{ messages: ChatMessage[] }>({
      key: patAes,
      envelope: historyRes.envelope,
      expectedAad: 'enc-room',
    });
    expect(decryptedHistory.messages.length).toBe(1);
    expect(decryptedHistory.messages[0]!.text).toBe(sensitiveText);

    // Ensure ZERO sensitive PHI, tokens, or opaqueMetadata appeared in audit logs or server logs!
    const allLogged = JSON.stringify({ auditLogs, serverLogs });
    expect(allLogged).not.toContain(sensitiveText);
    expect(allLogged).not.toContain('tok_doctor');
    expect(allLogged).not.toContain('PHI-CHART-9991');
    expect(allLogged).not.toContain('PHI-MRN-12345');
  });

  test('5. Server-enforced recording consent gate, auto-attach/detach producers, and media worker failover', async () => {
    const media = new MockMediaDriver();
    const recorder = new MockRecorderDriver();
    const consentLog: Array<{ peerId: string; decision: string }> = [];

    const server = new MeetingServer({
      media,
      auth: createTokenAuthorizer(),
      ice: ICE_CONFIG,
      recorder,
      recording: { requireConsentByDefault: true },
      events: {
        onRecordingConsent: (info) => {
          consentLog.push({ peerId: info.peerId, decision: info.decision });
        },
      },
    });

    const { server: httpServer, port } = await startHttpServer();
    server.attach(httpServer, { path: '/meet-ws' });
    cleanups.push(async () => {
      await server.close();
      await closeHttpServer(httpServer);
    });

    const doctorWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    const patientWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(
      () => doctorWs.close(),
      () => patientWs.close(),
    );

    await doctorWs.rpc('session.join', { roomId: 'rec-room', token: 'tok_doctor' });
    await patientWs.rpc('session.join', { roomId: 'rec-room', token: 'tok_patient' });

    // Doctor creates a mic producer before recording starts
    const docTransport = await doctorWs.rpc<CreatedTransportInfo>('media.createTransport', {
      direction: 'send',
    });
    const { producerId: docMicId } = await doctorWs.rpc<{ producerId: string }>('media.produce', {
      transportId: docTransport.id,
      kind: 'audio',
      source: 'mic',
      rtpParameters: {},
    });

    // Attempt #1: Doctor requests recording -> consent_pending, recorder NOT started yet!
    const consentReq1Promise = patientWs.waitForEvent('recording.consentRequired');
    const start1 = await doctorWs.rpc<{ recordingId: string; status: string }>('recording.start', {
      title: 'Initial Consult',
    });
    expect(start1.status).toBe('consent_pending');
    expect(recorder.startCalls.length).toBe(0);

    const consentReq1 = await consentReq1Promise;
    expect((consentReq1.data as { recordingId: string }).recordingId).toBe(start1.recordingId);

    // Patient DECLINES -> aborts with RECORDING_CONSENT_DENIED, recorder still NEVER started!
    const declinedStatusPromise = doctorWs.waitForEvent(
      'recording.statusChanged',
      (d) => (d as { status: string }).status === 'failed',
    );
    const declineRes = await patientWs.rpc<{
      status: string;
      stopReason: string;
      errorCode: string;
    }>('recording.respondConsent', {
      recordingId: start1.recordingId,
      decision: 'declined',
    });
    expect(declineRes.status).toBe('failed');
    expect(declineRes.stopReason).toBe('consent_denied');
    expect(declineRes.errorCode).toBe('RECORDING_CONSENT_DENIED');
    expect(recorder.startCalls.length).toBe(0);
    await declinedStatusPromise;

    // Attempt #2: Doctor requests recording again, Patient ACCEPTS -> recorder starts with existing producers!
    const start2 = await doctorWs.rpc<{ recordingId: string; status: string }>('recording.start', {
      title: 'Consented Consult',
    });
    expect(start2.status).toBe('consent_pending');
    expect(recorder.startCalls.length).toBe(0);

    const recordingStartedPromise = doctorWs.waitForEvent(
      'recording.statusChanged',
      (d) =>
        (d as { recordingId: string; status: string }).recordingId === start2.recordingId &&
        (d as { status: string }).status === 'recording',
    );
    const acceptRes = await patientWs.rpc<{ status: string }>('recording.respondConsent', {
      recordingId: start2.recordingId,
      decision: 'accepted',
    });
    expect(acceptRes.status).toBe('recording');
    await recordingStartedPromise;

    expect(recorder.startCalls.length).toBe(1);
    expect(recorder.startCalls[0]!.recordingId).toBe(start2.recordingId);
    expect(recorder.startCalls[0]!.producers.some((p) => p.producerId === docMicId)).toBe(true);
    expect(consentLog.length).toBe(2);

    // New producer created during active recording is auto-attached!
    const patTransport = await patientWs.rpc<CreatedTransportInfo>('media.createTransport', {
      direction: 'send',
    });
    const { producerId: patCamId } = await patientWs.rpc<{ producerId: string }>('media.produce', {
      transportId: patTransport.id,
      kind: 'video',
      source: 'webcam',
      rtpParameters: {},
    });
    expect(
      recorder.attachedProducers.some(
        (a) => a.recordingId === start2.recordingId && a.producerId === patCamId,
      ),
    ).toBe(true);

    // Closing producer auto-detaches from recording!
    await patientWs.rpc('media.closeProducer', { producerId: patCamId });
    expect(
      recorder.detachedProducers.some(
        (d) => d.recordingId === start2.recordingId && d.producerId === patCamId,
      ),
    ).toBe(true);

    // Media worker failover: simulate media node loss -> fresh router + media.workerFailover event!
    const failoverPromise = doctorWs.waitForEvent('media.workerFailover');
    const deadNodeId = media.createdRouters[0]!.nodeId;
    media.simulateNodeLost(deadNodeId);

    const failoverEvt = await failoverPromise;
    const failoverData = failoverEvt.data as {
      oldNodeId: string;
      newNodeId: string;
      newRouterId: string;
      routerRtpCapabilities: Record<string, unknown>;
      producers: unknown[];
    };
    expect(failoverData.oldNodeId).toBe(deadNodeId);
    expect(failoverData.newNodeId).not.toBe(deadNodeId);
    expect(failoverData.newRouterId).toBeTruthy();
    expect(failoverData.routerRtpCapabilities).toBeDefined();
    expect(Array.isArray(failoverData.producers)).toBe(true);
    expect(recorder.lostMediaNodes).toContain(deadNodeId);
  });

  test('8. Security audit regressions: C2 double-join blocked, C3 audio-only cannot publish video, H4 opaqueMetadata never leaked, H10 closeRoom tombstone', async () => {
    const media = new MockMediaDriver();
    const server = new MeetingServer({
      media,
      auth: {
        async authorizeJoin({ token }) {
          if (token === 'tok_doc') {
            return {
              participantId: 'doc-sec',
              displayName: 'Dr. Sec',
              role: 'doctor',
              permissions: ['media:audio', 'media:video', 'chat:send', 'room:close', 'room:moderate'],
              opaqueMetadata: { secretMrn: 'MRN-TOP-SECRET-999' },
              publicMetadata: { department: 'Cardiology' },
            };
          }
          return {
            participantId: 'audio-only',
            displayName: 'Audio Guest',
            role: 'patient',
            permissions: ['media:audio', 'chat:send'],
          };
        },
      },
      ice: ICE_CONFIG,
    });

    const { server: httpServer, port } = await startHttpServer();
    server.attach(httpServer, { path: '/meet-ws' });
    cleanups.push(async () => {
      await server.close();
      await closeHttpServer(httpServer);
    });

    const docWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    const guestWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(
      () => docWs.close(),
      () => guestWs.close(),
    );

    const docSnap = await docWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'sec-room',
      token: 'tok_doc',
    });
    // H4: opaqueMetadata MUST NOT appear on ParticipantSnapshot; publicMetadata is safe
    expect((docSnap.me as Record<string, unknown>).opaqueMetadata).toBeUndefined();
    expect(docSnap.me.publicMetadata).toEqual({ department: 'Cardiology' });

    // C2: Already-joined socket cannot call session.join again
    expect(
      (await docWs.rpcExpectError('session.join', { roomId: 'other-room', token: 'tok_doc' })).code,
    ).toBe('FORBIDDEN');

    const guestSnap = await guestWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'sec-room',
      token: 'tok_guest',
    });
    // H4: Guest sees Doctor without secretMrn
    const docInGuestList = guestSnap.participants.find((p) => p.participantId === 'doc-sec');
    expect(docInGuestList).toBeDefined();
    expect(JSON.stringify(docInGuestList)).not.toContain('MRN-TOP-SECRET-999');

    // C3: Audio-only peer cannot sneak video through source='mic', kind='video'
    const guestTr = await guestWs.rpc<{ id: string }>('media.createTransport', { direction: 'send' });
    expect(
      (
        await guestWs.rpcExpectError('media.produce', {
          transportId: guestTr.id,
          source: 'mic',
          kind: 'video',
          rtpParameters: {},
        })
      ).code,
    ).toBe('INVALID_PAYLOAD');

    // Moderators cannot resume another peer's muted mic
    const { producerId: guestMic } = await guestWs.rpc<{ producerId: string }>('media.produce', {
      transportId: guestTr.id,
      source: 'mic',
      kind: 'audio',
      rtpParameters: {},
    });
    await docWs.rpc('moderator.mutePeer', { peerId: guestSnap.peerId });
    expect(
      (await docWs.rpcExpectError('media.resumeProducer', { producerId: guestMic })).code,
    ).toBe('FORBIDDEN');

    // H10: moderator.closeRoom writes tombstone so immediate re-join gets ROOM_CLOSED
    await docWs.rpc('moderator.closeRoom', {});
    const lateWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(() => lateWs.close());
    expect(
      (await lateWs.rpcExpectError('session.join', { roomId: 'sec-room', token: 'tok_doc' })).code,
    ).toBe('ROOM_CLOSED');
  });

  test('6. Rate limiting & moderator.closeRoom graceful shutdown', async () => {
    const media = new MockMediaDriver();
    const server = new MeetingServer({
      media,
      auth: createTokenAuthorizer(),
      ice: ICE_CONFIG,
      rateLimit: {
        rpcCapacity: 20,
        rpcRefillPerSecond: 1,
        messageCapacity: 2,
        messageRefillPerSecond: 0.01,
      },
    });

    const { server: httpServer, port } = await startHttpServer();
    server.attach(httpServer, { path: '/meet-ws' });
    cleanups.push(async () => {
      await server.close();
      await closeHttpServer(httpServer);
    });

    const doctorWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    const patientWs = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    cleanups.push(
      () => doctorWs.close(),
      () => patientWs.close(),
    );

    await doctorWs.rpc('session.join', { roomId: 'rl-room', token: 'tok_doctor' });
    await patientWs.rpc('session.join', { roomId: 'rl-room', token: 'tok_patient' });

    // First 2 messages pass, 3rd triggers RATE_LIMITED
    await patientWs.rpc('chat.send', { text: 'msg 1' });
    await patientWs.rpc('chat.send', { text: 'msg 2' });
    expect((await patientWs.rpcExpectError('chat.send', { text: 'msg 3' })).code).toBe(
      'RATE_LIMITED',
    );

    // Moderator closes room -> both moderator RPC succeeds and patient receives room.closed!
    const closedEvtPromise = patientWs.waitForEvent('room.closed');
    const closeRes = await doctorWs.rpc<{ closed: boolean; roomId: string }>(
      'moderator.closeRoom',
      {},
    );
    expect(closeRes.closed).toBe(true);
    expect(closeRes.roomId).toBe('rl-room');
    await closedEvtPromise;
  });

  test('7. RedisRoomStateStore uses meet: prefix, TTLs, atomic locks, bounded chat list, and Pub/Sub channel', async () => {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    const sets = new Map<string, Set<string>>();
    const lists = new Map<string, string[]>();
    const ttls = new Map<string, number>();
    const pubsubHandlers = new Map<string, Array<(ch: string, msg: string) => void>>();

    const makeMockRedis = () => {
      const client = {
        async get(key: string) {
          return kv.get(key) ?? null;
        },
        async set(key: string, val: string, ...args: unknown[]) {
          if (args.includes('NX') && kv.has(key)) return null;
          kv.set(key, val);
          const exIdx = args.indexOf('EX');
          if (exIdx >= 0) ttls.set(key, Number(args[exIdx + 1]));
          const pxIdx = args.indexOf('PX');
          if (pxIdx >= 0) ttls.set(key, Number(args[pxIdx + 1]));
          return 'OK';
        },
        async del(...keys: string[]) {
          for (const k of keys) {
            kv.delete(k);
            hashes.delete(k);
            lists.delete(k);
          }
          return keys.length;
        },
        async eval(_script: string, _numKeys: number, key: string, expected: string) {
          if (kv.get(key) === expected) {
            kv.delete(key);
            return 1;
          }
          return 0;
        },
        async hget(key: string, field: string) {
          return hashes.get(key)?.get(field) ?? null;
        },
        async hvals(key: string) {
          return [...(hashes.get(key)?.values() ?? [])];
        },
        async hdel(key: string, field: string) {
          hashes.get(key)?.delete(field);
          return 1;
        },
        async smembers(key: string) {
          return [...(sets.get(key) ?? [])];
        },
        async srem(key: string, val: string) {
          sets.get(key)?.delete(val);
          return 1;
        },
        async lrange(key: string, start: number, stop: number) {
          const arr = lists.get(key) ?? [];
          return stop === -1 ? arr.slice(start) : arr.slice(start, stop + 1);
        },
        pipeline() {
          const ops: Array<() => void> = [];
          const pipe = {
            set(key: string, val: string, mode?: string, ttl?: number) {
              ops.push(() => {
                kv.set(key, val);
                if (mode === 'EX' && ttl !== undefined) ttls.set(key, ttl);
              });
              return pipe;
            },
            del(...keys: string[]) {
              ops.push(() => {
                for (const k of keys) {
                  kv.delete(k);
                  hashes.delete(k);
                  lists.delete(k);
                }
              });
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
              });
              return pipe;
            },
            hdel(key: string, field: string) {
              ops.push(() => hashes.get(key)?.delete(field));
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
              });
              return pipe;
            },
            srem(key: string, val: string) {
              ops.push(() => sets.get(key)?.delete(val));
              return pipe;
            },
            rpush(key: string, val: string) {
              ops.push(() => {
                let l = lists.get(key);
                if (!l) {
                  l = [];
                  lists.set(key, l);
                }
                l.push(val);
              });
              return pipe;
            },
            ltrim(key: string, start: number, _stop: number) {
              ops.push(() => {
                const l = lists.get(key);
                if (l && start < 0 && l.length > -start) {
                  l.splice(0, l.length + start);
                }
              });
              return pipe;
            },
            expire(key: string, ttl: number) {
              ops.push(() => ttls.set(key, ttl));
              return pipe;
            },
            async exec() {
              for (const op of ops) op();
              return [];
            },
          };
          return pipe;
        },
        on(event: string, fn: (ch: string, msg: string) => void) {
          if (event === 'message') {
            const list = pubsubHandlers.get('message') ?? [];
            list.push(fn);
            pubsubHandlers.set('message', list);
          }
          return client;
        },
        async subscribe() {
          return 1;
        },
        async unsubscribe() {
          return 0;
        },
        async publish(channel: string, message: string) {
          for (const fn of pubsubHandlers.get('message') ?? []) {
            fn(channel, message);
          }
          return 1;
        },
        duplicate() {
          return makeMockRedis();
        },
        async quit() {
          return 'OK';
        },
        disconnect() {},
      };
      return client;
    };

    const store = new RedisRoomStateStore({
      redis: makeMockRedis() as unknown as Redis,
    });

    // Lock fencing
    expect(await store.acquireLock('room:create:r1', 'pod-a', 5000)).toBe(true);
    expect(await store.acquireLock('room:create:r1', 'pod-b', 5000)).toBe(false);
    expect(kv.has('meet:lock:room:create:r1')).toBe(true);
    expect(ttls.get('meet:lock:room:create:r1')).toBe(5000);
    await store.releaseLock('room:create:r1', 'pod-b'); // wrong owner cannot release
    expect(kv.has('meet:lock:room:create:r1')).toBe(true);
    await store.releaseLock('room:create:r1', 'pod-a');
    expect(kv.has('meet:lock:room:create:r1')).toBe(false);

    // Room metadata + node index + TTL
    await store.setRoom({
      roomId: 'r1',
      mediaNodeId: 'node-1',
      routerId: 'router-1',
      locked: false,
      closed: false,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(kv.has('meet:room:r1:meta')).toBe(true);
    expect(ttls.get('meet:room:r1:meta')).toBeGreaterThan(0);
    expect(await store.listRoomIdsByMediaNode('node-1')).toEqual(['r1']);

    // Bounded chat list with TTL
    for (let i = 1; i <= 5; i++) {
      await store.appendChatMessage(
        'r1',
        {
          messageId: `m${i}`,
          roomId: 'r1',
          senderPeerId: 'p1',
          senderParticipantId: 'u1',
          senderDisplayName: 'Doc',
          text: `msg ${i}`,
          attachments: [],
          createdAt: i * 1000,
        },
        3,
        600,
      );
    }
    expect(ttls.get('meet:room:r1:chat')).toBe(600);
    const msgs = await store.listChatMessages('r1');
    expect(msgs.map((m) => m.messageId)).toEqual(['m3', 'm4', 'm5']);

    // Pub/Sub fanout on meet:room:{roomId}:events
    const received: unknown[] = [];
    const unsub = await store.subscribeRoom('r1', (env) => received.push(env));
    await store.publishRoomEvent('r1', {
      roomId: 'r1',
      event: 'room.lockChanged',
      data: { locked: true },
    });
    expect(received.length).toBe(1);
    await unsub();
    await store.close();
  });

  test('9. AudioLevel events broadcast media.activeSpeaker to joined peers only, forward speaker.changed to active recorder on transitions, and unsubscribe on close', async () => {
    const media = new MockMediaDriver();
    const recorder = new MockRecorderDriver();

    const server = new MeetingServer({
      podId: 'pod-audio',
      stateStore: new MemoryRoomStateStore(),
      media,
      recorder,
      ice: { getIceServers: async () => [] },
      auth: {
        authorizeJoin: async (ctx: AuthorizeJoinContext): Promise<AuthorizeJoinResult> => {
          if (ctx.token === 'lobby-tok') {
            return {
              lobby: true,
              participant: {
                peerId: 'peer-lobby',
                participantId: 'user-lobby',
                displayName: 'Waiting Guest',
                permissions: ['media:audio'],
              },
            };
          }
          const isHost = ctx.token === 'host-tok';
          return {
            peerId: isHost ? 'peer-host' : 'peer-guest',
            participantId: isHost ? 'user-host' : 'user-guest',
            displayName: isHost ? 'Dr. Host' : 'Guest',
            permissions: isHost ? [...ALL_PERMISSIONS] : ['media:audio', 'media:video'],
          };
        },
      },
      recording: { requireConsentByDefault: false },
    });

    expect(media.audioLevelHandlerCount).toBe(1);

    const httpServer = http.createServer();
    server.attach(httpServer, { path: '/meet-ws' });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `ws://127.0.0.1:${port}/meet-ws`;

    const host = await TestWsClient.connect(url);
    const guest = await TestWsClient.connect(url);
    const lobby = await TestWsClient.connect(url);

    try {
      await host.rpc('session.join', { roomId: 'room-spk', token: 'host-tok' });
      await guest.rpc('session.join', { roomId: 'room-spk', token: 'guest-tok' });
      await lobby.rpc('session.join', { roomId: 'room-spk', token: 'lobby-tok' });

      // Start an active recording without consent prompt
      const recData = await host.rpc<{ recordingId: string; status: string }>('recording.start', {
        requireConsent: false,
      });
      expect(recData.status).toBe('recording');
      const recordingId = recData.recordingId;

      // Emit first speaker volume tick
      const hostEvt1P = host.waitForEvent('media.activeSpeaker');
      const guestEvt1P = guest.waitForEvent('media.activeSpeaker');
      media.simulateAudioLevels({
        roomId: 'room-spk',
        activeSpeakerPeerId: 'peer-host',
        volume: -18,
        levels: { 'peer-host': 0.82, 'peer-guest': 0.25 },
      });

      const [hostEvt1, guestEvt1] = await Promise.all([hostEvt1P, guestEvt1P]);
      expect(hostEvt1.data).toEqual({
        peerId: 'peer-host',
        volume: -18,
        levels: { 'peer-host': 0.82, 'peer-guest': 0.25 },
      });
      expect(guestEvt1.data).toEqual(hostEvt1.data);

      // Same speaker with updated volume level -> broadcasts to clients, does NOT duplicate recorder speaker.changed!
      const hostEvt2P = host.waitForEvent(
        'media.activeSpeaker',
        (d) => (d as { volume?: number }).volume === -24,
      );
      media.simulateAudioLevels({
        roomId: 'room-spk',
        activeSpeakerPeerId: 'peer-host',
        volume: -24,
        levels: { 'peer-host': 0.69 },
      });
      await hostEvt2P;

      // Switch speaker to peer-guest -> forwards new speaker.changed to recorder
      const hostEvt3P = host.waitForEvent(
        'media.activeSpeaker',
        (d) => (d as { peerId?: string | null }).peerId === 'peer-guest',
      );
      media.simulateAudioLevels({
        roomId: 'room-spk',
        activeSpeakerPeerId: 'peer-guest',
        volume: -15,
        levels: { 'peer-guest': 0.89 },
      });
      await hostEvt3P;

      // Silence -> forwards peerId: null to recorder
      const hostEvt4P = host.waitForEvent(
        'media.activeSpeaker',
        (d) => (d as { peerId?: string | null }).peerId === null,
      );
      media.simulateAudioLevels({
        roomId: 'room-spk',
        activeSpeakerPeerId: null,
        levels: {},
      });
      await hostEvt4P;

      // Allow async recorder emitEvent promises to settle
      await new Promise((r) => setTimeout(r, 20));

      // Lobby peer must NEVER receive room activeSpeaker events
      expect(lobby.events.filter((e) => e.event === 'media.activeSpeaker')).toHaveLength(0);

      // Recorder received EXACTLY the 3 activeSpeaker transitions (host -> guest -> null)
      expect(recorder.emittedEvents).toEqual([
        { recordingId, event: { type: 'speaker.changed', peerId: 'peer-host' } },
        { recordingId, event: { type: 'speaker.changed', peerId: 'peer-guest' } },
        { recordingId, event: { type: 'speaker.changed', peerId: null } },
      ]);
    } finally {
      await host.close();
      await guest.close();
      await lobby.close();
      await server.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }

    // Unsubscribed cleanly from media.onAudioLevels on server.close()
    expect(media.audioLevelHandlerCount).toBe(0);
  });

  test('10. Rich chat replyTo (plaintext + encrypted), ephemeral chat.typing with throttle & permission enforcement, and media.setConsumerPriority', async () => {
    const media = new MockMediaDriver();
    const persistedMessages: ChatMessage[] = [];
    const stateStore = new MemoryRoomStateStore();

    const server = new MeetingServer({
      media,
      stateStore,
      encryption: { mode: 'optional' },
      ice: { getIceServers: async () => [] },
      chat: {
        onMessage: async (_roomId, msg) => {
          persistedMessages.push(msg);
        },
      },
      auth: {
        authorizeJoin: async ({ token }): Promise<AuthorizeJoinResult> => {
          if (token === 'doc-tok') {
            return {
              peerId: 'peer-doc',
              participantId: 'user-doc',
              displayName: 'Dr. Ada',
              permissions: [...ALL_PERMISSIONS],
            };
          }
          if (token === 'pat-tok') {
            return {
              peerId: 'peer-pat',
              participantId: 'user-pat',
              displayName: 'Patient Sam',
              permissions: ['media:audio', 'media:video', 'chat:send'],
            };
          }
          if (token === 'readonly-tok') {
            return {
              peerId: 'peer-ro',
              participantId: 'user-ro',
              displayName: 'Observer',
              permissions: ['media:audio'],
            };
          }
          return {
            lobby: true,
            participant: {
              peerId: 'peer-lobby',
              participantId: 'user-lobby',
              displayName: 'Waiting Guest',
              permissions: ['chat:send'],
            },
          };
        },
      },
    });

    const httpServer = http.createServer();
    server.attach(httpServer, { path: '/meet-ws' });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `ws://127.0.0.1:${port}/meet-ws`;

    const doc = await TestWsClient.connect(url);
    const pat = await TestWsClient.connect(url);
    const observer = await TestWsClient.connect(url);
    const lobby = await TestWsClient.connect(url);

    try {
      // Join: doc with ECDH encryption, pat plaintext, observer without chat:send, lobby in waiting room
      const docPair = await generateEcdhKeyPair();
      const docSnap = await doc.rpc<RoomStateSnapshot>('session.join', {
        roomId: 'room-chat-rich',
        token: 'doc-tok',
        clientPublicKey: docPair.publicKeyRaw,
      });
      const docAesKey = await deriveSessionAesKey({
        privateKey: docPair.privateKey,
        peerPublicKeyRaw: docSnap.serverPublicKey!,
        salt: `room-chat-rich:${docSnap.sessionId}`,
      });

      await pat.rpc<RoomStateSnapshot>('session.join', {
        roomId: 'room-chat-rich',
        token: 'pat-tok',
      });
      await observer.rpc<RoomStateSnapshot>('session.join', {
        roomId: 'room-chat-rich',
        token: 'readonly-tok',
      });
      await lobby.rpc<RoomStateSnapshot>('session.join', {
        roomId: 'room-chat-rich',
        token: 'lobby-tok',
      });

      // 1. Plaintext chat.send with replyTo broadcasts & persists replyTo
      const replyPreview = {
        messageId: 'msg-origin-1',
        senderDisplayName: 'Dr. Ada',
        textPreview: 'Take 500mg amoxicillin twice daily',
        attachmentCount: 1,
      };
      const docMsg1P = doc.waitForEvent('chat.message');
      const patRes1 = await pat.rpc<{ message: ChatMessage }>('chat.send', {
        text: 'Will do, thank you!',
        replyTo: replyPreview,
      });
      expect(patRes1.message.replyTo).toEqual(replyPreview);

      const docEvt1 = await docMsg1P;
      const decryptedForDoc = await decryptEnvelope<ChatMessage>({
        key: docAesKey,
        envelope: (docEvt1.data as { envelope: any }).envelope,
        expectedAad: 'room-chat-rich',
      });
      expect(decryptedForDoc.text).toBe('Will do, thank you!');
      expect(decryptedForDoc.replyTo).toEqual(replyPreview);

      // 2. Encrypted chat.send with replyTo inside AES-256-GCM envelope preserves replyTo
      const encryptedReply = {
        messageId: patRes1.message.messageId,
        senderDisplayName: 'Patient Sam',
        textPreview: 'Will do, thank you!',
        attachmentCount: 0,
      };
      const encPayload = await encryptEnvelope({
        key: docAesKey,
        kid: docSnap.encryptionKeyId!,
        payload: {
          text: 'Let me know if any side effects occur.',
          replyTo: encryptedReply,
        },
        aad: 'room-chat-rich',
      });
      const patMsg2P = pat.waitForEvent(
        'chat.message',
        (d) => (d as ChatMessage).senderPeerId === 'peer-doc',
      );
      await doc.rpc('chat.send', { envelope: encPayload });
      const patEvt2 = await patMsg2P;
      expect((patEvt2.data as ChatMessage).replyTo).toEqual(encryptedReply);
      expect((patEvt2.data as ChatMessage).text).toBe('Let me know if any side effects occur.');

      // Both replyTo previews persisted in host DB callback and room history
      expect(persistedMessages).toHaveLength(2);
      expect(persistedMessages[0]!.replyTo).toEqual(replyPreview);
      expect(persistedMessages[1]!.replyTo).toEqual(encryptedReply);

      const historyRes = await pat.rpc<{ messages: ChatMessage[] }>('chat.getHistory', { limit: 10 });
      expect(historyRes.messages).toHaveLength(2);
      expect(historyRes.messages[0]!.replyTo).toEqual(replyPreview);
      expect(historyRes.messages[1]!.replyTo).toEqual(encryptedReply);

      // 3. chat.typing permission enforcement: observer without chat:send is rejected
      const observerErr = await observer.rpcExpectError('chat.typing', { isTyping: true });
      expect(observerErr.code).toBe('FORBIDDEN');

      // Lobby peer is rejected
      const lobbyErr = await lobby.rpcExpectError('chat.typing', { isTyping: true });
      expect(lobbyErr.code).toBe('FORBIDDEN');

      // 4. chat.typing broadcasts to other joined peers (NOT sender, NOT lobby), throttles duplicate spam
      const docTyping1P = doc.waitForEvent('chat.typing');
      const typingRes1 = await pat.rpc<{ ok: true; throttled?: boolean }>('chat.typing', {
        isTyping: true,
      });
      expect(typingRes1).toEqual({ ok: true });

      const docTypingEvt1 = await docTyping1P;
      expect(docTypingEvt1.data).toMatchObject({
        peerId: 'peer-pat',
        participantId: 'user-pat',
        displayName: 'Patient Sam',
        isTyping: true,
      });
      expect(typeof (docTypingEvt1.data as { timestamp: number }).timestamp).toBe('number');

      // Duplicate isTyping: true within 800ms is throttled!
      const typingResDup = await pat.rpc<{ ok: true; throttled?: boolean }>('chat.typing', {
        isTyping: true,
      });
      expect(typingResDup).toEqual({ ok: true, throttled: true });

      // State transition true -> false is NOT throttled and broadcasts immediately
      const docTypingStopP = doc.waitForEvent(
        'chat.typing',
        (d) => (d as { isTyping: boolean }).isTyping === false,
      );
      const typingResStop = await pat.rpc<{ ok: true; throttled?: boolean }>('chat.typing', {
        isTyping: false,
      });
      expect(typingResStop).toEqual({ ok: true });
      await docTypingStopP;

      await new Promise((r) => setTimeout(r, 20));
      // Sender never receives own typing events, lobby never receives typing events
      expect(pat.events.filter((e) => e.event === 'chat.typing')).toHaveLength(0);
      expect(lobby.events.filter((e) => e.event === 'chat.typing')).toHaveLength(0);
      // Doc received exactly 2 typing events (start + stop; duplicate spam suppressed)
      expect(doc.events.filter((e) => e.event === 'chat.typing')).toHaveLength(2);
      // Ephemeral typing is NEVER persisted to history or DB!
      expect(persistedMessages).toHaveLength(2);
      const historyAfterTyping = await pat.rpc<{ messages: ChatMessage[] }>('chat.getHistory', {
        limit: 10,
      });
      expect(historyAfterTyping.messages).toHaveLength(2);

      // 5. media.setConsumerPriority RPC forwards to media driver & enforces ownership
      const sendTr = await doc.rpc<CreatedTransportInfo>('media.createTransport', {
        direction: 'send',
      });
      const { producerId } = await doc.rpc<{ producerId: string }>('media.produce', {
        transportId: sendTr.id,
        kind: 'video',
        source: 'webcam',
        rtpParameters: {},
      });
      const recvTr = await pat.rpc<CreatedTransportInfo>('media.createTransport', {
        direction: 'recv',
      });
      const consumer = await pat.rpc<CreatedConsumerInfo>('media.consume', {
        producerId,
        transportId: recvTr.id,
        rtpCapabilities: {},
      });
      await pat.rpc('media.setConsumerPriority', { consumerId: consumer.id, priority: 200 });
      expect(media.consumerPriorityCalls).toEqual([
        { nodeId: 'media-node-1', consumerId: consumer.id, priority: 200 },
      ]);
      // Another peer cannot adjust pat's consumer priority
      const stealErr = await doc.rpcExpectError('media.setConsumerPriority', {
        consumerId: consumer.id,
        priority: 1,
      });
      expect(stealErr.code).toBe('FORBIDDEN');
    } finally {
      await doc.close();
      await pat.close();
      await observer.close();
      await lobby.close();
      await server.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  test('11. auto-recovers stale room in state store pointing to a dead media worker after restart', async () => {
    const stateStore = new MemoryRoomStateStore();
    await stateStore.setRoom({
      roomId: 'visit-stale-101',
      mediaNodeId: 'media-dead-old',
      routerId: 'router-dead-old',
      locked: false,
      closed: false,
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    });

    const media = new MockMediaDriver();
    const origGetCaps = media.getRouterRtpCapabilities.bind(media);
    media.getRouterRtpCapabilities = (async (params?: { nodeId: string; routerId: string }) => {
      if (params?.nodeId === 'media-dead-old') {
        throw Object.assign(new Error('dead worker'), { code: 'MEDIA_WORKER_TIMEOUT' });
      }
      return origGetCaps();
    }) as typeof media.getRouterRtpCapabilities;

    const server = new MeetingServer({
      media,
      stateStore,
      ice: { getIceServers: async () => [] },
      auth: {
        async authorizeJoin() {
          return {
            participantId: 'doc-1',
            displayName: 'Dr. Recovery',
            role: 'doctor',
            permissions: ['media:audio', 'media:video', 'chat:send'],
          };
        },
      },
    });

    const { server: httpServer, port } = await startHttpServer();
    server.attach(httpServer, { path: '/meet-ws' });
    const ws = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    try {
      const join = await ws.rpc<RoomStateSnapshot>('session.join', {
        roomId: 'visit-stale-101',
        token: 'tok',
      });
      expect(join.status).toBe('joined');

      const caps = await ws.rpc<{ rtpCapabilities: Record<string, unknown> }>(
        'media.getRouterRtpCapabilities',
        {},
      );
      expect(caps.rtpCapabilities).toBeDefined();

      const updatedRoom = await stateStore.getRoom('visit-stale-101');
      expect(updatedRoom?.mediaNodeId).toBe('media-node-1');
      expect(updatedRoom?.routerId).not.toBe('router-dead-old');
    } finally {
      await ws.close();
      await server.close();
      await closeHttpServer(httpServer);
    }
  });

  test('12. auto-prunes stale ghost participants left in Redis after an API pod restart', async () => {
    const stateStore = new MemoryRoomStateStore();
    const media = new MockMediaDriver();
    const oldTs = Date.now() - 180_000; // 3 minutes stale (no heartbeat)

    const created = await media.createRouter({ roomId: 'visit-ghost-room' });
    await stateStore.setRoom({
      roomId: 'visit-ghost-room',
      mediaNodeId: created.nodeId,
      routerId: created.routerId,
      locked: false,
      closed: false,
      createdAt: oldTs,
      updatedAt: oldTs,
    });
    await stateStore.upsertParticipant('visit-ghost-room', {
      peerId: 'peer-ghost-1',
      participantId: 'user-ghost-1',
      displayName: 'Ghost Doctor',
      role: 'doctor',
      permissions: ['media:audio', 'media:video'],
      joinedAt: oldTs,
    });
    await stateStore.setSession({
      sessionId: 'sess-ghost-1',
      roomId: 'visit-ghost-room',
      peerId: 'peer-ghost-1',
      participantId: 'user-ghost-1',
      status: 'joined',
      participant: {
        peerId: 'peer-ghost-1',
        participantId: 'user-ghost-1',
        displayName: 'Ghost Doctor',
        role: 'doctor',
        permissions: ['media:audio', 'media:video'],
        joinedAt: oldTs,
      },
      podId: 'dead-pod-1',
      connectionId: 'dead-conn-1',
      connected: true,
      createdAt: oldTs,
      lastSeenAt: oldTs,
    });
    await stateStore.setProducer({
      producerId: 'prod-ghost-1',
      roomId: 'visit-ghost-room',
      peerId: 'peer-ghost-1',
      transportId: 'tr-ghost-1',
      mediaNodeId: created.nodeId,
      kind: 'video',
      source: 'webcam',
      paused: false,
      createdAt: oldTs,
    });

    const server = new MeetingServer({
      media,
      stateStore,
      ice: { getIceServers: async () => [] },
      auth: {
        async authorizeJoin() {
          return {
            participantId: 'user-live-1',
            displayName: 'Live Patient',
            role: 'patient',
            permissions: ['media:audio', 'media:video', 'chat:send'],
          };
        },
      },
    });

    const { server: httpServer, port } = await startHttpServer();
    server.attach(httpServer, { path: '/meet-ws' });
    const ws = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    try {
      const join = await ws.rpc<RoomStateSnapshot>('session.join', {
        roomId: 'visit-ghost-room',
        token: 'tok',
      });
      // Ghost participant + ghost producer were auto-pruned before snapshot!
      expect(join.participants.map((p) => p.displayName)).toEqual(['Live Patient']);
      expect(join.producers).toHaveLength(0);
      expect(await stateStore.getSession('sess-ghost-1')).toBeNull();
    } finally {
      await ws.close();
      await server.close();
      await closeHttpServer(httpServer);
    }
  });

  test('13. background ghost-participant sweeper removes crashed-pod peers mid-call and broadcasts peer.left', async () => {
    const stateStore = new MemoryRoomStateStore();
    const media = new MockMediaDriver();

    const server = new MeetingServer({
      media,
      stateStore,
      staleParticipantSweepIntervalMs: 30,
      staleSessionThresholdMs: 50,
      ice: { getIceServers: async () => [] },
      auth: {
        async authorizeJoin() {
          return {
            participantId: 'user-doc-live',
            displayName: 'Dr. Live',
            role: 'doctor',
            permissions: ['media:audio', 'media:video', 'chat:send'],
          };
        },
      },
    });

    const { server: httpServer, port } = await startHttpServer();
    server.attach(httpServer, { path: '/meet-ws' });
    const ws = await TestWsClient.connect(`ws://127.0.0.1:${port}/meet-ws`);
    try {
      await ws.rpc<RoomStateSnapshot>('session.join', {
        roomId: 'visit-midcall-sweep',
        token: 'tok',
      });

      // Simulate another peer on a different pod whose pod hard-crashed mid-call
      const staleAt = Date.now() - 2_000;
      await stateStore.upsertParticipant('visit-midcall-sweep', {
        peerId: 'peer-crashed-pod',
        participantId: 'user-crashed',
        displayName: 'Crashed Pod Peer',
        role: 'patient',
        permissions: ['media:audio', 'media:video'],
        joinedAt: staleAt,
      });
      await stateStore.setSession({
        sessionId: 'sess-crashed-pod',
        roomId: 'visit-midcall-sweep',
        peerId: 'peer-crashed-pod',
        participantId: 'user-crashed',
        status: 'joined',
        participant: {
          peerId: 'peer-crashed-pod',
          participantId: 'user-crashed',
          displayName: 'Crashed Pod Peer',
          role: 'patient',
          permissions: ['media:audio', 'media:video'],
          joinedAt: staleAt,
        },
        podId: 'dead-pod-9',
        connectionId: 'dead-conn-9',
        connected: true,
        createdAt: staleAt,
        lastSeenAt: staleAt,
      });

      const leftEvt = await ws.waitForEvent(
        'peer.left',
        (d) => (d as { peerId?: string }).peerId === 'peer-crashed-pod',
        2_000,
      );
      expect(leftEvt.data).toMatchObject({ peerId: 'peer-crashed-pod', reason: 'timeout' });
      expect((await stateStore.listParticipants('visit-midcall-sweep')).map((p) => p.peerId)).not.toContain(
        'peer-crashed-pod',
      );
      expect(await stateStore.getSession('sess-crashed-pod')).toBeNull();
    } finally {
      await ws.close();
      await server.close();
      await closeHttpServer(httpServer);
    }
  });

  test('14. MS-06: failed recording artifact (compose_failed) resolves roomId cross-pod, broadcasts recording.statusChanged with error, and invokes events.onRecordingFailed', async () => {
    const sharedStore = new MemoryRoomStateStore();
    const media = new MockMediaDriver();
    const recorderPodA = new MockRecorderDriver();
    const recorderPodB = new MockRecorderDriver();

    const failedEventsPodA: Array<RecordingArtifact & { error: string }> = [];
    const failedEventsPodB: Array<RecordingArtifact & { error: string }> = [];

    const podA = new MeetingServer({
      podId: 'pod-a',
      stateStore: sharedStore,
      media,
      recorder: recorderPodA,
      auth: createTokenAuthorizer(),
      ice: ICE_CONFIG,
      events: {
        onRecordingFailed: (artifact) => {
          failedEventsPodA.push(artifact);
        },
      },
    });
    const podB = new MeetingServer({
      podId: 'pod-b',
      stateStore: sharedStore,
      media,
      recorder: recorderPodB,
      auth: createTokenAuthorizer(),
      ice: ICE_CONFIG,
      events: {
        onRecordingFailed: (artifact) => {
          failedEventsPodB.push(artifact);
        },
      },
    });

    const { server: httpA, port: portA } = await startHttpServer();
    podA.attach(httpA, { path: '/meet-ws' });
    cleanups.push(async () => {
      await podA.close();
      await podB.close();
      await closeHttpServer(httpA);
    });

    const doctorWs = await TestWsClient.connect(`ws://127.0.0.1:${portA}/meet-ws`);
    cleanups.push(() => doctorWs.close());

    await doctorWs.rpc<RoomStateSnapshot>('session.join', {
      roomId: 'rec-fail-room',
      token: 'tok_doctor',
    });

    const started = await doctorWs.rpc<{ recordingId: string; status: string }>('recording.start', {
      requireConsent: false,
    });
    expect(started.status).toBe('recording');
    expect(await sharedStore.getRecordingRoomId(started.recordingId)).toBe('rec-fail-room');

    // Simulate compose_failed arriving on Pod B (different pod than the one that started recording!)
    // with roomId='unknown' (as if mediasoup-recorder omitted roomId/prefix in Redis)
    const statusEvtPromise = doctorWs.waitForEvent(
      'recording.statusChanged',
      (d) => (d as { status?: string }).status === 'failed',
      2_000,
    );

    recorderPodB.emitArtifact({
      recordingId: started.recordingId,
      roomId: 'unknown',
      status: 'failed',
      prefix: '',
      artifacts: [],
      failReason: 'compose_failed',
      startedAt: Date.now() - 5_000,
      completedAt: Date.now(),
    });

    const statusEvt = await statusEvtPromise;
    expect(statusEvt.data).toMatchObject({
      roomId: 'rec-fail-room',
      recordingId: started.recordingId,
      status: 'failed',
      failReason: 'compose_failed',
      error: 'compose_failed',
    });

    // Wait a tick for async callback dispatch
    await new Promise((r) => setTimeout(r, 20));
    expect(failedEventsPodA).toHaveLength(0);
    expect(failedEventsPodB).toHaveLength(1);
    expect(failedEventsPodB[0]).toMatchObject({
      roomId: 'rec-fail-room',
      recordingId: started.recordingId,
      status: 'failed',
      failReason: 'compose_failed',
      error: 'compose_failed',
    });

    const storedRec = await sharedStore.getRecording('rec-fail-room');
    expect(storedRec?.status).toBe('failed');
  });
});
