import { describe, expect, test } from 'bun:test';
import {
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  type ClientAction,
  type IceServer,
  type ParticipantSnapshot,
  type RoomStateSnapshot,
  type ServerEventName,
} from '@scriptechn/meet-protocol';
import {
  DEFAULT_SIMULCAST_ENCODINGS,
  MeetClient,
  SignalingError,
  UploadCancelledError,
  WebSocketSignalingTransport,
  computePreferredSpatialLayer,
  computeReconnectDelayMs,
  normalizeSignalingUrl,
  unwrapIceParameters,
  type FileUploadTransportParams,
  type IceParameters,
  type MediaConsumerLike,
  type MediaDeviceLike,
  type MediaEngineAdapter,
  type MediaProducerLike,
  type MediaStreamLike,
  type MediaTrackLike,
  type MediaTransportLike,
  type PluginMessageEvent,
  type SignalingConnectionState,
  type SignalingEventHandler,
  type SignalingStateHandler,
  type SignalingTransport,
  type TransportOptions,
  type WebSocketLike,
} from '../src/index.js';

// --- Test Helpers & Mocks ---

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class FakeTrack implements MediaTrackLike {
  readonly id: string;
  readonly kind: string;
  enabled = true;
  stopped = false;
  onended: ((ev: unknown) => void) | null = null;

  constructor(kind: 'audio' | 'video', id?: string) {
    this.kind = kind;
    this.id = id ?? `track_${kind}_${Math.random().toString(36).slice(2, 7)}`;
  }

  stop(): void {
    this.stopped = true;
  }

  triggerEnded(): void {
    this.onended?.({});
  }
}

class FakeStream implements MediaStreamLike {
  readonly id: string;
  private tracks: MediaTrackLike[];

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

class FakeProducer implements MediaProducerLike {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readonly track: MediaTrackLike | null;
  readonly appData: Record<string, unknown>;
  readonly produceOptions: Record<string, unknown>;
  closed = false;
  paused = false;
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(
    id: string,
    kind: 'audio' | 'video',
    track: MediaTrackLike | null,
    produceOptions: Record<string, unknown>,
  ) {
    this.id = id;
    this.kind = kind;
    this.track = track;
    this.appData = (produceOptions.appData as Record<string, unknown>) ?? {};
    this.produceOptions = produceOptions;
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
  on(event: string, listener: (...args: unknown[]) => void): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) {
      fn(...args);
    }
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
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(options: {
    id: string;
    producerId: string;
    kind: 'audio' | 'video';
    appData?: Record<string, unknown>;
  }) {
    this.id = options.id;
    this.producerId = options.producerId;
    this.kind = options.kind;
    this.track = new FakeTrack(options.kind, `remote_${options.id}`);
    this.appData = options.appData ?? {};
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
  on(event: string, listener: (...args: unknown[]) => void): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }
}

class FakeTransport implements MediaTransportLike {
  readonly id: string;
  readonly direction: 'send' | 'recv';
  readonly createdWithOptions: TransportOptions;
  closed = false;
  connectionState: 'new' | 'connecting' | 'connected' | 'failed' | 'disconnected' | 'closed' = 'new';
  readonly restartIceCalls: Array<{ iceParameters: IceParameters }> = [];
  readonly updatedIceServers: RTCIceServer[][] = [];
  readonly produced: FakeProducer[] = [];
  readonly consumed: FakeConsumer[] = [];
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  private produceSeq = 0;

  constructor(direction: 'send' | 'recv', options: TransportOptions) {
    this.id = options.id;
    this.direction = direction;
    this.createdWithOptions = options;
  }

  on(event: string, listener: (...args: any[]) => void): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  emitConnectionState(state: FakeTransport['connectionState']): void {
    this.connectionState = state;
    for (const fn of this.listeners.get('connectionstatechange') ?? []) {
      fn(state);
    }
  }

  async restartIce(params: { iceParameters: IceParameters }): Promise<void> {
    this.restartIceCalls.push(params);
  }

  async updateIceServers(params?: { iceServers?: RTCIceServer[] }): Promise<void> {
    if (params?.iceServers) {
      this.updatedIceServers.push(params.iceServers);
    }
  }

  async produce(options: Record<string, unknown> = {}): Promise<MediaProducerLike> {
    const track = options.track as MediaTrackLike;
    const kind = track.kind === 'audio' ? 'audio' : 'video';
    const appData = (options.appData as Record<string, unknown>) ?? {};

    let serverId = `local_prod_${++this.produceSeq}`;
    const produceListeners = [...(this.listeners.get('produce') ?? [])];
    if (produceListeners.length > 0) {
      serverId = await new Promise<string>((resolve, reject) => {
        produceListeners[0]!(
          { kind, rtpParameters: { codecs: [] }, appData },
          ({ id }: { id: string }) => resolve(id),
          (err: Error) => reject(err),
        );
      });
    }

    const producer = new FakeProducer(serverId, kind, track, options);
    this.produced.push(producer);
    return producer;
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

class MockMediaHarness {
  readonly devices: FakeDevice[] = [];
  readonly sendTransports: FakeTransport[] = [];
  readonly recvTransports: FakeTransport[] = [];
  readonly createdStreams: FakeStream[] = [];
  readonly createdTracks: FakeTrack[] = [];
  noiseSuppressionHistory: boolean[] = [];
  private networkListeners = new Set<() => void>();

  readonly adapter: MediaEngineAdapter = {
    createDevice: () => {
      const device = new FakeDevice(this);
      this.devices.push(device);
      return device;
    },
    getUserMedia: async (constraints) => {
      const tracks: MediaTrackLike[] = [];
      if (constraints.audio) {
        const t = new FakeTrack('audio');
        this.createdTracks.push(t);
        tracks.push(t);
      }
      if (constraints.video) {
        const t = new FakeTrack('video');
        this.createdTracks.push(t);
        tracks.push(t);
      }
      return new FakeStream(tracks);
    },
    getDisplayMedia: async () => {
      const t = new FakeTrack('video', 'screen_track');
      this.createdTracks.push(t);
      return new FakeStream([t]);
    },
    createMediaStream: (tracks) => {
      const s = new FakeStream(tracks);
      this.createdStreams.push(s);
      return s;
    },
    observeNetworkChange: (cb) => {
      this.networkListeners.add(cb);
      return () => {
        this.networkListeners.delete(cb);
      };
    },
    setNoiseSuppression: async (enabled) => {
      this.noiseSuppressionHistory.push(enabled);
    },
  };

  triggerNetworkChange(): void {
    for (const cb of [...this.networkListeners]) {
      cb();
    }
  }

  get activeNetworkObserverCount(): number {
    return this.networkListeners.size;
  }
}

class FakeDevice implements MediaDeviceLike {
  loaded = false;
  handlerName = 'Chrome111';
  rtpCapabilities = {
    codecs: [{ mimeType: 'video/VP8', kind: 'video' as const, clockRate: 90000, preferredPayloadType: 96 }],
  };

  constructor(private readonly harness: MockMediaHarness) {}

  async load(): Promise<void> {
    this.loaded = true;
  }

  canProduce(): boolean {
    return true;
  }

  createSendTransport(options: TransportOptions): MediaTransportLike {
    const t = new FakeTransport('send', options);
    this.harness.sendTransports.push(t);
    return t;
  }

  createRecvTransport(options: TransportOptions): MediaTransportLike {
    const t = new FakeTransport('recv', options);
    this.harness.recvTransports.push(t);
    return t;
  }
}

class MockSignalingTransport implements SignalingTransport {
  private _state: SignalingConnectionState = 'disconnected';
  private readonly eventHandlers = new Set<SignalingEventHandler>();
  private readonly stateHandlers = new Set<SignalingStateHandler>();
  readonly requests: Array<{ action: ClientAction; data: unknown }> = [];
  private readonly responders = new Map<ClientAction, (data: any) => unknown | Promise<unknown>>();

  get state(): SignalingConnectionState {
    return this._state;
  }

  onRequest(action: ClientAction, fn: (data: any) => unknown | Promise<unknown>): void {
    this.responders.set(action, fn);
  }

  setState(next: SignalingConnectionState): void {
    this._state = next;
    for (const h of [...this.stateHandlers]) {
      h(next);
    }
  }

  emitEvent(event: ServerEventName, data: unknown): void {
    for (const h of [...this.eventHandlers]) {
      h(event, data);
    }
  }

  async connect(): Promise<void> {
    this.setState('connected');
  }

  async request<T = unknown>(action: ClientAction, data: unknown = {}): Promise<T> {
    this.requests.push({ action, data });
    const handler = this.responders.get(action);
    if (!handler) {
      return {} as T;
    }
    return (await handler(data)) as T;
  }

  onEvent(handler: SignalingEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  onStateChange(handler: SignalingStateHandler): () => void {
    this.stateHandlers.add(handler);
    return () => {
      this.stateHandlers.delete(handler);
    };
  }

  close(): void {
    this.setState('closed');
  }
}

const SAMPLE_ICE_SERVERS: IceServer[] = [
  { urls: 'stun:stun.example.org:3478' },
  {
    urls: ['turn:turn.example.org:3478?transport=udp', 'turns:turn.example.org:5349?transport=tcp'],
    username: 'meet-turn-user',
    credential: 'meet-turn-secret',
  },
];

const ME_PARTICIPANT: ParticipantSnapshot = {
  peerId: 'peer-me',
  participantId: 'user-dr-1',
  displayName: 'Dr. Ada',
  role: 'doctor',
  permissions: [
    'media:audio',
    'media:video',
    'media:screen',
    'chat:send',
    'chat:file',
    'plugin:message',
    'recording:control',
    'room:lock',
    'room:lobby',
    'room:moderate',
    'room:close',
  ],
  joinedAt: 1700000000000,
};

const REMOTE_PARTICIPANT: ParticipantSnapshot = {
  peerId: 'peer-remote',
  participantId: 'user-pt-2',
  displayName: 'Patient Sam',
  role: 'patient',
  permissions: ['media:audio', 'media:video', 'chat:send'],
  joinedAt: 1700000001000,
};

function makeSnapshot(overrides: Partial<RoomStateSnapshot> = {}): RoomStateSnapshot {
  return {
    roomId: 'room-42',
    sessionId: 'sess-100',
    peerId: 'peer-me',
    status: 'joined',
    locked: false,
    me: ME_PARTICIPANT,
    participants: [ME_PARTICIPANT, REMOTE_PARTICIPANT],
    lobbyPeers: [],
    producers: [],
    iceServers: SAMPLE_ICE_SERVERS,
    recording: { status: 'idle' },
    ...overrides,
  };
}

function wireStandardMediaHandlers(transport: MockSignalingTransport, opts?: {
  joinSnapshot?: (data: any) => RoomStateSnapshot | Promise<RoomStateSnapshot>;
  resumeSnapshot?: (data: any) => RoomStateSnapshot | Promise<RoomStateSnapshot>;
  restartIceResponse?: (data: any) => unknown;
}): void {
  let transportSeq = 0;
  let producerSeq = 0;
  let consumerSeq = 0;

  transport.onRequest('session.join', async (data) =>
    opts?.joinSnapshot ? await opts.joinSnapshot(data) : makeSnapshot(),
  );
  transport.onRequest('session.resume', async (data) =>
    opts?.resumeSnapshot ? await opts.resumeSnapshot(data) : makeSnapshot(),
  );
  transport.onRequest('media.getRouterRtpCapabilities', () => ({
    rtpCapabilities: { codecs: [{ mimeType: 'video/VP8', kind: 'video', clockRate: 90000 }] },
  }));
  transport.onRequest('media.setRtpCapabilities', () => ({ ok: true }));
  transport.onRequest('media.createTransport', (data) => ({
    id: `tr_${data.direction}_${++transportSeq}`,
    iceParameters: { usernameFragment: `u_${transportSeq}`, password: `p_${transportSeq}` },
    iceCandidates: [],
    dtlsParameters: { fingerprints: [] },
  }));
  transport.onRequest('media.connectTransport', () => ({ ok: true }));
  transport.onRequest('media.produce', () => ({ producerId: `prod_${++producerSeq}` }));
  transport.onRequest('media.consume', (data) => ({
    id: `cons_${++consumerSeq}`,
    producerId: data.producerId,
    kind: String(data.producerId).includes('audio') ? 'audio' : 'video',
    rtpParameters: { codecs: [] },
    type: 'simulcast',
    producerPaused: false,
  }));
  transport.onRequest('media.resumeConsumer', () => ({ ok: true }));
  transport.onRequest('media.restartIce', (data) =>
    opts?.restartIceResponse
      ? opts.restartIceResponse(data)
      : {
          iceParameters: {
            usernameFragment: `restarted_ufrag_${data.transportId}`,
            password: `restarted_pwd_${data.transportId}`,
          },
        },
  );
}

// --- Tests ---

describe('WebSocketSignalingTransport', () => {
  test('normalizes URL to /meet-ws, correlates req/res, enforces timeout, reconnects with backoff, and disposes cleanly', async () => {
    expect(normalizeSignalingUrl('https://meet.example.com')).toBe('wss://meet.example.com/meet-ws');
    expect(normalizeSignalingUrl('http://localhost:4000')).toBe('ws://localhost:4000/meet-ws');
    expect(normalizeSignalingUrl('wss://meet.example.com/custom-ws')).toBe(
      'wss://meet.example.com/custom-ws',
    );

    // Backoff schedule: 1s -> 2s -> 4s -> 8s -> 8s (capped) with deterministic random
    const delays = [0, 1, 2, 3, 4].map((attempt) =>
      computeReconnectDelayMs({
        attempt,
        baseDelayMs: 1000,
        maxDelayMs: 8000,
        jitterRatio: 0,
      }),
    );
    expect(delays).toEqual([1000, 2000, 4000, 8000, 8000]);

    const sockets: FakeWs[] = [];
    class FakeWs implements WebSocketLike {
      readyState = 0;
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
      readonly sent: string[] = [];

      constructor(readonly url: string) {
        sockets.push(this);
      }
      send(data: string): void {
        this.sent.push(data);
      }
      close(code?: number, reason?: string): void {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
      triggerOpen(): void {
        this.readyState = 1;
        this.onopen?.({});
      }
      triggerMessage(obj: unknown): void {
        this.onmessage?.({ data: JSON.stringify(obj) });
      }
      triggerDrop(): void {
        this.readyState = 3;
        this.onclose?.({ code: 1006, reason: 'network_drop' });
      }
    }

    const transport = new WebSocketSignalingTransport({
      url: 'https://api.example.com',
      WebSocket: FakeWs,
      defaultRequestTimeoutMs: 40,
      reconnectBaseDelayMs: 25,
      reconnectMaxDelayMs: 100,
      reconnectMaxWindowMs: 5_000,
      reconnectJitterRatio: 0,
    });

    const states: SignalingConnectionState[] = [];
    const unsubState = transport.onStateChange((s) => states.push(s));

    const connectP = transport.connect();
    expect(sockets.length).toBe(1);
    expect(sockets[0]!.url).toBe('wss://api.example.com/meet-ws');
    sockets[0]!.triggerOpen();
    await connectP;

    // Request/response correlation
    const reqP = transport.request<{ pong: boolean }>('session.heartbeat', {});
    const sentFrame = JSON.parse(sockets[0]!.sent[0]!);
    expect(sentFrame.type).toBe('req');
    expect(sentFrame.action).toBe('session.heartbeat');
    sockets[0]!.triggerMessage({ type: 'res', id: sentFrame.id, ok: true, data: { pong: true } });
    expect(await reqP).toEqual({ pong: true });

    // Timeout enforcement
    const timeoutP = transport.request('chat.typing', { isTyping: true }, 30);
    await expect(timeoutP).rejects.toBeInstanceOf(SignalingError);
    expect(transport.state).toBe('connected');

    // Event emission + unsubscribe cleanup
    const events: ServerEventName[] = [];
    const unsubEvent = transport.onEvent((ev) => events.push(ev));
    sockets[0]!.triggerMessage({ type: 'evt', event: 'room.lockChanged', data: { locked: true } });
    expect(events).toEqual(['room.lockChanged']);
    unsubEvent();
    sockets[0]!.triggerMessage({ type: 'evt', event: 'room.lockChanged', data: { locked: false } });
    expect(events).toEqual(['room.lockChanged']);

    // Auto-reconnect on drop
    sockets[0]!.triggerDrop();
    expect(transport.state).toBe('reconnecting');
    await sleep(45);
    expect(sockets.length).toBe(2);
    sockets[1]!.triggerOpen();
    expect(transport.state).toBe('connected');

    // A page kept in memory after leaving it hangs up, and reconnects if its person comes back
    const hidePage = (persisted: boolean) =>
      globalThis.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }));
    hidePage(false);
    expect(transport.state).toBe('connected');
    hidePage(true);
    expect(transport.state).toBe('reconnecting');
    await sleep(45);
    expect(sockets.length).toBe(3);
    sockets[2]!.triggerOpen();
    expect(transport.state).toBe('connected');

    // A heartbeat that is only slow proves nothing: something else was heard, or it had to wait
    const slow = transport.request('session.heartbeat', {}, 30).catch(() => 'late');
    sockets[2]!.triggerMessage({ type: 'evt', event: 'room.lockChanged', data: { locked: true } });
    expect(await slow).toBe('late');
    const before = transport.request('chat.typing', { isTyping: true }, 60).catch(() => 'late');
    expect(await transport.request('session.heartbeat', {}, 30).catch(() => 'late')).toBe('late');
    expect(transport.state).toBe('connected');
    await before;

    // One with no answer and nothing heard: the network is gone, though the socket is still open
    await expect(transport.request('session.heartbeat', {}, 30)).rejects.toBeInstanceOf(SignalingError);
    expect(transport.state).toBe('reconnecting');
    expect(sockets[2]!.readyState).toBe(3);
    await sleep(45);
    expect(sockets.length).toBe(4);
    sockets[3]!.triggerOpen();
    expect(transport.state).toBe('connected');

    // Close & zero leaked handlers
    transport.dispose();
    const closedSocket = sockets[3]! as FakeWs & { closes?: number };
    closedSocket.close = () => void (closedSocket.closes = 1);
    hidePage(true);
    expect(closedSocket.closes).toBeUndefined();
    unsubState();
    expect(transport.state).toBe('closed');
    expect(sockets[1]!.onmessage).toBeNull();
    expect(sockets[1]!.onclose).toBeNull();
    expect(states).toContain('reconnecting');
    expect(states[states.length - 1]).toBe('closed');
  });
});

describe('MeetClient state machine & hold/resume', () => {
  test('transitions idle -> joining -> connected -> reconnecting -> connected -> held -> ended', async () => {
    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();
    wireStandardMediaHandlers(transport, {
      joinSnapshot: () =>
        makeSnapshot({
          producers: [
            {
              producerId: 'remote_video_1',
              peerId: 'peer-remote',
              kind: 'video',
              source: 'webcam',
              paused: false,
            },
          ],
        }),
      resumeSnapshot: () =>
        makeSnapshot({
          producers: [
            {
              producerId: 'remote_video_1',
              peerId: 'peer-remote',
              kind: 'video',
              source: 'webcam',
              paused: false,
            },
          ],
        }),
    });

    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    const transitions: string[] = [client.getSnapshot().connectionState];
    const unsub = client.subscribe(() => {
      const s = client.getSnapshot().connectionState;
      if (transitions[transitions.length - 1] !== s) {
        transitions.push(s);
      }
    });

    await client.join({ roomId: 'room-42', token: 'jwt-123', audio: true, video: true });
    expect(client.getSnapshot().connectionState).toBe('connected');

    // Simulate transport drop and seamless session.resume
    transport.setState('reconnecting');
    expect(client.getSnapshot().connectionState).toBe('reconnecting');

    transport.setState('connected');
    await sleep(20);
    expect(client.getSnapshot().connectionState).toBe('connected');
    expect(transport.requests.some((r) => r.action === 'session.resume')).toBe(true);

    // Hold / Resume (CallKit multi-call)
    await client.setHeld(true);
    expect(client.getSnapshot().connectionState).toBe('held');
    expect(media.sendTransports[0]!.produced.every((p) => p.paused)).toBe(true);
    expect(media.recvTransports[0]!.consumed.every((c) => c.paused)).toBe(true);

    await client.setHeld(false);
    expect(client.getSnapshot().connectionState).toBe('connected');
    expect(media.sendTransports[0]!.produced.every((p) => !p.paused)).toBe(true);
    expect(media.recvTransports[0]!.consumed.every((c) => !c.paused)).toBe(true);

    await client.leave();
    expect(client.getSnapshot().connectionState).toBe('ended');
    expect(media.activeNetworkObserverCount).toBe(0);

    expect(transitions).toEqual([
      'idle',
      'joining',
      'connected',
      'reconnecting',
      'connected',
      'held',
      'connected',
      'ended',
    ]);

    unsub();
    await client.destroy();
  });

  test('a new join shows nothing of the call before it', async () => {
    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();
    wireStandardMediaHandlers(transport, {
      joinSnapshot: () =>
        makeSnapshot({ recording: { status: 'recording', recordingId: 'rec_1' } }),
    });
    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });
    await client.join({ roomId: 'room-42', token: 'jwt' });
    expect(client.getSnapshot().recording.status).toBe('recording');
    expect(Object.keys(client.getSnapshot().participants).length).toBeGreaterThan(0);
    await client.leave();

    const joining = client.join({ roomId: 'room-43', token: 'jwt' });
    const { connectionState, participants, recording, messages, me } = client.getSnapshot();
    expect({ connectionState, participants, recording, messages, me }).toEqual({
      connectionState: 'joining',
      participants: {},
      recording: { status: 'idle' },
      messages: [],
      me: null,
    });
    await joining;
    await client.destroy();
  });
});

describe('Mediasoup orchestration (Zero Chat Bugs)', () => {
  test('forwards iceServers to BOTH send and recv transports, enables 3-layer simulcast, unwraps ICE restart cleanly, and triggers ICE restart on network change', async () => {
    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();
    wireStandardMediaHandlers(transport);

    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      iceDisconnectRestartDelayMs: 30,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-42', token: 'tok', video: true });

    // 1. ICE servers MUST be passed to BOTH send & recv transports
    expect(media.sendTransports.length).toBe(1);
    expect(media.recvTransports.length).toBe(1);
    expect(media.sendTransports[0]!.createdWithOptions.iceServers).toEqual(SAMPLE_ICE_SERVERS);
    expect(media.recvTransports[0]!.createdWithOptions.iceServers).toEqual(SAMPLE_ICE_SERVERS);

    // 2. Simulcast 3 layers enabled by default for webcam
    const camProducer = media.sendTransports[0]!.produced[0]!;
    expect(camProducer.produceOptions.encodings).toEqual(DEFAULT_SIMULCAST_ENCODINGS);
    expect(camProducer.produceOptions.stopTracks).toBe(false);

    // 3. Helper unwraps single or double-wrapped iceParameters cleanly
    expect(
      unwrapIceParameters({ iceParameters: { usernameFragment: 'u1', password: 'p1' } }),
    ).toEqual({ usernameFragment: 'u1', password: 'p1' });
    expect(
      unwrapIceParameters({
        iceParameters: { iceParameters: { usernameFragment: 'u2', password: 'p2' } },
      }),
    ).toEqual({ usernameFragment: 'u2', password: 'p2' });
    expect(unwrapIceParameters({ usernameFragment: 'u3', password: 'p3' })).toEqual({
      usernameFragment: 'u3',
      password: 'p3',
    });

    // 4. Transport 'failed' triggers immediate ICE restart with NON-double-wrapped iceParameters
    const sendTr = media.sendTransports[0]!;
    sendTr.emitConnectionState('failed');
    await sleep(15);
    expect(sendTr.restartIceCalls.length).toBe(1);
    const restarted = sendTr.restartIceCalls[0]!;
    expect(restarted.iceParameters.usernameFragment).toBe(`restarted_ufrag_${sendTr.id}`);
    expect(restarted.iceParameters.password).toBe(`restarted_pwd_${sendTr.id}`);
    // Explicitly assert NOT double-wrapped!
    expect((restarted.iceParameters as unknown as Record<string, unknown>).iceParameters).toBeUndefined();

    // 5. Sustained 'disconnected' triggers ICE restart after debounce
    const recvTr = media.recvTransports[0]!;
    recvTr.emitConnectionState('disconnected');
    await sleep(10);
    expect(recvTr.restartIceCalls.length).toBe(0);
    await sleep(40);
    expect(recvTr.restartIceCalls.length).toBe(1);
    expect((recvTr.restartIceCalls[0]!.iceParameters as unknown as Record<string, unknown>).iceParameters).toBeUndefined();

    // 6. OS network interface switch (Wi-Fi <-> 5G) triggers proactive ICE restart on BOTH transports
    media.triggerNetworkChange();
    await sleep(15);
    expect(sendTr.restartIceCalls.length).toBe(2);
    expect(recvTr.restartIceCalls.length).toBe(2);

    // 7. Noise suppression hooks straight into adapter (e.g. DeepFilterNet3 on RN)
    await client.setNoiseSuppression(true);
    expect(client.getSnapshot().noiseSuppressionEnabled).toBe(true);
    expect(media.noiseSuppressionHistory).toEqual([true]);

    await client.destroy();
  });

  test('viewport-aware setTileViewport debounces and maps dimensions to spatial layers', async () => {
    expect(computePreferredSpatialLayer({ width: 1200, height: 800, visible: false })).toBe(0);
    expect(computePreferredSpatialLayer({ width: 240, height: 180, visible: true })).toBe(0);
    expect(computePreferredSpatialLayer({ width: 480, height: 360, visible: true })).toBe(1);
    expect(computePreferredSpatialLayer({ width: 640, height: 480, visible: true })).toBe(2);

    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();
    wireStandardMediaHandlers(transport, {
      joinSnapshot: () =>
        makeSnapshot({
          producers: [
            {
              producerId: 'remote_video_1',
              peerId: 'peer-remote',
              kind: 'video',
              source: 'webcam',
              paused: false,
            },
            {
              producerId: 'remote_audio_1',
              peerId: 'peer-remote',
              kind: 'audio',
              source: 'mic',
              paused: false,
            },
          ],
        }),
    });

    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      viewportLayerDebounceMs: 30,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-42', token: 'tok' });

    const remoteEntries = Object.values(client.getSnapshot().remoteStreams);
    const videoEntry = remoteEntries.find((e) => e.kind === 'video')!;
    const audioEntry = remoteEntries.find((e) => e.kind === 'audio')!;
    expect(videoEntry).toBeDefined();
    expect(audioEntry).toBeDefined();

    // Cached remote stream reference MUST survive unrelated state updates
    const initialStreamRef = videoEntry.stream;
    transport.emitEvent('room.lockChanged', { locked: true });
    expect(client.getSnapshot().remoteStreams[videoEntry.consumerId]!.stream).toBe(initialStreamRef);

    // Rapid resizing coalesces into a single debounced RPC with the final spatial layer (2)
    client.setTileViewport(videoEntry.consumerId, { width: 200, height: 150, visible: true });
    client.setTileViewport(videoEntry.consumerId, { width: 450, height: 320, visible: true });
    client.setTileViewport(videoEntry.consumerId, { width: 900, height: 600, visible: true });
    // Audio consumer is ignored
    client.setTileViewport(audioEntry.consumerId, { width: 900, height: 600, visible: true });

    await sleep(55);

    const layerCalls = transport.requests.filter(
      (r) => r.action === 'media.setConsumerPreferredLayers',
    );
    expect(layerCalls.length).toBe(1);
    expect(layerCalls[0]!.data).toEqual({
      consumerId: videoEntry.consumerId,
      spatialLayer: 2,
    });

    // Redundant same layer does NOT spam RPCs
    client.setTileViewport(videoEntry.consumerId, { width: 1024, height: 768, visible: true });
    await sleep(55);
    expect(
      transport.requests.filter((r) => r.action === 'media.setConsumerPreferredLayers').length,
    ).toBe(1);

    // Moving off-screen drops to spatialLayer 0
    client.setTileViewport(videoEntry.consumerId, { width: 1024, height: 768, visible: false });
    await sleep(55);
    const allLayerCalls = transport.requests.filter(
      (r) => r.action === 'media.setConsumerPreferredLayers',
    );
    expect(allLayerCalls.length).toBe(2);
    expect(allLayerCalls[1]!.data).toEqual({
      consumerId: videoEntry.consumerId,
      spatialLayer: 0,
    });

    await client.destroy();
  });
});

describe('ECDH + AES-256-GCM Encrypted Chat & Plugin Messaging', () => {
  test('encrypts outgoing chat & plugin messages and decrypts incoming envelopes automatically', async () => {
    const serverEcdh = await generateEcdhKeyPair();
    let serverAesKey: CryptoKey | null = null;
    const capturedChatRequests: any[] = [];
    const capturedPluginRequests: any[] = [];

    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();
    wireStandardMediaHandlers(transport, {
      joinSnapshot: async (data) => {
        expect(typeof data.clientPublicKey).toBe('string');
        serverAesKey = await deriveSessionAesKey({
          privateKey: serverEcdh.privateKey,
          peerPublicKeyRaw: data.clientPublicKey,
          salt: 'room-42:sess-enc-1',
        });
        return makeSnapshot({
          sessionId: 'sess-enc-1',
          serverPublicKey: serverEcdh.publicKeyRaw,
          encryptionKeyId: 'kid-enc-1',
        });
      },
    });

    transport.onRequest('chat.send', (data) => {
      capturedChatRequests.push(data);
      return { ok: true };
    });
    transport.onRequest('plugin.send', (data) => {
      capturedPluginRequests.push(data);
      return { ok: true };
    });

    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: true,
    });

    await client.join({ roomId: 'room-42', token: 'tok' });
    expect(client.getSnapshot().encryptionActive).toBe(true);
    expect(serverAesKey).not.toBeNull();

    // Outgoing chat message MUST be encrypted (no plaintext `text` on wire)
    await client.sendChatMessage({ text: 'Prescribing 500mg amoxicillin BID' });
    expect(capturedChatRequests.length).toBe(1);
    expect(capturedChatRequests[0].text).toBeUndefined();
    expect(capturedChatRequests[0].envelope).toBeDefined();

    const decryptedChatOnServer = await decryptEnvelope<{ text: string }>({
      key: serverAesKey!,
      envelope: capturedChatRequests[0].envelope,
      expectedAad: 'room-42',
    });
    expect(decryptedChatOnServer.text).toBe('Prescribing 500mg amoxicillin BID');

    // Incoming encrypted chat.message MUST be auto-decrypted into state.messages
    const serverChatEnvelope = await encryptEnvelope({
      key: serverAesKey!,
      kid: 'kid-enc-1',
      payload: { text: 'Thank you doctor!', attachments: [] },
      aad: 'room-42',
    });
    transport.emitEvent('chat.message', {
      messageId: 'm-1',
      roomId: 'room-42',
      senderPeerId: 'peer-remote',
      senderParticipantId: 'user-pt-2',
      senderDisplayName: 'Patient Sam',
      createdAt: 1700000010000,
      envelope: serverChatEnvelope,
    });
    await sleep(20);
    expect(client.getSnapshot().messages.length).toBe(1);
    expect(client.getSnapshot().messages[0]!.text).toBe('Thank you doctor!');

    // Outgoing plugin message MUST be encrypted
    await client.sendPluginMessage(
      'ehr-clinical',
      'prescription.draft',
      { medication: 'Amoxicillin', doseMg: 500 },
      'peer-remote',
    );
    expect(capturedPluginRequests.length).toBe(1);
    expect(capturedPluginRequests[0].pluginId).toBe('ehr-clinical');
    expect(capturedPluginRequests[0].topic).toBe('prescription.draft');
    expect(capturedPluginRequests[0].targetPeerId).toBe('peer-remote');
    expect(capturedPluginRequests[0].payload).toBeUndefined();
    expect(capturedPluginRequests[0].envelope).toBeDefined();

    const decryptedPluginOnServer = await decryptEnvelope<{ medication: string; doseMg: number }>({
      key: serverAesKey!,
      envelope: capturedPluginRequests[0].envelope,
      expectedAad: 'room-42',
    });
    expect(decryptedPluginOnServer).toEqual({ medication: 'Amoxicillin', doseMg: 500 });

    // Incoming encrypted plugin message dispatches to exact & wildcard listeners
    const receivedPluginEvents: PluginMessageEvent[] = [];
    const receivedWildcard: PluginMessageEvent[] = [];
    const unsubExact = client.onPluginMessage('ehr-clinical', 'vitals.update', (ev) =>
      receivedPluginEvents.push(ev),
    );
    const unsubWild = client.onPluginMessage('ehr-clinical', '*', (ev) =>
      receivedWildcard.push(ev),
    );

    const serverPluginEnvelope = await encryptEnvelope({
      key: serverAesKey!,
      kid: 'kid-enc-1',
      payload: { hr: 72, bp: '120/80' },
      aad: 'room-42',
    });
    transport.emitEvent('plugin.message', {
      pluginId: 'ehr-clinical',
      topic: 'vitals.update',
      senderPeerId: 'peer-remote',
      sentAt: 1700000020000,
      envelope: serverPluginEnvelope,
    });
    await sleep(20);

    expect(receivedPluginEvents.length).toBe(1);
    expect(receivedPluginEvents[0]!.encrypted).toBe(true);
    expect(receivedPluginEvents[0]!.payload).toEqual({ hr: 72, bp: '120/80' });
    expect(receivedWildcard.length).toBe(1);

    unsubExact();
    unsubWild();
    await client.destroy();
  });
});

describe('S3 File Upload Progress, Cancel & Chat Attachments', () => {
  test('reports upload progress, cancels cleanly via AbortController, and sends chat.send with attachmentIds', async () => {
    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();
    wireStandardMediaHandlers(transport);

    let fileSeq = 0;
    transport.onRequest('chat.requestUpload', (data) => {
      const id = `file_${++fileSeq}`;
      return {
        fileId: id,
        storageKey: `rooms/room-42/${id}/${data.fileName}`,
        uploadUrl: `https://s3.example.org/upload/${id}`,
        method: 'PUT',
        headers: { 'x-amz-acl': 'private' },
        expiresAt: Date.now() + 60_000,
      };
    });
    transport.onRequest('chat.requestDownload', (data) => ({
      fileId: data.fileId,
      downloadUrl: `https://s3.example.org/download/${data.fileId}?sig=abc`,
      expiresAt: Date.now() + 300_000,
    }));

    const sentChatPayloads: any[] = [];
    transport.onRequest('chat.send', (data) => {
      sentChatPayloads.push(data);
      return { ok: true };
    });

    let uploadMode: 'succeed' | 'wait-for-abort' = 'succeed';
    let abortObserved = false;

    const uploader = async ({ onProgress, signal }: FileUploadTransportParams) => {
      if (uploadMode === 'wait-for-abort') {
        await new Promise<void>((_, reject) => {
          onProgress(100, 1000);
          signal.addEventListener('abort', () => {
            abortObserved = true;
            reject(new UploadCancelledError());
          });
        });
        return;
      }
      onProgress(250, 1000);
      await sleep(5);
      onProgress(750, 1000);
      await sleep(5);
      onProgress(1000, 1000);
    };

    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      fileUploader: uploader,
    });

    await client.join({ roomId: 'room-42', token: 'tok' });

    // 1. Upload with progress callbacks
    const progressValues: number[] = [];
    const bytes = new Uint8Array(1000);
    const uploadResult = await client.uploadFile(
      { name: 'lab-report.pdf', type: 'application/pdf', size: 1000, data: bytes },
      { onProgress: (p) => progressValues.push(p) },
    );

    expect(uploadResult.fileId).toBe('file_1');
    expect(progressValues).toEqual([0.25, 0.75, 1]);
    expect(client.getSnapshot().uploads[uploadResult.uploadId]!.status).toBe('uploaded');
    expect(client.getSnapshot().uploads[uploadResult.uploadId]!.progress).toBe(1);

    // 2. Cancel mid-upload via AbortController
    uploadMode = 'wait-for-abort';
    const cancelTask = client.uploadFile({
      name: 'large-scan.dcm',
      type: 'application/dicom',
      size: 1000,
      data: bytes,
    });
    await sleep(15);
    cancelTask.cancel();
    await expect(cancelTask.promise).rejects.toBeInstanceOf(UploadCancelledError);
    expect(abortObserved).toBe(true);
    expect(client.getSnapshot().uploads[cancelTask.uploadId]!.status).toBe('cancelled');

    // 3. sendChatMessage with files uploads & sends attachmentIds
    uploadMode = 'succeed';
    await client.sendChatMessage({
      text: 'Attached MRI scan',
      files: [{ name: 'mri.png', type: 'image/png', size: 1000, data: bytes }],
    });
    expect(sentChatPayloads.length).toBe(1);
    expect(sentChatPayloads[0].text).toBe('Attached MRI scan');
    expect(sentChatPayloads[0].attachmentIds).toEqual(['file_3']);

    // 4. Presigned download URL
    const dl = await client.getAttachmentDownloadUrl('file_3');
    expect(dl.downloadUrl).toContain('file_3');

    await client.destroy();
  });
});

describe('Media Worker Failover Recovery', () => {
  test('transparently rebuilds transports & re-produces local tracks while preserving chat and participants', async () => {
    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();
    wireStandardMediaHandlers(transport, {
      joinSnapshot: () =>
        makeSnapshot({
          producers: [
            {
              producerId: 'remote_video_old',
              peerId: 'peer-remote',
              kind: 'video',
              source: 'webcam',
              paused: false,
            },
          ],
        }),
    });

    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-42', token: 'tok', audio: true, video: true });

    // Deliver a chat message before failover
    transport.emitEvent('chat.message', {
      messageId: 'msg-before-failover',
      roomId: 'room-42',
      senderPeerId: 'peer-remote',
      senderParticipantId: 'user-pt-2',
      senderDisplayName: 'Patient Sam',
      text: 'Still here?',
      attachments: [],
      createdAt: 1700000050000,
    });
    await sleep(10);

    const oldSend = media.sendTransports[0]!;
    const oldRecv = media.recvTransports[0]!;
    const micTrack = client.getSnapshot().localTracks.mic as FakeTrack;
    const camTrack = client.getSnapshot().localTracks.webcam as FakeTrack;

    // Trigger media.workerFailover
    transport.emitEvent('media.workerFailover', {
      producers: [
        {
          producerId: 'remote_video_new',
          peerId: 'peer-remote',
          kind: 'video',
          source: 'webcam',
          paused: false,
        },
      ],
    });
    await sleep(30);

    // Old transports closed, new transports created with iceServers
    expect(oldSend.closed).toBe(true);
    expect(oldRecv.closed).toBe(true);
    expect(media.sendTransports.length).toBe(2);
    expect(media.recvTransports.length).toBe(2);
    expect(media.sendTransports[1]!.createdWithOptions.iceServers).toEqual(SAMPLE_ICE_SERVERS);
    expect(media.recvTransports[1]!.createdWithOptions.iceServers).toEqual(SAMPLE_ICE_SERVERS);

    // Local tracks were NOT stopped and were re-produced on the new send transport
    expect(micTrack.stopped).toBe(false);
    expect(camTrack.stopped).toBe(false);
    expect(media.sendTransports[1]!.produced.length).toBe(2);
    const newCamProd = media.sendTransports[1]!.produced.find((p) => p.kind === 'video')!;
    expect(newCamProd.track).toBe(camTrack);
    expect(newCamProd.produceOptions.encodings).toEqual(DEFAULT_SIMULCAST_ENCODINGS);

    // New remote producer was consumed
    const remoteStreams = Object.values(client.getSnapshot().remoteStreams);
    expect(remoteStreams.length).toBe(1);
    expect(remoteStreams[0]!.producerId).toBe('remote_video_new');

    // Chat messages & participants remained untouched!
    expect(client.getSnapshot().messages.length).toBe(1);
    expect(client.getSnapshot().messages[0]!.text).toBe('Still here?');
    expect(Object.keys(client.getSnapshot().participants).sort()).toEqual([
      'peer-me',
      'peer-remote',
    ]);
    expect(client.getSnapshot().connectionState).toBe('connected');

    await client.destroy();
  });
});

describe('Recording, Moderation & Lobby Actions', () => {
  test('wires recording consent/control and moderation RPCs cleanly', async () => {
    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();
    wireStandardMediaHandlers(transport);

    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-42', token: 'tok', audio: true, video: true });

    await client.startRecording({ requireConsent: true, title: 'Visit #1' });
    transport.emitEvent('recording.consentRequired', {
      recordingId: 'rec-1',
      consent: {
        recordingId: 'rec-1',
        required: true,
        requestedBy: 'peer-me',
        requestedAt: 1700000000000,
        responses: {},
      },
    });
    expect(client.getSnapshot().recording.status).toBe('consent_pending');
    // Someone else's answer leaves the question open here
    const answered = { recordingId: 'rec-1', required: true, requestedBy: 'x', requestedAt: 1 };
    transport.emitEvent('recording.statusChanged', {
      recordingId: 'rec-1',
      status: 'recording',
      consent: { ...answered, responses: { 'peer-other': 'accepted' } },
    });
    expect(client.getSnapshot().recording.status).toBe('consent_pending');
    await client.respondRecordingConsent('rec-1', 'accepted');
    transport.emitEvent('recording.statusChanged', { recordingId: 'rec-1', status: 'recording' });
    expect(client.getSnapshot().recording.status).toBe('recording');
    await client.stopRecording();

    await client.lockRoom();
    await client.unlockRoom();
    await client.admitLobbyPeer('peer-lobby-1');
    await client.rejectLobbyPeer('peer-lobby-2');
    await client.mutePeer('peer-remote');
    await client.stopPeerVideo('peer-remote');
    await client.kickPeer('peer-remote');
    await client.closeRoom();

    // Moderator muted us
    transport.emitEvent('moderator.muted', {});
    expect(client.getSnapshot().micMuted).toBe(true);

    // Moderator stopped our video
    transport.emitEvent('moderator.videoStopped', {});
    await sleep(10);
    expect(client.getSnapshot().camOff).toBe(true);

    const actions = transport.requests.map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'recording.start',
        'recording.respondConsent',
        'recording.stop',
        'room.lock',
        'room.unlock',
        'lobby.admit',
        'lobby.reject',
        'moderator.mutePeer',
        'moderator.stopPeerVideo',
        'moderator.kickPeer',
        'moderator.closeRoom',
      ]),
    );

    await client.destroy();
  });

  test('MS-13/MS-03: someone who left the waiting room disappears, someone reconnecting is away, and an automatic recording is known as one', async () => {
    const transport = new MockSignalingTransport();
    wireStandardMediaHandlers(transport);
    transport.onRequest('session.join', () =>
      makeSnapshot({ recording: { status: 'recording', recordingId: 'rec-1', automatic: true } }),
    );
    const client = new MeetClient({
      transport,
      mediaAdapter: new MockMediaHarness().adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });
    await client.join({ roomId: 'room-42', token: 'tok' });
    expect(client.getSnapshot().recording.automatic).toBe(true);

    const waiting = {
      peerId: 'peer-lobby-1',
      participantId: 'user-lobby-1',
      displayName: 'Waiting Sam',
      role: 'patient',
      permissions: [],
      joinedAt: 1700000000000,
    };
    transport.emitEvent('lobby.peerWaiting', { peer: waiting });
    expect(client.getSnapshot().lobbyPeers['peer-lobby-1']!.away).toBeFalsy();
    transport.emitEvent('lobby.peerWaiting', { peer: { ...waiting, away: true } });
    expect(client.getSnapshot().lobbyPeers['peer-lobby-1']!.away).toBe(true);
    transport.emitEvent('lobby.peerWaiting', { peer: waiting });
    expect(client.getSnapshot().lobbyPeers['peer-lobby-1']!.away).toBeFalsy();
    transport.emitEvent('lobby.peerLeft', { peerId: 'peer-lobby-1' });
    expect(client.getSnapshot().lobbyPeers).toEqual({});
    await client.destroy();
  });

  test('a camera refused while joining stops the microphone and leaves the room', async () => {
    const transport = new MockSignalingTransport();
    wireStandardMediaHandlers(transport);
    const media = new MockMediaHarness();
    let released = 0;
    const client = new MeetClient({
      transport,
      mediaAdapter: {
        ...media.adapter,
        getUserMedia: async (constraints) => {
          if (constraints.video) throw new Error('Permission denied');
          return media.adapter.getUserMedia(constraints);
        },
        releaseAudioSession: () => {
          released += 1;
        },
      },
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    await expect(
      client.join({ roomId: 'room-42', token: 'tok', audio: true, video: true }),
    ).rejects.toThrow('Permission denied');
    await sleep(5);
    expect(media.createdTracks).toHaveLength(1);
    expect(media.createdTracks[0]!.stopped).toBe(true);
    expect(transport.requests.some((r) => r.action === 'session.leave')).toBe(true);
    expect(client.getSnapshot().connectionState).toBe('ended');
    expect(client.getSnapshot().error).not.toBeNull();
    expect(released).toBe(1);
    await client.destroy();
  });

  test('MS-17: a camera or microphone that ends up unused is switched off again', async () => {
    const start = async (join: Record<string, unknown> = {}) => {
      const transport = new MockSignalingTransport();
      wireStandardMediaHandlers(transport);
      const media = new MockMediaHarness();
      const client = new MeetClient({
        transport,
        mediaAdapter: media.adapter,
        heartbeatIntervalMs: 0,
        enableEncryption: false,
      });
      await client.join({ roomId: 'room-42', token: 'tok', ...join });
      return { transport, media, client };
    };

    for (const kind of ['audio', 'video', 'screen'] as const) {
      const turnOn = (client: MeetClient) =>
        kind === 'audio'
          ? client.enableMic()
          : kind === 'video'
            ? client.enableCam()
            : client.startScreenShare();

      // Sending it fails
      const refused = await start();
      refused.transport.onRequest('media.produce', () => {
        throw new Error('refused');
      });
      await expect(turnOn(refused.client)).rejects.toThrow('refused');
      expect(refused.media.createdTracks.map((t) => t.stopped)).toEqual([true]);
      expect(refused.client.getSnapshot().camOff).toBe(true);
      await refused.client.destroy();

      // The person leaves while it starts
      const left = await start();
      let answer: () => void = () => {};
      left.transport.onRequest(
        'media.produce',
        () => new Promise((resolve) => (answer = () => resolve({ producerId: 'late' }))),
      );
      const starting = turnOn(left.client);
      await sleep(2);
      await left.client.leave();
      answer();
      await starting;
      expect(left.media.createdTracks.map((t) => t.stopped)).toEqual([true]);
      expect(left.media.sendTransports[0]!.produced.every((p) => p.closed)).toBe(true);
      expect(left.client.getSnapshot().localTracks.webcam).toBeNull();
      await left.client.destroy();
    }

    // Switched off while it starts, and two requests at once open the camera once
    const { transport, media, client } = await start();
    const first = client.enableCam();
    const second = client.enableCam();
    await client.disableCam();
    await Promise.all([first, second]);
    expect(media.createdTracks.map((t) => t.stopped)).toEqual([true]);
    expect(client.getSnapshot().camOff).toBe(true);
    const sent = transport.requests.filter((r) => r.action === 'media.produce').length;
    const closed = transport.requests.filter((r) => r.action === 'media.closeProducer').length;
    expect(closed).toBe(sent);

    await client.enableCam();
    expect(client.getSnapshot().camOff).toBe(false);
    expect(media.createdTracks.at(-1)!.stopped).toBeFalsy();
    await client.destroy();
  });

  test('MS-19: messages sent while the line was down show after it is back, and only those', async () => {
    const transport = new MockSignalingTransport();
    wireStandardMediaHandlers(transport);
    const joined = ME_PARTICIPANT.joinedAt;
    const message = (id: string, createdAt: number) => ({
      messageId: id,
      roomId: 'room-42',
      senderPeerId: 'peer-remote',
      senderParticipantId: 'user-pt-2',
      senderDisplayName: 'Patient Sam',
      text: id,
      attachments: [],
      createdAt,
    });
    let history = [message('before-joining', joined - 1000)];
    let failing = false;
    transport.onRequest('chat.getHistory', ({ limit, before = Infinity }) => {
      if (failing) throw new Error('unavailable');
      return { messages: history.filter((m) => m.createdAt < before).slice(-limit) };
    });
    const client = new MeetClient({
      transport,
      mediaAdapter: new MockMediaHarness().adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });
    const announced: string[] = [];
    client.on('chat.message', (data) => {
      announced.push((data as { messageId: string }).messageId);
    });
    const drop = async () => {
      transport.setState('reconnecting');
      transport.setState('connected');
      await sleep(10);
    };
    const shown = () => client.getSnapshot().messages.map((m) => m.messageId);

    await client.join({ roomId: 'room-42', token: 'tok' });
    history.push(message('missed-1', joined + 1000));
    await drop();
    expect(shown()).toEqual(['missed-1']);

    // A catch-up that fails is made up for at the next one, even after a newer message
    failing = true;
    history.push(message('missed-2', joined + 2000));
    await drop();
    expect(shown()).toEqual(['missed-1']);
    history.push(message('live', joined + 3000));
    transport.emitEvent('chat.message', history.at(-1));
    failing = false;
    await drop();
    expect(shown()).toEqual(['missed-1', 'missed-2', 'live']);
    expect(announced).toEqual(['missed-1', 'live', 'missed-2']);

    // More than one page
    history = [
      ...history,
      ...Array.from({ length: 450 }, (_, i) => message(`m${i}`, joined + 4000 + Math.floor(i / 3))),
    ];
    await drop();
    expect(shown()).toHaveLength(453);
    await client.destroy();
  });

  test('MS-16: the host decides which name this viewer sees, everywhere', async () => {
    const transport = new MockSignalingTransport();
    wireStandardMediaHandlers(transport);
    const client = new MeetClient({
      transport,
      mediaAdapter: new MockMediaHarness().adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      participantName: ({ participantId }) => {
        if (participantId === 'broken') throw new Error('lookup failed');
        return participantId === 'user-pt-2' ? 'سام' : undefined;
      },
    });
    await client.join({ roomId: 'room-42', token: 'tok' });
    const names = () => client.getSnapshot().participants;
    expect(names()['peer-remote']!.displayName).toBe('سام');
    expect(names()['peer-me']!.displayName).toBe('Dr. Ada');

    transport.emitEvent('peer.updated', { peer: { ...REMOTE_PARTICIPANT, away: true } });
    expect(names()['peer-remote']).toMatchObject({ displayName: 'سام', away: true });
    transport.emitEvent('lobby.peerWaiting', {
      peer: { ...REMOTE_PARTICIPANT, peerId: 'p3', participantId: 'broken', displayName: 'Kim' },
    });
    expect(client.getSnapshot().lobbyPeers.p3!.displayName).toBe('Kim');

    const base = { roomId: 'room-42', attachments: [], createdAt: 1700000002000 };
    transport.emitEvent('chat.message', {
      ...base,
      messageId: 'm1',
      senderPeerId: 'peer-remote',
      senderParticipantId: 'user-pt-2',
      senderDisplayName: 'Patient Sam',
      text: 'hi',
    });
    await sleep(1);
    transport.emitEvent('chat.message', {
      ...base,
      messageId: 'm2',
      senderPeerId: 'peer-me',
      senderParticipantId: 'user-dr-1',
      senderDisplayName: 'Dr. Ada',
      text: 'hello',
      replyTo: { messageId: 'm1', senderDisplayName: 'Patient Sam' },
    });
    await sleep(1);
    const [first, second] = client.getSnapshot().messages;
    expect(first!.senderDisplayName).toBe('سام');
    expect(second!.senderDisplayName).toBe('Dr. Ada');
    expect(second!.replyTo!.senderDisplayName).toBe('سام');

    transport.emitEvent('chat.typing', {
      peerId: 'peer-remote',
      displayName: 'Patient Sam',
      isTyping: true,
    });
    expect(client.getSnapshot().typingPeers['peer-remote']!.displayName).toBe('سام');
    await client.destroy();
  });

  test('MS-19: a file that failed can be taken off the list', async () => {
    const transport = new MockSignalingTransport();
    wireStandardMediaHandlers(transport);
    transport.onRequest('chat.requestUpload', () => {
      throw new Error('refused');
    });
    const client = new MeetClient({
      transport,
      mediaAdapter: new MockMediaHarness().adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });
    await client.join({ roomId: 'room-42', token: 'tok' });
    const file = { name: 'a.pdf', type: 'application/pdf', size: 1, data: new Uint8Array(1) };
    const failed = client.uploadFile(file);
    await expect(failed.promise).rejects.toThrow('refused');
    client.dismissUpload(failed.uploadId);
    expect(client.getSnapshot().uploads).toEqual({});

    const running = client.uploadFile(file);
    client.dismissUpload(running.uploadId);
    await expect(running.promise).rejects.toThrow();
    expect(client.getSnapshot().uploads).toEqual({});
    await client.destroy();
  });

  test('gives the phone its normal sound back when the call ends, whoever ends it', async () => {
    for (const end of ['leave', 'closed'] as const) {
      const transport = new MockSignalingTransport();
      wireStandardMediaHandlers(transport);
      const order: string[] = [];
      const media = new MockMediaHarness();
      const client = new MeetClient({
        transport,
        mediaAdapter: {
          ...media.adapter,
          releaseAudioSession: async () => {
            order.push(media.createdTracks.every((t) => t.stopped) ? 'after tracks' : 'too early');
            throw new Error('ignored');
          },
        },
        heartbeatIntervalMs: 0,
        enableEncryption: false,
      });
      await client.join({ roomId: 'room-42', token: 'tok', audio: true });
      expect(order).toEqual([]);
      if (end === 'leave') await client.leave();
      else transport.emitEvent('room.closed', { reason: 'room_closed' });
      await sleep(5);
      expect(client.getSnapshot().connectionState).toBe('ended');
      expect(order).toEqual(['after tracks']);
      await client.destroy();
    }
  });

  test('MS-07: admitted lobby patient receives clinician audio + video with single-flight media init even when lobby.peerAdmitted + room.state arrive on the same tick and a new producer arrives mid-init', async () => {
    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();

    const clinician: ParticipantSnapshot = {
      peerId: 'peer-clinician',
      participantId: 'user-doc-1',
      displayName: 'Dr. Ada',
      role: 'doctor',
      permissions: ['media:audio', 'media:video', 'media:screen', 'room:lobby'],
      joinedAt: 1700000000000,
    };
    const patient: ParticipantSnapshot = {
      peerId: 'peer-patient',
      participantId: 'user-pat-1',
      displayName: 'Patient Sam',
      role: 'patient',
      permissions: ['media:audio', 'media:video', 'chat:send'],
      joinedAt: 1700000001000,
    };

    const lobbySnapshot: RoomStateSnapshot = {
      roomId: 'room-lobby-race',
      sessionId: 'sess-pat-1',
      peerId: patient.peerId,
      status: 'lobby',
      locked: false,
      me: patient,
      participants: [],
      lobbyPeers: [],
      producers: [],
      iceServers: SAMPLE_ICE_SERVERS,
      recording: { status: 'idle' },
    };

    const activeHostProducers = [
      {
        producerId: 'prod_host_audio',
        peerId: clinician.peerId,
        kind: 'audio' as const,
        source: 'mic' as const,
        paused: false,
      },
      {
        producerId: 'prod_host_video',
        peerId: clinician.peerId,
        kind: 'video' as const,
        source: 'webcam' as const,
        paused: false,
      },
    ];

    const admittedSnapshot: RoomStateSnapshot = {
      ...lobbySnapshot,
      status: 'joined',
      participants: [clinician, patient],
      producers: activeHostProducers,
    };

    wireStandardMediaHandlers(transport, {
      joinSnapshot: () => lobbySnapshot,
    });

    // Make media.getRouterRtpCapabilities async so lobby.peerAdmitted and room.state overlap while in-flight
    let releaseCaps: (() => void) | null = null;
    const capsEntered = new Promise<void>((resolve) => {
      transport.onRequest('media.getRouterRtpCapabilities', async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseCaps = r;
        });
        return {
          rtpCapabilities: {
            codecs: [
              { mimeType: 'audio/opus', kind: 'audio', clockRate: 48000, channels: 2 },
              { mimeType: 'video/VP8', kind: 'video', clockRate: 90000 },
            ],
          },
        };
      });
    });

    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-lobby-race', token: 'tok-pat' });
    expect(client.getSnapshot().connectionState).toBe('lobby');
    expect(media.sendTransports.length).toBe(0);
    expect(media.recvTransports.length).toBe(0);

    // Server emits BOTH lobby.peerAdmitted (with snapshot) AND room.state (with snapshot) on the exact same tick!
    transport.emitEvent('lobby.peerAdmitted', {
      peerId: patient.peerId,
      byPeerId: clinician.peerId,
      snapshot: admittedSnapshot,
    });
    transport.emitEvent('room.state', admittedSnapshot);

    // Wait until the single in-flight getRouterRtpCapabilities RPC is suspended
    await capsEntered;

    // Meanwhile, clinician starts a screen share mid-init (must be queued, never dropped!)
    transport.emitEvent('media.newProducer', {
      producerId: 'prod_host_screen',
      peerId: clinician.peerId,
      kind: 'video',
      source: 'screen',
      paused: false,
    });

    // Release router caps and allow media init + consumption to finish
    releaseCaps!();
    await sleep(40);

    const capsCalls = transport.requests.filter((r) => r.action === 'media.getRouterRtpCapabilities');
    const setCapsCalls = transport.requests.filter((r) => r.action === 'media.setRtpCapabilities');
    const createTransportCalls = transport.requests.filter(
      (r) => r.action === 'media.createTransport',
    );
    const closeConsumerCalls = transport.requests.filter(
      (r) => (r.action as string) === 'media.closeConsumer',
    );

    expect(capsCalls).toHaveLength(1);
    expect(setCapsCalls).toHaveLength(1);
    expect(createTransportCalls).toHaveLength(2);
    expect(createTransportCalls.map((c) => (c.data as { direction: string }).direction).sort()).toEqual(
      ['recv', 'send'],
    );
    expect(media.sendTransports).toHaveLength(1);
    expect(media.recvTransports).toHaveLength(1);
    expect(closeConsumerCalls).toHaveLength(0);

    // Zero consumers closed; all 3 clinician tracks (audio + video + mid-init screen) are live in client state!
    const consumed = media.recvTransports[0]!.consumed;
    expect(consumed).toHaveLength(3);
    expect(consumed.every((c) => !c.closed)).toBe(true);

    const snap = client.getSnapshot();
    expect(snap.connectionState).toBe('connected');
    const clinicianStreams = snap.remoteStreamsByPeer[clinician.peerId];
    expect(clinicianStreams?.audio?.producerId).toBe('prod_host_audio');
    expect(clinicianStreams?.video?.producerId).toBe('prod_host_video');
    expect(clinicianStreams?.screen?.producerId).toBe('prod_host_screen');
    expect(Object.keys(snap.remoteStreams)).toHaveLength(3);

    await client.destroy();
  });

  test('MS-07: leave() while lobby admission initializeMedia() is in-flight aborts cleanly without leaking transports or reverting to connected', async () => {
    const transport = new MockSignalingTransport();
    const media = new MockMediaHarness();

    const lobbySnapshot = makeSnapshot({ status: 'lobby', participants: [], producers: [] });
    const admittedSnapshot = makeSnapshot({
      status: 'joined',
      producers: [
        {
          producerId: 'prod_host_audio',
          peerId: 'peer-remote',
          kind: 'audio',
          source: 'mic',
          paused: false,
        },
      ],
    });

    wireStandardMediaHandlers(transport, { joinSnapshot: () => lobbySnapshot });

    let releaseCaps: (() => void) | null = null;
    const capsStarted = new Promise<void>((resolve) => {
      transport.onRequest('media.getRouterRtpCapabilities', async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseCaps = r;
        });
        return { rtpCapabilities: { codecs: [] } };
      });
    });

    const client = new MeetClient({
      transport,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-42', token: 'tok' });
    expect(client.getSnapshot().connectionState).toBe('lobby');

    transport.emitEvent('lobby.peerAdmitted', {
      peerId: 'peer-me',
      snapshot: admittedSnapshot,
    });
    transport.emitEvent('room.state', admittedSnapshot);
    await capsStarted;

    // Patient leaves while initializeMedia is still awaiting router caps
    await client.leave('user_left');
    expect(client.getSnapshot().connectionState).toBe('ended');

    // Now the stale RPC resolves — client must stay ended and never create transports or consumers!
    releaseCaps!();
    await sleep(30);

    expect(client.getSnapshot().connectionState).toBe('ended');
    expect(media.sendTransports).toHaveLength(0);
    expect(media.recvTransports).toHaveLength(0);
    expect(Object.keys(client.getSnapshot().remoteStreams)).toHaveLength(0);

    await client.destroy();
  });
});
