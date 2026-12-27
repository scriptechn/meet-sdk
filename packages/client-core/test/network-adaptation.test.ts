import { describe, expect, test } from 'bun:test';
import {
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  MeetProtocolError,
  type ChatReplyPreview,
  type ClientAction,
  type ParticipantSnapshot,
  type RoomStateSnapshot,
  type ServerEventName,
} from '@scriptechn/meet-protocol';
import {
  AUDIO_ONLY_CHANGED_EVENT,
  DEFAULT_AUDIO_CODEC_OPTIONS,
  DEFAULT_AUDIO_ENCODINGS,
  DEFAULT_NETWORK_POLL_INTERVAL_MS,
  DEFAULT_SIMULCAST_ENCODINGS,
  DEFAULT_VIDEO_CODEC_OPTIONS,
  DEFAULT_VIDEO_CONSTRAINTS,
  MeetClient,
  NetworkAdaptationController,
  classifyNetworkQuality,
  extractTransportStats,
  type AudioOnlyChange,
  type MediaConsumerLike,
  type MediaDeviceLike,
  type MediaEngineAdapter,
  type MediaProducerLike,
  type MediaStreamLike,
  type MediaTrackLike,
  type MediaTransportLike,
  type NetworkQualityLevel,
  type NetworkQualitySnapshot,
  type PacketCounterSample,
  type RtpSenderParametersLike,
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
  contentHint?: string;
  stopped = false;
  onended: ((ev: unknown) => void) | null = null;

  constructor(kind: 'audio' | 'video', id?: string) {
    this.kind = kind;
    this.id = id ?? `track_${kind}_${Math.random().toString(36).slice(2, 7)}`;
  }

  stop(): void {
    this.stopped = true;
  }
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

class FakeRtpSender {
  params: RtpSenderParametersLike;
  readonly setParametersCalls: RtpSenderParametersLike[] = [];

  constructor(initialParams: RtpSenderParametersLike) {
    this.params = {
      ...initialParams,
      ...(initialParams.encodings
        ? { encodings: initialParams.encodings.map((e) => ({ ...e })) }
        : {}),
    };
  }

  getParameters(): RtpSenderParametersLike {
    return {
      ...this.params,
      ...(this.params.encodings
        ? { encodings: this.params.encodings.map((e) => ({ ...e })) }
        : {}),
    };
  }

  async setParameters(next: RtpSenderParametersLike): Promise<void> {
    this.params = {
      ...next,
      ...(next.encodings ? { encodings: next.encodings.map((e) => ({ ...e })) } : {}),
    };
    this.setParametersCalls.push(this.getParameters());
  }
}

class FakeProducer implements MediaProducerLike {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readonly track: MediaTrackLike | null;
  readonly rtpSender: FakeRtpSender;
  readonly rtpParameters: MediaProducerLike['rtpParameters'];
  readonly appData: Record<string, unknown>;
  readonly produceOptions: Record<string, unknown>;
  closed = false;
  paused = false;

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
    const rawEncodings = Array.isArray(produceOptions.encodings)
      ? (produceOptions.encodings as Array<Record<string, unknown>>).map((e) => ({
          ...e,
          active: true,
        }))
      : [{ active: true }];
    this.rtpSender = new FakeRtpSender({ encodings: rawEncodings });
    this.rtpParameters = { encodings: [{ ssrc: kind === 'audio' ? 1 : 2 }] }; // As in SimulatedLink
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

class FakeConsumer implements MediaConsumerLike {
  readonly id: string;
  readonly producerId: string;
  readonly kind: 'audio' | 'video';
  readonly track: MediaTrackLike;
  readonly appData: Record<string, unknown>;
  readonly rtpParameters?: MediaConsumerLike['rtpParameters'];
  closed = false;
  paused = false;

  constructor(opts: {
    id: string;
    producerId: string;
    kind: 'audio' | 'video';
    appData?: Record<string, unknown>;
    rtpParameters?: MediaConsumerLike['rtpParameters'];
  }) {
    this.id = opts.id;
    this.rtpParameters = opts.rtpParameters;
    this.producerId = opts.producerId;
    this.kind = opts.kind;
    this.track = new FakeTrack(opts.kind, `remote_${opts.id}`);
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

class StatsTransport implements MediaTransportLike {
  readonly id: string;
  readonly direction: 'send' | 'recv';
  closed = false;
  connectionState: 'new' | 'connecting' | 'connected' | 'failed' | 'disconnected' | 'closed' = 'connected';
  readonly produced: FakeProducer[] = [];
  readonly consumed: FakeConsumer[] = [];
  statsMap: Map<string, Record<string, unknown>> = new Map();
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  private produceSeq = 0;

  constructor(direction: 'send' | 'recv', options: TransportOptions) {
    this.direction = direction;
    this.id = options.id;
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

  async getStats(): Promise<ReadonlyMap<string, Record<string, unknown>>> {
    return this.statsMap;
  }

  async restartIce(): Promise<void> {}
  async updateIceServers(): Promise<void> {}

  async produce(options: Record<string, unknown> = {}): Promise<MediaProducerLike> {
    const track = options.track as MediaTrackLike;
    const kind = track.kind === 'audio' ? 'audio' : 'video';
    const appData = (options.appData as Record<string, unknown>) ?? {};
    let serverId = `local_prod_${++this.produceSeq}`;
    const listeners = [...(this.listeners.get('produce') ?? [])];
    if (listeners.length > 0) {
      serverId = await new Promise<string>((resolve, reject) => {
        listeners[0]!(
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
      rtpParameters: options.rtpParameters as MediaConsumerLike['rtpParameters'],
    });
    this.consumed.push(consumer);
    return consumer;
  }

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

class MockTransportHarness {
  readonly sendTransports: StatsTransport[] = [];
  readonly recvTransports: StatsTransport[] = [];
  readonly getUserMediaCalls: MediaStreamConstraints[] = [];

  readonly adapter: MediaEngineAdapter = {
    createDevice: (): MediaDeviceLike => ({
      loaded: true,
      handlerName: 'Chrome111',
      rtpCapabilities: { codecs: [] },
      async load() {},
      canProduce: () => true,
      createSendTransport: (opts) => {
        const t = new StatsTransport('send', opts);
        this.sendTransports.push(t);
        return t;
      },
      createRecvTransport: (opts) => {
        const t = new StatsTransport('recv', opts);
        this.recvTransports.push(t);
        return t;
      },
    }),
    getUserMedia: async (constraints) => {
      this.getUserMediaCalls.push(constraints);
      const tracks: MediaTrackLike[] = [];
      if (constraints.audio) tracks.push(new FakeTrack('audio'));
      if (constraints.video) tracks.push(new FakeTrack('video'));
      return new FakeStream(tracks);
    },
    getDisplayMedia: async () => new FakeStream([new FakeTrack('video', 'screen_v1')]),
    createMediaStream: (tracks) => new FakeStream(tracks),
  };
}

class MockSignaling implements SignalingTransport {
  private _state: SignalingConnectionState = 'disconnected';
  readonly requests: Array<{ action: ClientAction; data: unknown }> = [];
  private readonly responders = new Map<ClientAction, (data: any) => unknown | Promise<unknown>>();
  private readonly eventHandlers = new Set<SignalingEventHandler>();
  private readonly stateHandlers = new Set<SignalingStateHandler>();

  get state(): SignalingConnectionState {
    return this._state;
  }

  onRequest(action: ClientAction, fn: (data: any) => unknown | Promise<unknown>): void {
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
  permissions: ['media:audio', 'media:video', 'media:screen', 'chat:send'],
  joinedAt: 1700000000000,
};

const PEER_A: ParticipantSnapshot = {
  peerId: 'peer-a',
  participantId: 'user-a',
  displayName: 'Patient Sam',
  role: 'patient',
  permissions: ['media:audio', 'media:video', 'chat:send'],
  joinedAt: 1700000001000,
};

const PEER_B: ParticipantSnapshot = {
  peerId: 'peer-b',
  participantId: 'user-b',
  displayName: 'Nurse Alex',
  role: 'nurse',
  permissions: ['media:audio', 'media:video', 'chat:send'],
  joinedAt: 1700000002000,
};

function makeSnapshot(overrides: Partial<RoomStateSnapshot> = {}): RoomStateSnapshot {
  return {
    roomId: 'room-adapt',
    sessionId: 'sess-adapt',
    peerId: ME.peerId,
    status: 'joined',
    locked: false,
    me: ME,
    participants: [ME, PEER_A, PEER_B],
    lobbyPeers: [],
    producers: [],
    iceServers: [],
    recording: { status: 'idle' },
    ...overrides,
  };
}

function wireSignaling(
  signaling: MockSignaling,
  snapshot: RoomStateSnapshot | ((data: any) => Promise<RoomStateSnapshot> | RoomStateSnapshot),
): void {
  let trSeq = 0;
  let prodSeq = 0;
  let consSeq = 0;

  signaling.onRequest('session.join', (d) =>
    typeof snapshot === 'function' ? snapshot(d) : snapshot,
  );
  signaling.onRequest('media.getRouterRtpCapabilities', () => ({
    rtpCapabilities: { codecs: [{ mimeType: 'video/VP9', kind: 'video', clockRate: 90000 }] },
  }));
  signaling.onRequest('media.createTransport', (d) => ({
    id: `${d.direction}_tr_${++trSeq}`,
    iceParameters: { usernameFragment: 'u', password: 'p' },
    iceCandidates: [],
    dtlsParameters: { fingerprints: [] },
  }));
  signaling.onRequest('media.produce', () => ({ producerId: `prod_${++prodSeq}` }));
  signaling.onRequest('media.consume', (d) => ({
    id: `cons_${++consSeq}`,
    producerId: d.producerId,
    kind: String(d.producerId).includes('audio') ? 'audio' : 'video',
    rtpParameters: { codecs: [], encodings: [{ ssrc: 9000 + consSeq }] },
    type: 'simulcast',
    producerPaused: false,
  }));
}

describe('Weak-network media defaults & sender tuning', () => {
  test('DEFAULT_SIMULCAST_ENCODINGS, codec options, HD ceiling constraints, contentHint, and degradationPreference are applied cleanly', async () => {
    expect(DEFAULT_SIMULCAST_ENCODINGS).toEqual([
      {
        rid: 'r0',
        maxBitrate: 100_000,
        maxFramerate: 15,
        scaleResolutionDownBy: 4,
        scalabilityMode: 'L1T3',
      },
      {
        rid: 'r1',
        maxBitrate: 450_000,
        maxFramerate: 24,
        scaleResolutionDownBy: 2,
        scalabilityMode: 'L1T3',
      },
      {
        rid: 'r2',
        maxBitrate: 1_500_000,
        maxFramerate: 30,
        scaleResolutionDownBy: 1,
        scalabilityMode: 'L1T3',
      },
    ]);
    // Regression: libwebrtc addTransceiver rejects heterogeneous priority/networkPriority across simulcast layers
    for (const enc of DEFAULT_SIMULCAST_ENCODINGS) {
      expect(enc.networkPriority).toBeUndefined();
      expect(enc.priority).toBeUndefined();
    }
    expect(DEFAULT_VIDEO_CODEC_OPTIONS).toEqual({ videoGoogleStartBitrate: 600 });
    expect(DEFAULT_AUDIO_CODEC_OPTIONS).toEqual({
      opusStereo: false,
      opusFec: true,
      opusDtx: true,
      opusMaxAverageBitrate: 36_000,
      opusPtime: 20,
    });
    expect(DEFAULT_AUDIO_ENCODINGS).toEqual([{ maxBitrate: 40_000, networkPriority: 'high' }]);
    expect(DEFAULT_VIDEO_CONSTRAINTS).toEqual({
      width: { ideal: 1280, max: 1280 },
      height: { ideal: 720, max: 720 },
      frameRate: { ideal: 30, max: 30 },
    });

    const signaling = new MockSignaling();
    const media = new MockTransportHarness();
    wireSignaling(signaling, makeSnapshot());

    const client = new MeetClient({
      transport: signaling,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      networkAdaptationPollIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-adapt', token: 'tok', audio: true, video: true });
    await client.startScreenShare();

    // enableCam() passed bounded 720p/30fps constraints instead of unconstrained `true`
    expect(media.getUserMediaCalls[1]?.video).toEqual({
      width: { ideal: 1280, max: 1280 },
      height: { ideal: 720, max: 720 },
      frameRate: { ideal: 30, max: 30 },
    });

    const sendTr = media.sendTransports[0]!;
    const micProd = sendTr.produced.find((p) => p.appData.source === 'mic')!;
    const camProd = sendTr.produced.find((p) => p.appData.source === 'webcam')!;
    const screenProd = sendTr.produced.find((p) => p.appData.source === 'screen')!;

    // Mic gets high-priority 40kbps encoding + mono Opus FEC/DTX codecOptions
    expect(micProd.produceOptions.encodings).toEqual([{ maxBitrate: 40_000, networkPriority: 'high' }]);
    expect(micProd.produceOptions.codecOptions).toEqual(DEFAULT_AUDIO_CODEC_OPTIONS);

    // Webcam gets contentHint='motion' + degradationPreference='maintain-framerate'
    expect(camProd.track?.contentHint).toBe('motion');
    expect(camProd.rtpSender.params.degradationPreference).toBe('maintain-framerate');

    // Screen share gets contentHint='detail' + degradationPreference='maintain-resolution'
    expect(screenProd.track?.contentHint).toBe('detail');
    expect(screenProd.rtpSender.params.degradationPreference).toBe('maintain-resolution');

    await client.destroy();
  });
});

describe('NetworkAdaptationController hysteresis & stats extraction', () => {
  test('classifyNetworkQuality and extractTransportStats compute delta packet loss, RTT, and bitrate accurately', () => {
    expect(
      classifyNetworkQuality({
        uplinkScore: 9,
        downlinkScore: 9,
        rttMs: 45,
        packetLossPct: 0.5,
        availableOutgoingBitrateKbps: 1800,
      }),
    ).toBe('good');

    // Each constrained threshold independently triggers 'constrained'
    expect(
      classifyNetworkQuality({
        uplinkScore: null,
        downlinkScore: null,
        rttMs: 320,
        packetLossPct: 0,
        availableOutgoingBitrateKbps: 1200,
      }),
    ).toBe('constrained');
    expect(
      classifyNetworkQuality({
        uplinkScore: null,
        downlinkScore: null,
        rttMs: 40,
        packetLossPct: 4.5,
        availableOutgoingBitrateKbps: 1200,
      }),
    ).toBe('constrained');
    expect(
      classifyNetworkQuality({
        uplinkScore: 5,
        downlinkScore: null,
        rttMs: 40,
        packetLossPct: 0,
        availableOutgoingBitrateKbps: 1200,
      }),
    ).toBe('constrained');
    expect(
      classifyNetworkQuality({
        uplinkScore: null,
        downlinkScore: null,
        rttMs: 40,
        packetLossPct: 0,
        availableOutgoingBitrateKbps: 500,
      }),
    ).toBe('constrained');

    // Each poor threshold independently triggers 'poor'
    expect(
      classifyNetworkQuality({
        uplinkScore: null,
        downlinkScore: null,
        rttMs: 600,
        packetLossPct: 0,
        availableOutgoingBitrateKbps: 1200,
      }),
    ).toBe('poor');
    expect(
      classifyNetworkQuality({
        uplinkScore: null,
        downlinkScore: null,
        rttMs: 40,
        packetLossPct: 12,
        availableOutgoingBitrateKbps: 1200,
      }),
    ).toBe('poor');
    expect(
      classifyNetworkQuality({
        uplinkScore: null,
        downlinkScore: 3,
        rttMs: 40,
        packetLossPct: 0,
        availableOutgoingBitrateKbps: 1200,
      }),
    ).toBe('poor');
    expect(
      classifyNetworkQuality({
        uplinkScore: null,
        downlinkScore: null,
        rttMs: 40,
        packetLossPct: 0,
        availableOutgoingBitrateKbps: 200,
      }),
    ).toBe('poor');

    // Delta packet loss recovery across consecutive RTCStatsReport polls
    const counters = new Map<string, PacketCounterSample>();
    const report1 = new Map<string, Record<string, unknown>>([
      [
        'cp1',
        {
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          currentRoundTripTime: 0.35,
          availableOutgoingBitrate: 550_000,
        },
      ],
      [
        'in1',
        {
          id: 'in1',
          type: 'inbound-rtp',
          packetsReceived: 90,
          packetsLost: 10,
        },
      ],
    ]);
    const m1 = extractTransportStats(report1, counters, 'recv:');
    expect(m1).toEqual({
      hasStats: true,
      rttMs: 350,
      packetLossPct: 10,
      availableOutgoingBitrateKbps: 550,
    });

    // Next poll: 100 new packets received with 0 new packets lost -> delta loss = 0% (recovers cleanly!)
    const report2 = new Map<string, Record<string, unknown>>([
      [
        'cp1',
        {
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          currentRoundTripTime: 0.04,
          availableOutgoingBitrate: 1_800_000,
        },
      ],
      [
        'in1',
        {
          id: 'in1',
          type: 'inbound-rtp',
          packetsReceived: 190,
          packetsLost: 10,
        },
      ],
    ]);
    const m2 = extractTransportStats(report2, counters, 'recv:');
    expect(m2).toEqual({
      hasStats: true,
      rttMs: 40,
      packetLossPct: 0,
      availableOutgoingBitrateKbps: 1800,
    });
  });

  test('downgrades good -> constrained -> poor with 2-tick hysteresis, deactivates r2/r1 layers, caps non-screen consumers, and recovers to good after 4 consecutive clean ticks', async () => {
    const signaling = new MockSignaling();
    const media = new MockTransportHarness();
    wireSignaling(
      signaling,
      makeSnapshot({
        producers: [
          {
            producerId: 'remote_video_a',
            peerId: PEER_A.peerId,
            kind: 'video',
            source: 'webcam',
            paused: false,
          },
          {
            producerId: 'remote_screen_a',
            peerId: PEER_A.peerId,
            kind: 'video',
            source: 'screen',
            paused: false,
          },
          {
            producerId: 'remote_audio_a',
            peerId: PEER_A.peerId,
            kind: 'audio',
            source: 'mic',
            paused: false,
          },
        ],
      }),
    );

    const client = new MeetClient({
      transport: signaling,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      networkAdaptationPollIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-adapt', token: 'tok', audio: true, video: true });

    const sendTr = media.sendTransports[0]!;
    const camProd = sendTr.produced.find((p) => p.appData.source === 'webcam')!;
    const remoteStreams = Object.values(client.getSnapshot().remoteStreams);
    const webcamConsumer = remoteStreams.find((s) => s.source === 'webcam')!;
    const screenConsumer = remoteStreams.find((s) => s.source === 'screen')!;

    expect(client.getSnapshot().networkQuality.level).toBe('good');
    expect(client.getSnapshot().networkQuality.activeSimulcastLayers).toBe(3);

    // Tick 1 constrained (RTT 340ms, bitrate 520 kbps): 1 tick alone MUST NOT downgrade yet!
    sendTr.statsMap = new Map([
      [
        'cp',
        {
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          currentRoundTripTime: 0.34,
          availableOutgoingBitrate: 520_000,
        },
      ],
    ]);
    await client.pollNetworkStats();
    expect(client.getSnapshot().networkQuality.level).toBe('good');
    expect(camProd.rtpSender.params.encodings?.map((e) => e.active)).toEqual([true, true, true]);

    // Tick 2 constrained -> downgrades good -> constrained!
    await client.pollNetworkStats();
    expect(client.getSnapshot().networkQuality.level).toBe('constrained');
    expect(client.getSnapshot().networkQuality.activeSimulcastLayers).toBe(2);
    // r2 deactivated, r0 + r1 stay active
    expect(camProd.rtpSender.params.encodings?.map((e) => ({ rid: e.rid, active: e.active }))).toEqual([
      { rid: 'r0', active: true },
      { rid: 'r1', active: true },
      { rid: 'r2', active: false },
    ]);

    // Non-screen video consumer capped to spatialLayer <= 1, temporalLayer: 1; screen share NOT capped!
    const constrainedLayerCalls = signaling.requests.filter(
      (r) => r.action === 'media.setConsumerPreferredLayers',
    );
    expect(constrainedLayerCalls).toEqual([
      {
        action: 'media.setConsumerPreferredLayers',
        data: { consumerId: webcamConsumer.consumerId, spatialLayer: 1, temporalLayer: 1 },
      },
    ]);
    expect(
      constrainedLayerCalls.some(
        (r) => (r.data as { consumerId: string }).consumerId === screenConsumer.consumerId,
      ),
    ).toBe(false);

    // Tick 3 & 4 poor (12% loss, 620ms RTT, 180 kbps): stays constrained on tick 3, drops to poor on tick 4!
    sendTr.statsMap = new Map([
      [
        'cp',
        {
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          currentRoundTripTime: 0.62,
          availableOutgoingBitrate: 180_000,
        },
      ],
      [
        'ri',
        {
          type: 'remote-inbound-rtp',
          fractionLost: 0.12,
        },
      ],
    ]);
    await client.pollNetworkStats();
    expect(client.getSnapshot().networkQuality.level).toBe('constrained');

    await client.pollNetworkStats();
    expect(client.getSnapshot().networkQuality.level).toBe('poor');
    expect(client.getSnapshot().networkQuality.activeSimulcastLayers).toBe(1);
    // r2 AND r1 deactivated, only r0 (180p/15fps survival layer) stays active!
    expect(camProd.rtpSender.params.encodings?.map((e) => ({ rid: e.rid, active: e.active }))).toEqual([
      { rid: 'r0', active: true },
      { rid: 'r1', active: false },
      { rid: 'r2', active: false },
    ]);

    const poorLayerCalls = signaling.requests.filter(
      (r) => r.action === 'media.setConsumerPreferredLayers',
    );
    expect(poorLayerCalls[poorLayerCalls.length - 1]!.data).toEqual({
      consumerId: webcamConsumer.consumerId,
      spatialLayer: 0,
      temporalLayer: 1,
    });

    // Recovery back to 'good': must hold 'poor' for 3 consecutive clean ticks (no flapping!) and upgrade on tick 4!
    sendTr.statsMap = new Map([
      [
        'cp',
        {
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          currentRoundTripTime: 0.035,
          availableOutgoingBitrate: 2_000_000,
        },
      ],
      [
        'ri',
        {
          type: 'remote-inbound-rtp',
          fractionLost: 0,
        },
      ],
    ]);

    await client.pollNetworkStats();
    expect(client.getSnapshot().networkQuality.level).toBe('poor');
    await client.pollNetworkStats();
    expect(client.getSnapshot().networkQuality.level).toBe('poor');
    await client.pollNetworkStats();
    expect(client.getSnapshot().networkQuality.level).toBe('poor');

    // 4th consecutive good tick -> upgrades cleanly back to 'good'!
    await client.pollNetworkStats();
    expect(client.getSnapshot().networkQuality.level).toBe('good');
    expect(client.getSnapshot().networkQuality.activeSimulcastLayers).toBe(3);
    expect(camProd.rtpSender.params.encodings?.map((e) => ({ rid: e.rid, active: e.active }))).toEqual([
      { rid: 'r0', active: true },
      { rid: 'r1', active: true },
      { rid: 'r2', active: true },
    ]);

    // Consumer preferred layers restored back to full spatialLayer: 2 (uncapped temporal)
    const recoveredCalls = signaling.requests.filter(
      (r) => r.action === 'media.setConsumerPreferredLayers',
    );
    expect(recoveredCalls[recoveredCalls.length - 1]!.data).toEqual({
      consumerId: webcamConsumer.consumerId,
      spatialLayer: 2,
    });

    // Immediate severe drop via media.producerScore <= 3 bypasses 2-tick wait!
    signaling.emitEvent('media.producerScore', { producerId: camProd.id, score: [{ score: 2 }] });
    await sleep(5);
    expect(client.getSnapshot().networkQuality.level).toBe('poor');
    expect(client.getSnapshot().networkQuality.uplinkScore).toBe(2);
    expect(camProd.rtpSender.params.encodings?.map((e) => e.active)).toEqual([true, false, false]);

    await client.destroy();
  });

  test('standalone NetworkAdaptationController prevents flapping when degraded tick interrupts recovery window', async () => {
    const transitions: Array<[NetworkQualityLevel, NetworkQualityLevel]> = [];
    const snapshots: NetworkQualitySnapshot[] = [];

    const controller = new NetworkAdaptationController({
      pollIntervalMs: 0,
      getSendTransport: () => null,
      getRecvTransport: () => null,
      getWebcamProducer: () => null,
      onSnapshotChange: (s) => snapshots.push(s),
      onLevelChange: (next, prev) => {
        transitions.push([prev, next]);
      },
    });

    // Immediate drop on severe score <= 3
    await controller.ingestSample({ uplinkScore: 2, rttMs: 40, packetLossPct: 0 });
    expect(controller.getSnapshot().level).toBe('poor');

    // 3 good ticks, then 1 poor tick resets recovery counter
    await controller.ingestSample({ uplinkScore: 9, rttMs: 40, packetLossPct: 0 });
    await controller.ingestSample({ uplinkScore: 9, rttMs: 40, packetLossPct: 0 });
    await controller.ingestSample({ uplinkScore: 9, rttMs: 40, packetLossPct: 0 });
    expect(controller.getSnapshot().level).toBe('poor');

    await controller.ingestSample({ uplinkScore: 9, rttMs: 600, packetLossPct: 12 });
    expect(controller.getSnapshot().level).toBe('poor');

    // Now needs 4 fresh good ticks again
    for (let i = 0; i < 3; i += 1) {
      await controller.ingestSample({ uplinkScore: 9, rttMs: 40, packetLossPct: 0 });
      expect(controller.getSnapshot().level).toBe('poor');
    }
    await controller.ingestSample({ uplinkScore: 9, rttMs: 40, packetLossPct: 0 });
    expect(controller.getSnapshot().level).toBe('good');

    expect(transitions).toEqual([
      ['good', 'poor'],
      ['poor', 'good'],
    ]);
    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    controller.stop();
  });
});

describe('setLowDataMode & setPreferredVideoPeer', () => {
  test('setLowDataMode pauses incoming remote video consumers (keeping audio active) and resumes cleanly when disabled', async () => {
    const signaling = new MockSignaling();
    const media = new MockTransportHarness();
    wireSignaling(
      signaling,
      makeSnapshot({
        producers: [
          {
            producerId: 'remote_audio_a',
            peerId: PEER_A.peerId,
            kind: 'audio',
            source: 'mic',
            paused: false,
          },
          {
            producerId: 'remote_video_a',
            peerId: PEER_A.peerId,
            kind: 'video',
            source: 'webcam',
            paused: false,
          },
          {
            producerId: 'remote_video_b',
            peerId: PEER_B.peerId,
            kind: 'video',
            source: 'webcam',
            paused: false,
          },
        ],
      }),
    );

    const client = new MeetClient({
      transport: signaling,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      networkAdaptationPollIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'room-adapt', token: 'tok', audio: true, video: true });

    const streams = Object.values(client.getSnapshot().remoteStreams);
    const audioA = streams.find((s) => s.producerId === 'remote_audio_a')!;
    const videoA = streams.find((s) => s.producerId === 'remote_video_a')!;
    const videoB = streams.find((s) => s.producerId === 'remote_video_b')!;

    // Boost PEER_A video consumer priority to 200, PEER_B to 64
    await client.setPreferredVideoPeer(PEER_A.peerId);
    const prioCalls = signaling.requests.filter((r) => r.action === 'media.setConsumerPriority');
    expect(prioCalls).toEqual([
      { action: 'media.setConsumerPriority', data: { consumerId: videoA.consumerId, priority: 200 } },
      { action: 'media.setConsumerPriority', data: { consumerId: videoB.consumerId, priority: 64 } },
    ]);

    // Reset preferred peer to null restores default balanced priority (128)
    await client.setPreferredVideoPeer(null);
    const allPrioCalls = signaling.requests.filter((r) => r.action === 'media.setConsumerPriority');
    expect(allPrioCalls.slice(2)).toEqual([
      { action: 'media.setConsumerPriority', data: { consumerId: videoA.consumerId, priority: 128 } },
      { action: 'media.setConsumerPriority', data: { consumerId: videoB.consumerId, priority: 128 } },
    ]);

    // Enable Low-Data Mode
    await client.setLowDataMode(true);
    expect(client.getSnapshot().networkQuality.lowDataMode).toBe(true);
    // Remote video consumers paused; audio stays active; local webcam stays untouched!
    expect(client.getSnapshot().remoteStreams[videoA.consumerId]!.paused).toBe(true);
    expect(client.getSnapshot().remoteStreams[videoB.consumerId]!.paused).toBe(true);
    expect(client.getSnapshot().remoteStreams[audioA.consumerId]!.paused).toBe(false);
    expect(client.getSnapshot().camOff).toBe(false);

    const pauseCalls = signaling.requests.filter((r) => r.action === 'media.pauseConsumer');
    expect(pauseCalls.map((c) => (c.data as { consumerId: string }).consumerId).sort()).toEqual(
      [videoA.consumerId, videoB.consumerId].sort(),
    );

    // A newly arriving remote video producer during Low-Data Mode stays paused (0 kbps)!
    signaling.emitEvent('media.newProducer', {
      producerId: 'remote_video_late',
      peerId: PEER_B.peerId,
      kind: 'video',
      source: 'screen',
      paused: false,
    });
    await sleep(15);
    const lateStream = Object.values(client.getSnapshot().remoteStreams).find(
      (s) => s.producerId === 'remote_video_late',
    )!;
    expect(lateStream).toBeDefined();
    expect(lateStream.paused).toBe(true);

    // Disable Low-Data Mode -> all 3 remote video consumers resume cleanly
    const resumeBefore = signaling.requests.filter((r) => r.action === 'media.resumeConsumer').length;
    await client.setLowDataMode(false);
    expect(client.getSnapshot().networkQuality.lowDataMode).toBe(false);
    expect(client.getSnapshot().remoteStreams[videoA.consumerId]!.paused).toBe(false);
    expect(client.getSnapshot().remoteStreams[videoB.consumerId]!.paused).toBe(false);
    expect(client.getSnapshot().remoteStreams[lateStream.consumerId]!.paused).toBe(false);
    const resumeAfter = signaling.requests.filter((r) => r.action === 'media.resumeConsumer').length;
    expect(resumeAfter - resumeBefore).toBe(3);

    await client.destroy();
  });
});

describe('Client-core rich chat (replyTo + chat.typing)', () => {
  test('forwards replyTo in encrypted & plaintext chat.send, throttles sendTyping(true), emits false immediately, and auto-expires / clears typingPeers with zero timer leaks', async () => {
    const serverEcdh = await generateEcdhKeyPair();
    let serverAesKey: CryptoKey | null = null;
    const capturedChatSends: any[] = [];

    const signaling = new MockSignaling();
    const media = new MockTransportHarness();
    wireSignaling(signaling, async (data) => {
      serverAesKey = await deriveSessionAesKey({
        privateKey: serverEcdh.privateKey,
        peerPublicKeyRaw: data.clientPublicKey,
        salt: 'room-adapt:sess-chat-1',
      });
      return makeSnapshot({
        sessionId: 'sess-chat-1',
        serverPublicKey: serverEcdh.publicKeyRaw,
        encryptionKeyId: 'kid-chat-1',
      });
    });

    signaling.onRequest('chat.send', (d) => {
      capturedChatSends.push(d);
      return { ok: true };
    });

    const client = new MeetClient({
      transport: signaling,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      networkAdaptationPollIntervalMs: 0,
      typingPeerExpiryMs: 60,
      typingSendThrottleMs: 120,
      enableEncryption: true,
    });

    await client.join({ roomId: 'room-adapt', token: 'tok' });

    // 1. Encrypted replyTo is sealed inside AES-256-GCM envelope
    const replyTo: ChatReplyPreview = {
      messageId: 'm-orig',
      senderDisplayName: 'Patient Sam',
      textPreview: 'Is the prescription ready?',
      attachmentCount: 0,
    };
    await client.sendChatMessage({ text: 'Yes, sent to your pharmacy!', replyTo });
    expect(capturedChatSends).toHaveLength(1);
    expect(capturedChatSends[0].replyTo).toBeUndefined(); // not leaked in plaintext
    const decrypted = await decryptEnvelope<{ text: string; replyTo: ChatReplyPreview }>({
      key: serverAesKey!,
      envelope: capturedChatSends[0].envelope,
      expectedAad: 'room-adapt',
    });
    expect(decrypted.text).toBe('Yes, sent to your pharmacy!');
    expect(decrypted.replyTo).toEqual(replyTo);

    // 2. Incoming encrypted chat.message with replyTo decodes cleanly into state.messages
    const incomingEnvelope = await encryptEnvelope({
      key: serverAesKey!,
      kid: 'kid-chat-1',
      payload: {
        text: 'Thank you!',
        attachments: [],
        replyTo: {
          messageId: 'm-dr-1',
          senderDisplayName: 'Dr. Ada',
          textPreview: 'Yes, sent to your pharmacy!',
        },
      },
      aad: 'room-adapt',
    });

    // 3. sendTyping(true) throttles rapid keystrokes, sendTyping(false) emits immediately
    await client.sendTyping(true);
    await client.sendTyping(true);
    await client.sendTyping(true);
    expect(signaling.requests.filter((r) => r.action === 'chat.typing')).toEqual([
      { action: 'chat.typing', data: { isTyping: true } },
    ]);

    await client.sendTyping(false);
    expect(signaling.requests.filter((r) => r.action === 'chat.typing')).toEqual([
      { action: 'chat.typing', data: { isTyping: true } },
      { action: 'chat.typing', data: { isTyping: false } },
    ]);

    // 4. Incoming chat.typing populates typingPeers and clears when peer sends chat.message
    signaling.emitEvent('chat.typing', {
      peerId: PEER_A.peerId,
      displayName: PEER_A.displayName,
      isTyping: true,
      timestamp: Date.now(),
    });
    expect(client.getSnapshot().typingPeers[PEER_A.peerId]?.displayName).toBe('Patient Sam');

    // Message from PEER_A immediately clears PEER_A from typingPeers
    signaling.emitEvent('chat.message', {
      messageId: 'm-from-a',
      roomId: 'room-adapt',
      senderPeerId: PEER_A.peerId,
      senderParticipantId: PEER_A.participantId,
      senderDisplayName: PEER_A.displayName,
      createdAt: Date.now(),
      envelope: incomingEnvelope,
    });
    await sleep(15);
    expect(client.getSnapshot().typingPeers[PEER_A.peerId]).toBeUndefined();
    expect(client.getSnapshot().messages[0]!.replyTo?.messageId).toBe('m-dr-1');

    // 5. Auto-expiry clears stale typing peer after typingPeerExpiryMs (60ms in test)
    signaling.emitEvent('chat.typing', {
      peerId: PEER_B.peerId,
      displayName: PEER_B.displayName,
      isTyping: true,
      timestamp: Date.now(),
    });
    expect(client.getSnapshot().typingPeers[PEER_B.peerId]?.displayName).toBe('Nurse Alex');
    await sleep(85);
    expect(client.getSnapshot().typingPeers[PEER_B.peerId]).toBeUndefined();

    // 6. peer.left clears typing peer immediately
    signaling.emitEvent('chat.typing', {
      peerId: PEER_A.peerId,
      displayName: PEER_A.displayName,
      isTyping: true,
      timestamp: Date.now(),
    });
    expect(client.getSnapshot().typingPeers[PEER_A.peerId]).toBeDefined();
    signaling.emitEvent('peer.left', { peerId: PEER_A.peerId });
    expect(client.getSnapshot().typingPeers[PEER_A.peerId]).toBeUndefined();

    // 7. leave() clears any active typing peers cleanly
    signaling.emitEvent('chat.typing', {
      peerId: PEER_B.peerId,
      displayName: PEER_B.displayName,
      isTyping: true,
      timestamp: Date.now(),
    });
    expect(Object.keys(client.getSnapshot().typingPeers)).toEqual([PEER_B.peerId]);
    await client.leave();
    expect(client.getSnapshot().typingPeers).toEqual({});

    await client.destroy();
  });
});

/**
 * A link of a given capacity, reported the way Chrome does: the bandwidth estimate only grows while
 * there is video to grow with, settles near 200 kbps without any, and the receiver's last loss
 * report on a stopped stream stays in the stats.
 */
class SimulatedLink {
  capacityKbps = 5_000;
  /** The media server reports the worst loss of anyone listening as our microphone's. */
  reportedMicLoss = 0;
  private estimate = 2_000;
  private packets = { audio: 0, video: 0 };
  private videoLoss = 0;

  constructor(
    private readonly client: MeetClient,
    private readonly media: MockTransportHarness,
  ) {}

  private activeLayers(): number {
    const webcam = this.media.sendTransports[0]!.produced.find((p) => p.kind === 'video');
    if (!webcam || webcam.closed || webcam.paused) return 0;
    const { encodings = [] } = webcam.rtpSender!.getParameters!() as RtpSenderParametersLike;
    return encodings.filter((e) => e.active !== false).length;
  }

  async tick(count = 1): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      const layers = this.activeLayers();
      const ceiling = layers === 0 ? 200 : layers === 1 ? 235 : 5_000;
      this.estimate = Math.min(this.capacityKbps, ceiling, Math.max(this.estimate * 1.6, 60));
      const wanted = 40 + (layers > 0 ? 100 : 0);
      const congested = wanted > this.capacityKbps;
      this.packets.audio += 125;
      if (layers > 0) {
        this.packets.video += 100;
        this.videoLoss = congested ? 0.3 : 0;
      }
      this.media.sendTransports[0]!.statsMap = new Map<string, Record<string, unknown>>([
        ['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: congested ? 0.9 : 0.05, availableOutgoingBitrate: this.estimate * 1000 }],
        ['oa', { id: 'oa', type: 'outbound-rtp', kind: 'audio', ssrc: 1, packetsSent: this.packets.audio }],
        ['ov', { id: 'ov', type: 'outbound-rtp', kind: 'video', ssrc: 2, packetsSent: this.packets.video }],
        ['ra', { id: 'ra', type: 'remote-inbound-rtp', kind: 'audio', ssrc: 1, fractionLost: congested ? 0.2 : this.reportedMicLoss }],
        ['rv', { id: 'rv', type: 'remote-inbound-rtp', kind: 'video', ssrc: 2, fractionLost: this.videoLoss }],
      ]);
      await this.client.pollNetworkStats();
      await sleep(0);
    }
  }
}

describe('MS-04: audio only on a weak network', () => {
  async function startCall(options: Partial<ConstructorParameters<typeof MeetClient>[0]> = {}) {
    const signaling = new MockSignaling();
    const media = new MockTransportHarness();
    const remote = (producerId: string, kind: 'audio' | 'video', source: 'mic' | 'webcam') => ({
      producerId,
      peerId: PEER_A.peerId,
      kind,
      source,
      paused: false,
    });
    wireSignaling(
      signaling,
      makeSnapshot({
        producers: [
          remote('remote_audio_a', 'audio', 'mic'),
          remote('remote_video_a', 'video', 'webcam'),
        ],
      }),
    );
    const client = new MeetClient({
      transport: signaling,
      mediaAdapter: media.adapter,
      heartbeatIntervalMs: 0,
      networkAdaptationPollIntervalMs: 0,
      enableEncryption: false,
      ...options,
    });
    const changes: AudioOnlyChange[] = [];
    client.on(AUDIO_ONLY_CHANGED_EVENT, (change) => changes.push(change as AudioOnlyChange));
    await client.join({ roomId: 'room-adapt', token: 'tok', audio: true, video: true });
    const stream = (producerId: string) =>
      Object.values(client.getSnapshot().remoteStreams).find((s) => s.producerId === producerId)!;
    const reports = () =>
      signaling.requests.filter((r) => r.action === 'media.setAudioOnly').map((r) => r.data);
    const webcamLayers = () =>
      (
        media.sendTransports[0]!.produced
          .find((p) => p.kind === 'video' && !p.closed)!
          .rtpSender!.getParameters!() as RtpSenderParametersLike
      ).encodings!.map((e) => e.active !== false);
    return {
      client,
      signaling,
      media,
      changes,
      stream,
      reports,
      webcamLayers,
      link: new SimulatedLink(client, media),
    };
  }

  test('a call drops to audio only by itself, says why, and gets its video back when the network recovers', async () => {
    const { client, signaling, changes, stream, reports, webcamLayers, link } = await startCall();
    await link.tick(6);
    expect(changes).toEqual([]);

    link.capacityKbps = 90;
    await link.tick(3);
    // Weak for a moment is not enough: the lowest layer gets its chance first
    expect(client.getSnapshot().networkQuality.level).toBe('poor');
    expect(client.getSnapshot().audioOnly.active).toBe(false);
    await link.tick(4);
    expect(client.getSnapshot().audioOnly).toEqual({ active: true, reason: 'network' });
    expect(changes).toEqual([{ audioOnly: true, reason: 'network' }]);
    expect(reports()).toEqual([{ audioOnly: true, reason: 'network' }]);
    expect(webcamLayers()).toEqual([false, false, false]);
    expect(stream('remote_video_a').paused).toBe(true);
    expect(stream('remote_audio_a').paused).toBe(false);
    // Others see the camera as off, while the camera itself and its preview stay ready
    expect(signaling.requests.some((r) => r.action === 'media.pauseProducer')).toBe(true);
    expect(client.getSnapshot().camOff).toBe(false);
    expect(client.getSnapshot().localTracks.webcam!.enabled).toBe(true);

    // Audio alone fits, so the level looks fine, but video still doesn't: the screen never flickers
    await link.tick(40);
    expect(client.getSnapshot().networkQuality.level).toBe('good');
    expect(changes).toHaveLength(1);
    expect(stream('remote_video_a').paused).toBe(true);

    link.capacityKbps = 5_000;
    await link.tick(60);
    expect(client.getSnapshot().audioOnly).toEqual({ active: false, reason: null });
    expect(changes).toEqual([
      { audioOnly: true, reason: 'network' },
      { audioOnly: false, reason: 'network' },
    ]);
    expect(reports()).toHaveLength(2);
    expect(stream('remote_video_a').paused).toBe(false);
    expect(client.getSnapshot().networkQuality.level).toBe('good');
    expect(webcamLayers()).toEqual([true, true, true]);
    await client.destroy();
  });

  test('a network that recovers soon brings video back within about half a minute', async () => {
    const { client, link } = await startCall();
    link.capacityKbps = 90;
    await link.tick(8);
    expect(client.getSnapshot().audioOnly.active).toBe(true);
    link.capacityKbps = 5_000;
    let ticks = 0;
    while (client.getSnapshot().audioOnly.active && ticks < 40) {
      await link.tick();
      ticks += 1;
    }
    expect(ticks * DEFAULT_NETWORK_POLL_INTERVAL_MS).toBeLessThanOrEqual(40_000);
    await client.destroy();
  });

  test('a short dip does not leave a healthy call stuck on a low estimate and then without video', async () => {
    const { client, changes, link } = await startCall();
    await link.tick(4);
    link.capacityKbps = 90;
    await link.tick(3);
    expect(client.getSnapshot().networkQuality.level).toBe('poor');
    link.capacityKbps = 5_000;
    await link.tick(20);
    expect(client.getSnapshot().networkQuality.level).toBe('good');
    expect(changes).toEqual([]);
    await client.destroy();
  });

  test('with the camera off, a low estimate does not count as a weak network', async () => {
    const { client, link } = await startCall();
    link.capacityKbps = 90;
    await link.tick(3);
    expect(client.getSnapshot().networkQuality.level).toBe('poor');
    await client.disableCam();
    link.capacityKbps = 5_000;
    await link.tick(6);
    expect(client.getSnapshot().networkQuality.availableOutgoingBitrateKbps).toBe(200);
    expect(client.getSnapshot().networkQuality.level).toBe('good');
    await client.destroy();
  });

  test("the person's choice holds: video on for a minute, audio only until they end it", async () => {
    const { client, changes, reports, webcamLayers, link } = await startCall();
    link.capacityKbps = 90;
    await link.tick(8);
    await client.setAudioOnly(false);
    await link.tick(20);
    expect(client.getSnapshot().audioOnly.active).toBe(false);
    await link.tick(10);
    expect(client.getSnapshot().audioOnly).toEqual({ active: true, reason: 'network' });

    link.capacityKbps = 5_000;
    await client.setAudioOnly(true);
    await link.tick(80);
    expect(client.getSnapshot().audioOnly).toEqual({ active: true, reason: 'user' });

    // A camera switched on meanwhile, or data saver, doesn't let video through
    await client.disableCam();
    await client.enableCam();
    expect(webcamLayers()).toEqual([false, false, false]);
    await client.setLowDataMode(true);
    await client.setAudioOnly(false);
    expect(Object.values(client.getSnapshot().remoteStreams).find((s) => s.kind === 'video')!.paused).toBe(true);
    await client.setLowDataMode(false);
    expect(Object.values(client.getSnapshot().remoteStreams).find((s) => s.kind === 'video')!.paused).toBe(false);
    expect(webcamLayers()).toContain(true);
    expect(changes.at(-1)).toEqual({ audioOnly: false, reason: 'user' });
    expect(reports().at(-1)).toEqual({ audioOnly: false, reason: 'user' });
    await client.destroy();
  });

  test('holding the call during audio only does not bring video back', async () => {
    const { client, signaling, webcamLayers } = await startCall();
    await client.setAudioOnly(true);
    await client.setHeld(true);
    signaling.requests.length = 0;
    await client.setHeld(false);
    const video = client.getSnapshot().localTracks.webcam!;
    expect(video.enabled).toBe(true);
    expect(webcamLayers()).toEqual([false, false, false]);
    const resumed = signaling.requests.filter((r) => r.action === 'media.resumeProducer');
    expect(resumed).toHaveLength(1);
    await client.destroy();
  });

  /** Loss as the browser reports it: on what we receive from the other side, and on our own mic. */
  async function lossyCall(
    lossAtServer: ((producerIds: string[]) => unknown) | null,
    seen: { received?: number; mic?: number },
  ) {
    const call = await startCall();
    const { signaling, media, link } = call;
    if (lossAtServer) {
      signaling.onRequest('media.getProducerLoss', (d) => ({ loss: lossAtServer(d.producerIds) }));
    }
    const remote = media.recvTransports[0]!.consumed.find((c) => c.kind === 'audio')!;
    const ssrc = remote.rtpParameters!.encodings![0]!.ssrc!;
    link.reportedMicLoss = seen.mic ?? 0;
    let received = 0;
    let lost = 0;
    const tick = async (count: number) => {
      for (let i = 0; i < count; i += 1) {
        received += 125 - (seen.received ?? 0);
        lost += seen.received ?? 0;
        media.recvTransports[0]!.statsMap = new Map([
          ['ia', { id: 'ia', type: 'inbound-rtp', kind: 'audio', ssrc, packetsReceived: received, packetsLost: lost }],
        ]);
        await link.tick();
      }
    };
    const asked = () => signaling.requests.filter((r) => r.action === 'media.getProducerLoss');
    return { ...call, tick, asked };
  }

  test("the other side's weak uplink leaves gaps in what we receive: that isn't our network", async () => {
    const call = await lossyCall(() => ({ remote_audio_a: 31 }), { received: 45 });
    await call.tick(12);
    expect(call.asked()[0]!.data).toEqual({ producerIds: ['remote_audio_a'] });
    expect(call.client.getSnapshot().networkQuality.level).toBe('good');
    expect(call.client.getSnapshot().audioOnly.active).toBe(false);
    expect(call.reports()).toEqual([]);
    await call.client.destroy();
  });

  test("the other side's weak downlink is reported on our microphone: that isn't our network", async () => {
    const call = await lossyCall((ids) => Object.fromEntries(ids.map((id) => [id, 0])), { mic: 0.35 });
    await call.tick(12);
    expect(call.asked()[0]!.data).toEqual({ producerIds: ['prod_1'] });
    expect(call.client.getSnapshot().networkQuality.level).toBe('good');
    expect(call.client.getSnapshot().audioOnly.active).toBe(false);
    await call.client.destroy();
  });

  test('loss on our own link counts, both ways, and also when the server cannot tell', async () => {
    for (const [answer, seen] of [
      [() => ({ remote_audio_a: 0 }), { received: 45 }],
      [() => ({ prod_1: 33 }), { mic: 0.35 }],
      [() => ({}), { received: 45 }],
      [
        () => {
          throw new MeetProtocolError('INTERNAL_ERROR', 'no media worker');
        },
        { received: 45 },
      ],
    ] as const) {
      const call = await lossyCall(answer, seen);
      await call.tick(12);
      expect(call.client.getSnapshot().networkQuality.level).toBe('poor');
      expect(call.client.getSnapshot().audioOnly).toEqual({ active: true, reason: 'network' });
      expect(call.asked().length).toBeGreaterThan(5);
      await call.client.destroy();
    }
  });

  test('a clean call asks the server nothing, and an older server is asked once', async () => {
    const clean = await lossyCall(() => ({}), {});
    await clean.tick(12);
    expect(clean.asked()).toEqual([]);
    await clean.client.destroy();

    const old = await lossyCall(
      () => {
        throw new MeetProtocolError('UNKNOWN_ACTION', 'Unknown action');
      },
      { received: 45 },
    );
    await old.tick(12);
    expect(old.asked()).toHaveLength(1);
    expect(old.client.getSnapshot().audioOnly.active).toBe(true);
    await old.client.destroy();
  });

  test('an answer that comes after the call ended changes nothing', async () => {
    let answer: (loss: unknown) => void = () => {};
    const call = await lossyCall(() => ({}), { received: 45 });
    call.signaling.onRequest('media.getProducerLoss', () => new Promise((r) => (answer = r)));
    const polling = call.tick(1);
    await sleep(5);
    expect(call.asked()).toHaveLength(1);
    await call.client.leave();
    answer({ loss: {} });
    await polling;
    expect(call.client.getSnapshot().networkQuality.packetLossPct).toBeNull();
    await call.client.destroy();
  });

  test('the app can keep video off after a recovery, or turn the switch off altogether', async () => {
    const manual = await startCall({ audioOnlyOnWeakNetwork: { recover: 'manual' } });
    manual.link.capacityKbps = 90;
    await manual.link.tick(8);
    manual.link.capacityKbps = 5_000;
    await manual.link.tick(60);
    expect(manual.client.getSnapshot().audioOnly.active).toBe(true);
    expect(manual.client.getSnapshot().networkQuality.level).toBe('good');
    await manual.client.setAudioOnly(false);
    expect(manual.client.getSnapshot().audioOnly.active).toBe(false);
    await manual.client.destroy();

    const off = await startCall({ audioOnlyOnWeakNetwork: false });
    off.link.capacityKbps = 90;
    await off.link.tick(40);
    expect(off.changes).toEqual([]);
    await off.client.destroy();
  });

  test('a switch while signaling is down reaches the server after the reconnect', async () => {
    const { client, signaling, reports, link } = await startCall();
    const internal = signaling as unknown as { _state: SignalingConnectionState };
    const goTo = (state: SignalingConnectionState) => {
      internal._state = state;
      for (const h of (signaling as unknown as { stateHandlers: Set<SignalingStateHandler> }).stateHandlers) h(state);
    };
    signaling.onRequest('session.resume', () =>
      makeSnapshot({
        producers: [
          { producerId: 'remote_audio_a', peerId: PEER_A.peerId, kind: 'audio', source: 'mic', paused: false },
          { producerId: 'remote_video_a', peerId: PEER_A.peerId, kind: 'video', source: 'webcam', paused: false },
        ],
      }),
    );
    goTo('reconnecting');
    link.capacityKbps = 90;
    await link.tick(8);
    expect(client.getSnapshot().audioOnly.active).toBe(true);
    expect(reports()).toEqual([]);
    signaling.requests.length = 0;
    goTo('connected');
    await sleep(20);
    expect(reports()).toEqual([{ audioOnly: true, reason: 'network' }]);
    expect(signaling.requests.map((r) => r.action)).toContain('media.pauseProducer');
    expect(signaling.requests.map((r) => r.action)).toContain('media.pauseConsumer');
    await client.destroy();
  });
});
