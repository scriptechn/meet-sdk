import { describe, expect, test } from 'bun:test';
import type {
  ClientAction,
  ParticipantSnapshot,
  RoomStateSnapshot,
  ServerEventName,
} from '@scriptechn/meet-protocol';
import {
  DEFAULT_MAX_CHAT_MESSAGES,
  MeetClient,
  MeetStateStore,
  type MediaConsumerLike,
  type MediaDeviceLike,
  type MediaEngineAdapter,
  type MediaProducerLike,
  type MediaStreamLike,
  type MediaTrackLike,
  type MediaTransportLike,
  type SignalingConnectionState,
  type SignalingEventHandler,
  type SignalingStateHandler,
  type SignalingTransport,
  type TransportOptions,
} from '../src/index.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class FakeTrack implements MediaTrackLike {
  readonly id: string;
  readonly kind: string;
  enabled = true;
  onended: ((ev: unknown) => void) | null = null;
  constructor(kind: 'audio' | 'video', id: string) {
    this.kind = kind;
    this.id = id;
  }
  stop(): void {}
}

class FakeStream implements MediaStreamLike {
  readonly id: string;
  private readonly tracks: MediaTrackLike[];
  constructor(tracks: MediaTrackLike[]) {
    this.id = `stream_${Math.random().toString(36).slice(2, 8)}`;
    this.tracks = [...tracks];
  }
  getTracks(): MediaTrackLike[] {
    return [...this.tracks];
  }
  getAudioTracks(): MediaTrackLike[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks(): MediaTrackLike[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}

class FakeConsumer implements MediaConsumerLike {
  readonly id: string;
  readonly producerId: string;
  readonly kind: 'audio' | 'video';
  readonly track: MediaTrackLike;
  readonly appData: Record<string, unknown>;
  closed = false;
  paused = false;
  constructor(opts: { id: string; producerId: string; kind: 'audio' | 'video'; appData?: Record<string, unknown> }) {
    this.id = opts.id;
    this.producerId = opts.producerId;
    this.kind = opts.kind;
    this.track = new FakeTrack(opts.kind, `track_${opts.id}`);
    this.appData = opts.appData ?? {};
  }
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }
  close(): void {
    this.closed = true;
  }
  on(): this {
    return this;
  }
}

class FakeTransport implements MediaTransportLike {
  readonly id: string;
  readonly direction: 'send' | 'recv';
  closed = false;
  connectionState: 'new' | 'connecting' | 'connected' | 'failed' | 'disconnected' | 'closed' = 'connected';
  readonly consumed: FakeConsumer[] = [];
  constructor(direction: 'send' | 'recv', options: TransportOptions) {
    this.direction = direction;
    this.id = options.id;
  }
  on(): this {
    return this;
  }
  async restartIce(): Promise<void> {}
  async updateIceServers(): Promise<void> {}
  async produce(): Promise<MediaProducerLike> {
    throw new Error('Unused in perf test');
  }
  async consume(options: Record<string, unknown>): Promise<MediaConsumerLike> {
    const consumer = new FakeConsumer({
      id: String(options.id),
      producerId: String(options.producerId),
      kind: options.kind as 'audio' | 'video',
      appData: options.appData as Record<string, unknown>,
    });
    this.consumed.push(consumer);
    return consumer;
  }
  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

function createMockMedia(): {
  adapter: MediaEngineAdapter;
  recvTransports: FakeTransport[];
} {
  const recvTransports: FakeTransport[] = [];
  const adapter: MediaEngineAdapter = {
    createDevice(): MediaDeviceLike {
      return {
        handlerName: 'MockPerf',
        loaded: true,
        canProduce: () => true,
        rtpCapabilities: {
          codecs: [
            { kind: 'video', mimeType: 'video/VP8', preferredPayloadType: 96, clockRate: 90000 },
            { kind: 'audio', mimeType: 'audio/opus', preferredPayloadType: 111, clockRate: 48000, channels: 2 },
          ],
        },
        async load() {},
        createSendTransport(opts) {
          return new FakeTransport('send', opts);
        },
        createRecvTransport(opts) {
          const tr = new FakeTransport('recv', opts);
          recvTransports.push(tr);
          return tr;
        },
      };
    },
    async getUserMedia() {
      return new FakeStream([]);
    },
    createMediaStream(tracks) {
      return new FakeStream(tracks);
    },
  };
  return { adapter, recvTransports };
}

class PerfSignalingTransport implements SignalingTransport {
  private _state: SignalingConnectionState = 'disconnected';
  readonly requests: Array<{ action: string; data: unknown }> = [];
  private readonly responders = new Map<string, (data: any) => unknown | Promise<unknown>>();
  private readonly eventHandlers = new Set<SignalingEventHandler>();
  private readonly stateHandlers = new Set<SignalingStateHandler>();

  get state(): SignalingConnectionState {
    return this._state;
  }

  onRequest(action: string, fn: (data: any) => unknown | Promise<unknown>): void {
    this.responders.set(action, fn);
  }

  emitEvent(event: ServerEventName, data: unknown): void {
    for (const h of [...this.eventHandlers]) {
      h(event, data);
    }
  }

  async connect(): Promise<void> {
    this._state = 'connected';
    for (const h of [...this.stateHandlers]) h('connected');
  }

  async request<T = unknown>(action: ClientAction, data: unknown = {}): Promise<T> {
    this.requests.push({ action, data });
    const handler = this.responders.get(action);
    return (handler ? await handler(data) : {}) as T;
  }

  onEvent(handler: SignalingEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onStateChange(handler: SignalingStateHandler): () => void {
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }

  close(): void {
    this._state = 'closed';
    for (const h of [...this.stateHandlers]) h('closed');
  }
}

const ME: ParticipantSnapshot = {
  peerId: 'peer-me',
  participantId: 'user-me',
  displayName: 'Dr. Ada',
  role: 'doctor',
  permissions: ['media:audio', 'media:video', 'chat:send'],
  joinedAt: 1700000000000,
};

const REMOTE: ParticipantSnapshot = {
  peerId: 'peer-remote',
  participantId: 'user-remote',
  displayName: 'Patient Sam',
  role: 'patient',
  permissions: ['media:audio', 'media:video', 'chat:send'],
  joinedAt: 1700000001000,
};

function makeJoinSnapshot(producers: RoomStateSnapshot['producers'] = []): RoomStateSnapshot {
  return {
    roomId: 'room-perf',
    sessionId: 'sess-perf',
    peerId: ME.peerId,
    status: 'joined',
    locked: false,
    me: ME,
    participants: [ME, REMOTE],
    lobbyPeers: [],
    producers,
    iceServers: [],
    recording: { status: 'idle' },
  };
}

function wireBasicHandlers(transport: PerfSignalingTransport, snapshot: RoomStateSnapshot): void {
  let trSeq = 0;
  let consSeq = 0;
  transport.onRequest('session.join', () => snapshot);
  transport.onRequest('media.getRouterRtpCapabilities', () => ({
    rtpCapabilities: { codecs: [{ mimeType: 'video/VP8' }] },
  }));
  transport.onRequest('media.createTransport', (d) => ({
    id: `${d.direction}_tr_${++trSeq}`,
    iceParameters: { usernameFragment: 'u', password: 'p' },
    iceCandidates: [],
    dtlsParameters: { fingerprints: [] },
  }));
  transport.onRequest('media.consume', (d) => ({
    id: `cons_${++consSeq}`,
    producerId: d.producerId,
    kind: String(d.producerId).includes('audio') ? 'audio' : 'video',
    rtpParameters: { codecs: [] },
    type: 'simulcast',
    producerPaused: false,
  }));
}

describe('client-core bandwidth, memory & leak performance', () => {
  test('offscreen video tile pauses consumer (0 kbps) and visible:true resumes + restores spatial layer', async () => {
    const transport = new PerfSignalingTransport();
    const { adapter, recvTransports } = createMockMedia();
    wireBasicHandlers(
      transport,
      makeJoinSnapshot([
        {
          producerId: 'remote_video_1',
          peerId: REMOTE.peerId,
          kind: 'video',
          source: 'webcam',
          paused: false,
        },
        {
          producerId: 'remote_audio_1',
          peerId: REMOTE.peerId,
          kind: 'audio',
          source: 'mic',
          paused: false,
        },
      ]),
    );

    const client = new MeetClient({
      transport,
      mediaAdapter: adapter,
      heartbeatIntervalMs: 0,
      viewportLayerDebounceMs: 25,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-perf', token: 'tok' });
    const streams = Object.values(client.getSnapshot().remoteStreams);
    const videoStream = streams.find((s) => s.kind === 'video')!;
    const audioStream = streams.find((s) => s.kind === 'audio')!;
    const fakeVideoConsumer = recvTransports[0]!.consumed.find((c) => c.id === videoStream.consumerId)!;

    // 1. Visible at 800x600 -> spatial layer 2
    client.setTileViewport(videoStream.consumerId, { width: 800, height: 600, visible: true });
    await sleep(45);
    expect(
      transport.requests.filter((r) => r.action === 'media.setConsumerPreferredLayers'),
    ).toEqual([
      {
        action: 'media.setConsumerPreferredLayers',
        data: { consumerId: videoStream.consumerId, spatialLayer: 2 },
      },
    ]);

    // 2. Scroll offscreen (visible: false) -> debounced media.pauseConsumer + local pause (0 kbps!)
    client.setTileViewport(videoStream.consumerId, { width: 800, height: 600, visible: false });
    // Audio consumer must never be viewport-paused
    client.setTileViewport(audioStream.consumerId, { width: 0, height: 0, visible: false });
    await sleep(45);

    const pauseCalls = transport.requests.filter((r) => r.action === 'media.pauseConsumer');
    expect(pauseCalls).toEqual([
      { action: 'media.pauseConsumer', data: { consumerId: videoStream.consumerId } },
    ]);
    expect(fakeVideoConsumer.paused).toBe(true);
    expect(client.getSnapshot().remoteStreams[videoStream.consumerId]!.paused).toBe(true);

    // 3. Redundant visible:false does NOT spam pauseConsumer
    client.setTileViewport(videoStream.consumerId, { width: 0, height: 0, visible: false });
    await sleep(45);
    expect(transport.requests.filter((r) => r.action === 'media.pauseConsumer').length).toBe(1);

    // 4. Scroll back onscreen (visible: true, 720x480) -> media.resumeConsumer + restore spatial layer 2
    const resumeCallsBefore = transport.requests.filter(
      (r) => r.action === 'media.resumeConsumer',
    ).length;
    client.setTileViewport(videoStream.consumerId, { width: 720, height: 480, visible: true });
    await sleep(45);

    const resumeCallsAfter = transport.requests.filter((r) => r.action === 'media.resumeConsumer');
    expect(resumeCallsAfter.length).toBe(resumeCallsBefore + 1);
    expect(resumeCallsAfter[resumeCallsAfter.length - 1]!.data).toEqual({
      consumerId: videoStream.consumerId,
    });
    expect(fakeVideoConsumer.paused).toBe(false);
    expect(client.getSnapshot().remoteStreams[videoStream.consumerId]!.paused).toBe(false);

    const layerCalls = transport.requests.filter(
      (r) => r.action === 'media.setConsumerPreferredLayers',
    );
    expect(layerCalls[layerCalls.length - 1]!.data).toEqual({
      consumerId: videoStream.consumerId,
      spatialLayer: 2,
    });

    await client.destroy();
  });

  test('orphan consumer leak prevention fires best-effort media.closeConsumer if peer leaves, recvTransport closes, or client destroys mid-consume', async () => {
    const transport = new PerfSignalingTransport();
    const { adapter, recvTransports } = createMockMedia();
    wireBasicHandlers(transport, makeJoinSnapshot([]));

    let resolveConsume1!: (info: any) => void;
    let resolveConsume2!: (info: any) => void;
    let resolveConsume3!: (info: any) => void;
    let consumeCall = 0;

    transport.onRequest('media.consume', (d) => {
      consumeCall += 1;
      return new Promise((resolve) => {
        const entry = {
          id: `orphan_cons_${consumeCall}`,
          producerId: d.producerId,
          kind: 'video',
          rtpParameters: { codecs: [] },
          type: 'simulcast',
          producerPaused: false,
        };
        if (consumeCall === 1) {
          resolveConsume1 = () => resolve(entry);
        } else if (consumeCall === 2) {
          resolveConsume2 = () => resolve(entry);
        } else {
          resolveConsume3 = () => resolve(entry);
        }
      });
    });

    const client = new MeetClient({
      transport,
      mediaAdapter: adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-perf', token: 'tok' });

    // Case A: Peer leaves while media.consume is in flight
    transport.emitEvent('media.newProducer', {
      producerId: 'prod_peer_leaves',
      peerId: REMOTE.peerId,
      kind: 'video',
      source: 'webcam',
      paused: false,
    });
    await sleep(5);
    transport.emitEvent('peer.left', { peerId: REMOTE.peerId });
    resolveConsume1(undefined);
    await sleep(10);

    expect(
      transport.requests.some(
        (r) =>
          r.action === 'media.closeConsumer' &&
          (r.data as { consumerId: string }).consumerId === 'orphan_cons_1',
      ),
    ).toBe(true);
    expect(Object.keys(client.getSnapshot().remoteStreams).length).toBe(0);

    // Case B: recvTransport closes while media.consume is in flight
    transport.emitEvent('peer.joined', { peer: REMOTE });
    transport.emitEvent('media.newProducer', {
      producerId: 'prod_tr_closes',
      peerId: REMOTE.peerId,
      kind: 'video',
      source: 'webcam',
      paused: false,
    });
    await sleep(5);
    recvTransports[0]!.close();
    resolveConsume2(undefined);
    await sleep(10);

    expect(
      transport.requests.some(
        (r) =>
          r.action === 'media.closeConsumer' &&
          (r.data as { consumerId: string }).consumerId === 'orphan_cons_2',
      ),
    ).toBe(true);
    expect(Object.keys(client.getSnapshot().remoteStreams).length).toBe(0);

    await client.destroy();

    // Case C: client.destroy() called while media.consume is in flight
    const transport3 = new PerfSignalingTransport();
    const { adapter: adapter3 } = createMockMedia();
    wireBasicHandlers(transport3, makeJoinSnapshot([]));
    transport3.onRequest('media.consume', (d) => {
      return new Promise((resolve) => {
        resolveConsume3 = () =>
          resolve({
            id: 'orphan_cons_3',
            producerId: d.producerId,
            kind: 'video',
            rtpParameters: { codecs: [] },
            type: 'simulcast',
            producerPaused: false,
          });
      });
    });
    const client3 = new MeetClient({
      transport: transport3,
      mediaAdapter: adapter3,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });
    await client3.join({ roomId: 'room-perf', token: 'tok' });
    transport3.emitEvent('media.newProducer', {
      producerId: 'prod_client_destroys',
      peerId: REMOTE.peerId,
      kind: 'video',
      source: 'webcam',
      paused: false,
    });
    await sleep(5);
    await client3.destroy();
    resolveConsume3(undefined);
    await sleep(10);

    expect(
      transport3.requests.some(
        (r) =>
          r.action === 'media.closeConsumer' &&
          (r.data as { consumerId: string }).consumerId === 'orphan_cons_3',
      ),
    ).toBe(true);
  });

  test('500-message ring cap + 1,000 rapid score updates complete in < 50ms with stable unaffected slice references', async () => {
    const transport = new PerfSignalingTransport();
    const { adapter } = createMockMedia();
    wireBasicHandlers(transport, makeJoinSnapshot([]));

    const client = new MeetClient({
      transport,
      mediaAdapter: adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    expect(DEFAULT_MAX_CHAT_MESSAGES).toBe(500);
    await client.join({ roomId: 'room-perf', token: 'tok' });

    // Append 750 chat messages -> verify ring buffer caps strictly at 500 newest messages
    const baseTime = 1700000000000;
    const chatStart = performance.now();
    for (let i = 0; i < 750; i += 1) {
      transport.emitEvent('chat.message', {
        messageId: `msg_${i}`,
        roomId: 'room-perf',
        senderPeerId: REMOTE.peerId,
        senderParticipantId: REMOTE.participantId,
        senderDisplayName: REMOTE.displayName,
        text: `Message #${i}`,
        attachments: [],
        createdAt: baseTime + i,
      });
    }
    // Wait a microtask tick for async chat.message event handlers
    await sleep(15);
    const chatElapsedMs = performance.now() - chatStart;

    const afterChat = client.getSnapshot();
    expect(afterChat.messages.length).toBe(500);
    expect(afterChat.messages[0]!.messageId).toBe('msg_250');
    expect(afterChat.messages[499]!.messageId).toBe('msg_749');

    // Capture unaffected slice references before 1,000 rapid score updates
    const participantsRef = afterChat.participants;
    const remoteStreamsRef = afterChat.remoteStreams;
    const remoteStreamsByPeerRef = afterChat.remoteStreamsByPeer;
    const messagesRef = afterChat.messages;
    const uploadsRef = afterChat.uploads;
    const recordingRef = afterChat.recording;
    const localTracksRef = afterChat.localTracks;
    const localStreamsRef = afterChat.localStreams;

    const scoreStart = performance.now();
    for (let i = 0; i < 1000; i += 1) {
      transport.emitEvent('media.consumerScore', {
        consumerId: `cons_${i % 10}`,
        peerId: REMOTE.peerId,
        score: (i % 10) + 1,
      });
    }
    const scoreElapsedMs = performance.now() - scoreStart;

    // 1,000 rapid score updates MUST complete well under 50ms
    expect(scoreElapsedMs).toBeLessThan(50);

    const afterScores = client.getSnapshot();
    expect(Object.keys(afterScores.consumerScores).length).toBe(10);

    // Every unaffected slice MUST retain its exact referential identity!
    expect(afterScores.participants).toBe(participantsRef);
    expect(afterScores.remoteStreams).toBe(remoteStreamsRef);
    expect(afterScores.remoteStreamsByPeer).toBe(remoteStreamsByPeerRef);
    expect(afterScores.messages).toBe(messagesRef);
    expect(afterScores.uploads).toBe(uploadsRef);
    expect(afterScores.recording).toBe(recordingRef);
    expect(afterScores.localTracks).toBe(localTracksRef);
    expect(afterScores.localStreams).toBe(localStreamsRef);

    // Fast MeetStateStore short-circuiting: returning prev or no-op patch triggers 0 notifications
    const store = new MeetStateStore();
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });
    store.setState((prev) => prev);
    store.setState({ locked: false, micMuted: true });
    expect(notifications).toBe(0);
    store.setState({ locked: true });
    expect(notifications).toBe(1);

    // Also verify custom maxMessages cap works
    const smallTransport = new PerfSignalingTransport();
    const { adapter: smallAdapter } = createMockMedia();
    wireBasicHandlers(smallTransport, makeJoinSnapshot([]));
    const smallClient = new MeetClient({
      transport: smallTransport,
      mediaAdapter: smallAdapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      maxMessages: 25,
    });
    await smallClient.join({ roomId: 'room-perf', token: 'tok' });
    for (let i = 0; i < 60; i += 1) {
      smallTransport.emitEvent('chat.message', {
        messageId: `sm_${i}`,
        roomId: 'room-perf',
        senderPeerId: REMOTE.peerId,
        senderParticipantId: REMOTE.participantId,
        senderDisplayName: REMOTE.displayName,
        text: `Small #${i}`,
        attachments: [],
        createdAt: baseTime + i,
      });
    }
    await sleep(10);
    expect(smallClient.getSnapshot().messages.length).toBe(25);
    expect(smallClient.getSnapshot().messages[0]!.messageId).toBe('sm_35');
    expect(smallClient.getSnapshot().messages[24]!.messageId).toBe('sm_59');

    // Keep benchmark timing visible in test output check
    expect(chatElapsedMs).toBeGreaterThanOrEqual(0);

    await smallClient.destroy();
    await client.destroy();
  });

  test('audioLevels updates bail out with 0 notifications on identical payloads, clear departed peers, and reset on leave/reset', async () => {
    const transport = new PerfSignalingTransport();
    const { adapter } = createMockMedia();
    wireBasicHandlers(transport, makeJoinSnapshot([]));

    const client = new MeetClient({
      transport,
      mediaAdapter: adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-audio', token: 'tok' });
    expect(client.getSnapshot().audioLevels).toEqual({});

    let notifications = 0;
    const unsub = client.subscribe(() => {
      notifications += 1;
    });

    // Repeated empty silence on initial empty state -> ZERO store notifications!
    transport.emitEvent('media.activeSpeaker', { peerId: null, levels: {} });
    transport.emitEvent('media.activeSpeaker', { peerId: null, levels: {} });
    expect(notifications).toBe(0);

    // Speaking update -> 1 notification
    transport.emitEvent('media.activeSpeaker', {
      peerId: REMOTE.peerId,
      volume: -20,
      levels: { [REMOTE.peerId]: 0.78, [ME.peerId]: 0.2 },
    });
    expect(notifications).toBe(1);
    expect(client.getSnapshot().activeSpeakerPeerId).toBe(REMOTE.peerId);
    expect(client.getSnapshot().audioLevels).toEqual({
      [REMOTE.peerId]: 0.78,
      [ME.peerId]: 0.2,
    });

    // Identical audioLevels + activeSpeaker payload -> ZERO store notifications!
    transport.emitEvent('media.activeSpeaker', {
      peerId: REMOTE.peerId,
      volume: -20,
      levels: { [REMOTE.peerId]: 0.78, [ME.peerId]: 0.2 },
    });
    expect(notifications).toBe(1);

    // peer.left clears departed peer's audioLevel and activeSpeakerPeerId
    transport.emitEvent('peer.left', { peerId: REMOTE.peerId });
    expect(client.getSnapshot().activeSpeakerPeerId).toBeNull();
    expect(client.getSnapshot().audioLevels).toEqual({ [ME.peerId]: 0.2 });

    // leave() resets audioLevels to {}
    await client.leave();
    expect(client.getSnapshot().audioLevels).toEqual({});
    expect(client.getSnapshot().activeSpeakerPeerId).toBeNull();

    // store.reset() resets audioLevels to {}
    client.store.setState({ audioLevels: { [ME.peerId]: 0.9 } });
    client.store.reset();
    expect(client.getSnapshot().audioLevels).toEqual({});

    unsub();
    await client.destroy();
  });
});
