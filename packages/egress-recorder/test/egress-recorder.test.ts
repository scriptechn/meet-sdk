import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { MediaPlaneDriver, RecordingArtifact } from '@scriptechn/meet-protocol';
import {
  DEFAULT_RECORDERS_HASH_KEY,
  DEFAULT_RECORDING_EVENTS_CHANNEL,
  LEGACY_RECORDING_EVENTS_CHANNEL,
  buildRecorderRtpCapabilities,
  createRecorderEgressDriver,
  extractRoomIdFromPrefix,
  mapToRecorderStopReason,
  mapToRecorderTrackKind,
  normalizeRecordingArtifact,
  type RecorderRedisCommandClientLike,
  type RecorderRedisSubClientLike,
  type RecorderSocketFactory,
  type RecorderSocketLike,
} from '../src/index.js';

interface RecordedRequest {
  method: string;
  data: Record<string, unknown>;
}

/**
 * Faithful mock of `ghcr.io/scriptechn/mediasoup-recorder:1` Socket.IO v5 control server:
 * - Emits `notification { method: 'recorderReady', data: { load } }` on connect
 * - Accepts `request { method, data }` with 2-argument ack `(serverError, response)`
 * - Emits `notification { method: 'needKeyFrame' | 'captureEnded', data }`
 */
class MockRecorderSocket extends EventEmitter implements RecorderSocketLike {
  connected = true;
  disconnected = false;
  readonly requests: RecordedRequest[] = [];
  private portSeq = 0;

  constructor(options?: { rejectAuth?: boolean; serverErrorFor?: Record<string, string> }) {
    super();
    this.serverErrorFor = options?.serverErrorFor ?? {};
    queueMicrotask(() => {
      if (this.disconnected) return;
      if (options?.rejectAuth) {
        this.connected = false;
        super.emit('disconnect', 'io server disconnect');
        return;
      }
      super.emit('notification', { method: 'recorderReady', data: { load: 0.1 } });
    });
  }

  private readonly serverErrorFor: Record<string, string>;

  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'request') {
      const envelope = (args[0] ?? {}) as { method?: string; data?: Record<string, unknown> };
      const ack = args[args.length - 1];
      const method = String(envelope.method ?? '');
      const data = (envelope.data ?? {}) as Record<string, unknown>;
      this.requests.push({ method, data });

      if (typeof ack === 'function') {
        const forcedError = this.serverErrorFor[method];
        if (forcedError) {
          ack(forcedError, null);
        } else if (method === 'capture.allocateTrack') {
          this.portSeq += 1;
          ack(null, {
            ip: '127.0.0.1',
            port: 41000 + this.portSeq * 2,
            rtcpPort: 41001 + this.portSeq * 2,
            load: 0.2,
          });
        } else {
          ack(null, { ok: true, load: 0.15 });
        }
      }
      return true;
    }
    return super.emit(event, ...args);
  }

  triggerNotification(method: string, data: Record<string, unknown>): void {
    super.emit('notification', { method, data });
  }

  disconnect(): void {
    this.connected = false;
    this.disconnected = true;
  }
}

function createMockMediaDriver(): {
  driver: MediaPlaneDriver;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  closedTransports: string[];
  closedConsumers: string[];
  keyFrameConsumers: string[];
  preferredLayerCalls: Array<{ consumerId: string; spatialLayer: number; temporalLayer?: number }>;
} {
  let seq = 0;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const closedTransports: string[] = [];
  const closedConsumers: string[] = [];
  const keyFrameConsumers: string[] = [];
  const preferredLayerCalls: Array<{
    consumerId: string;
    spatialLayer: number;
    temporalLayer?: number;
  }> = [];

  const record = (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
  };

  const driver: MediaPlaneDriver = {
    mode: 'embedded',
    async listHealthyNodes() {
      return [];
    },
    async createRouter() {
      return { nodeId: 'n1', routerId: 'r1', rtpCapabilities: {} };
    },
    async closeRouter() {},
    async getRouterRtpCapabilities(p) {
      record('getRouterRtpCapabilities', p);
      return {
        codecs: [
          {
            kind: 'audio',
            mimeType: 'audio/opus',
            clockRate: 48000,
            channels: 2,
            preferredPayloadType: 100,
            rtcpFeedback: [{ type: 'transport-cc' }, { type: 'nack' }],
          },
          {
            kind: 'video',
            mimeType: 'video/VP8',
            clockRate: 90000,
            preferredPayloadType: 101,
            rtcpFeedback: [
              { type: 'transport-cc' },
              { type: 'goog-remb' },
              { type: 'nack' },
              { type: 'nack', parameter: 'pli' },
            ],
          },
          {
            kind: 'video',
            mimeType: 'video/rtx',
            clockRate: 90000,
            preferredPayloadType: 102,
            parameters: { apt: 101 },
          },
        ],
        headerExtensions: [
          { kind: 'video', uri: 'urn:3gpp:video-orientation', preferredId: 4 },
          { kind: 'video', uri: 'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01', preferredId: 5 },
        ],
      };
    },
    async createWebRtcTransport() {
      throw new Error('not used');
    },
    async connectWebRtcTransport() {},
    async restartIce() {
      return {};
    },
    async closeTransport(p) {
      record('closeTransport', p);
      closedTransports.push(p.transportId);
    },
    async produce() {
      return { producerId: 'p' };
    },
    async closeProducer() {},
    async pauseProducer() {},
    async resumeProducer() {},
    async consume(p) {
      record('consume', p);
      seq += 1;
      const isAudio = p.producerId.includes('audio');
      return {
        id: `cons-${seq}`,
        producerId: p.producerId,
        kind: isAudio ? 'audio' : 'video',
        rtpParameters: isAudio
          ? {
              codecs: [{ mimeType: 'audio/opus', payloadType: 100, clockRate: 48000, channels: 2 }],
              encodings: [{ ssrc: 1000 + seq }],
              headerExtensions: [],
            }
          : {
              codecs: [{ mimeType: 'video/VP8', payloadType: 101, clockRate: 90000 }],
              encodings: [{ ssrc: 2000 + seq }],
              headerExtensions: [{ uri: 'urn:3gpp:video-orientation', id: 4 }],
            },
        type: isAudio ? 'simple' : 'simulcast',
        producerPaused: false,
      };
    },
    async closeConsumer(p) {
      record('closeConsumer', p);
      closedConsumers.push(p.consumerId);
    },
    async pauseConsumer() {},
    async resumeConsumer(p) {
      record('resumeConsumer', p);
    },
    async setConsumerPreferredLayers(p) {
      record('setConsumerPreferredLayers', p);
      preferredLayerCalls.push({
        consumerId: p.consumerId,
        spatialLayer: p.spatialLayer,
        temporalLayer: p.temporalLayer,
      });
    },
    async setConsumerPriority() {},
    async requestConsumerKeyFrame(p) {
      record('requestConsumerKeyFrame', p);
      keyFrameConsumers.push(p.consumerId);
    },
    async createPlainTransport(p) {
      record('createPlainTransport', p);
      seq += 1;
      return {
        id: `ptr-${seq}`,
        ip: '127.0.0.1',
        port: 40100 + seq * 2,
        rtcpPort: 40101 + seq * 2,
      };
    },
    async connectPlainTransport(p) {
      record('connectPlainTransport', p);
    },
    async pipeProducerToRouter() {
      return { pipedProducerId: 'pp' };
    },
    async close() {},
  };

  return {
    driver,
    calls,
    closedTransports,
    closedConsumers,
    keyFrameConsumers,
    preferredLayerCalls,
  };
}

describe('RecorderEgressDriver (mediasoup-recorder:1 protocol)', () => {
  test('buildRecorderRtpCapabilities strips RTX and BWE feedback and keeps only video-orientation extension', () => {
    const caps = buildRecorderRtpCapabilities({
      codecs: [
        {
          kind: 'audio',
          mimeType: 'audio/opus',
          clockRate: 48000,
          channels: 2,
          rtcpFeedback: [{ type: 'transport-cc' }],
        },
        {
          kind: 'video',
          mimeType: 'video/VP8',
          clockRate: 90000,
          rtcpFeedback: [{ type: 'transport-cc' }, { type: 'goog-remb' }],
        },
        {
          kind: 'video',
          mimeType: 'video/rtx',
          clockRate: 90000,
          parameters: { apt: 101 },
        },
      ],
      headerExtensions: [
        { kind: 'video', uri: 'urn:3gpp:video-orientation', preferredId: 4 },
        { kind: 'audio', uri: 'urn:ietf:params:rtp-hdrext:ssrc-audio-level', preferredId: 1 },
      ],
    });

    const codecs = caps.codecs as Array<{ mimeType: string; rtcpFeedback: unknown[] }>;
    expect(codecs.map((c) => c.mimeType)).toEqual(['audio/opus', 'video/VP8']);
    expect(codecs[0]?.rtcpFeedback).toEqual([{ type: 'nack' }]);
    expect(codecs[1]?.rtcpFeedback).toEqual([
      { type: 'nack' },
      { type: 'nack', parameter: 'pli' },
      { type: 'ccm', parameter: 'fir' },
    ]);
    expect(caps.headerExtensions).toEqual([
      { kind: 'video', uri: 'urn:3gpp:video-orientation', preferredId: 4 },
    ]);
  });

  test('maps track kinds and stop reasons to exact mediasoup-recorder:1 wire enums', () => {
    expect(mapToRecorderTrackKind('audio', 'mic')).toBe('mic');
    expect(mapToRecorderTrackKind('video', 'webcam')).toBe('webcam');
    expect(mapToRecorderTrackKind('video', 'screen')).toBe('screen');
    expect(mapToRecorderStopReason('server_lost')).toBe('room_server_lost');
    expect(mapToRecorderStopReason('consent_denied')).toBe('user');
    expect(mapToRecorderStopReason('media_node_lost')).toBe('media_node_lost');
  });

  test('speaks real mediasoup-recorder:1 protocol: recorderReady, request envelopes, PlainTransport wiring, needKeyFrame, releaseTrack, and 0:recording-events audio.m4a normalization', async () => {
    const connectCalls: Array<{ url: string; clientId: string; secret: string; reconnection: boolean }> = [];
    const createdSockets: MockRecorderSocket[] = [];

    const socketFactory: RecorderSocketFactory = (url, options) => {
      connectCalls.push({
        url,
        clientId: options.query.clientId,
        secret: options.query.secret,
        reconnection: options.reconnection,
      });
      const sock = new MockRecorderSocket();
      createdSockets.push(sock);
      return sock;
    };

    const redisCmd: RecorderRedisCommandClientLike = {
      async hgetall(key) {
        expect(key).toBe(DEFAULT_RECORDERS_HASH_KEY);
        return {
          'rec-busy': JSON.stringify({ id: 'rec-busy', host: 'rec1.local', port: 3100, tls: false, load: 0.9 }),
          'rec-idle': JSON.stringify({ id: 'rec-idle', host: 'rec2.local', port: 3100, tls: true, load: 0.15 }),
        };
      },
    };

    const subscribedChannels: string[] = [];
    const subHandlers = new Set<(ch: string, msg: string) => void>();
    const redisSub: RecorderRedisSubClientLike = {
      async subscribe(...channels) {
        subscribedChannels.push(...channels);
      },
      async unsubscribe() {},
      on(_evt, listener) {
        subHandlers.add(listener);
      },
      off(_evt, listener) {
        subHandlers.delete(listener);
      },
    };

    const egress = createRecorderEgressDriver({
      clientId: 'meet-server-1',
      secret: 'top-secret-recorder-key',
      redis: redisCmd,
      subRedis: redisSub,
      socketFactory,
    });

    // Must subscribe to BOTH `0:recording-events` (real mediasoup-recorder:1) and `recording-events`
    expect(subscribedChannels).toEqual([
      DEFAULT_RECORDING_EVENTS_CHANNEL,
      LEGACY_RECORDING_EVENTS_CHANNEL,
    ]);

    const artifacts: RecordingArtifact[] = [];
    const unsubArtifacts = egress.onArtifactEvent((a) => artifacts.push(a));

    const media = createMockMediaDriver();

    // Start a full audio+video recording
    const { recorderId } = await egress.startRecording(
      {
        recordingId: 'rec-100',
        roomId: 'room-clinic',
        mediaNodeId: 'media-node-1',
        routerId: 'router-1',
        prefix: 'meet/room-clinic/recordings/rec-100',
        title: 'Patient Follow-Up',
        startedByName: 'Dr. Sarah',
        audioOnly: false,
        metadata: { encounterId: 'enc-77' },
        peers: [
          { peerId: 'p-doc', participantId: 'u-doc', displayName: 'Dr. Sarah', role: 'doctor' },
          { peerId: 'p-pat', participantId: 'u-pat', displayName: 'John Doe', role: 'patient' },
        ],
        producers: [
          { producerId: 'prod-audio-doc', peerId: 'p-doc', kind: 'audio', source: 'mic' },
          { producerId: 'prod-video-doc', peerId: 'p-doc', kind: 'video', source: 'webcam' },
        ],
      },
      media.driver,
    );

    // Picked lowest-load recorder with TLS and reconnection=false
    expect(recorderId).toBe('rec-idle');
    expect(connectCalls).toEqual([
      {
        url: 'https://rec2.local:3100',
        clientId: 'meet-server-1',
        secret: 'top-secret-recorder-key',
        reconnection: false,
      },
    ]);

    const sock = createdSockets[0]!;

    // Verify `capture.start` payload matches mediasoup-recorder:1 PeerInfo & CaptureStart schema
    const startReq = sock.requests.find((r) => r.method === 'capture.start');
    expect(startReq?.data.recordingId).toBe('rec-100');
    expect(startReq?.data.scopeId).toBe('room-clinic');
    expect(startReq?.data.prefix).toBe('meet/room-clinic/recordings/rec-100');
    expect(startReq?.data.policy).toEqual({ name: 'auto', version: 1 });
    expect(startReq?.data.peers).toEqual([
      { peerId: 'p-doc', userId: 'u-doc', name: 'Dr. Sarah', userType: 'doctor' },
      { peerId: 'p-pat', userId: 'u-pat', name: 'John Doe', userType: 'patient' },
    ]);

    // Verify `capture.allocateTrack` uses exact mediasoup-recorder:1 schema (`kind: 'mic' | 'webcam'`, `codec`, `clockRate`, `rtpParameters`)
    const allocReqs = sock.requests.filter((r) => r.method === 'capture.allocateTrack');
    expect(allocReqs).toHaveLength(2);
    expect(allocReqs[0]?.data).toMatchObject({
      recordingId: 'rec-100',
      trackId: 'prod-audio-doc',
      peerId: 'p-doc',
      kind: 'mic',
      codec: 'audio/opus',
      clockRate: 48000,
    });
    expect(allocReqs[1]?.data).toMatchObject({
      recordingId: 'rec-100',
      trackId: 'prod-video-doc',
      peerId: 'p-doc',
      kind: 'webcam',
      codec: 'video/VP8',
      clockRate: 90000,
    });

    // Verify `capture.trackConnected` includes SFU RTCP target `{ ip, port }`
    const connectedReqs = sock.requests.filter((r) => r.method === 'capture.trackConnected');
    expect(connectedReqs).toHaveLength(2);
    expect(connectedReqs[0]?.data).toMatchObject({
      recordingId: 'rec-100',
      trackId: 'prod-audio-doc',
      rtcp: { ip: '127.0.0.1' },
    });
    expect(typeof (connectedReqs[0]?.data.rtcp as { port: number }).port).toBe('number');

    // Verify exact mediasoup sequence:
    // getRouterRtpCapabilities ->
    // audio: createPlainTransport(rtcpMux:false, comedia:false) -> consume(paused:true) -> connectPlainTransport -> resumeConsumer
    // video: createPlainTransport -> consume(paused:true) -> setConsumerPreferredLayers -> connectPlainTransport -> resumeConsumer -> requestConsumerKeyFrame
    expect(media.calls.map((c) => c.method)).toEqual([
      'getRouterRtpCapabilities',
      'createPlainTransport',
      'consume',
      'connectPlainTransport',
      'resumeConsumer',
      'createPlainTransport',
      'consume',
      'setConsumerPreferredLayers',
      'connectPlainTransport',
      'resumeConsumer',
      'requestConsumerKeyFrame',
    ]);
    expect(media.calls[1]?.params).toMatchObject({ rtcpMux: false, comedia: false });
    expect(media.calls[2]?.params.paused).toBe(true);
    expect(media.preferredLayerCalls).toHaveLength(1);
    expect(media.preferredLayerCalls[0]).toMatchObject({ spatialLayer: 2, temporalLayer: 2 });

    // `needKeyFrame` notification triggers `requestConsumerKeyFrame`
    const initialKeyframes = media.keyFrameConsumers.length;
    sock.triggerNotification('needKeyFrame', {
      recordingId: 'rec-100',
      trackId: 'prod-video-doc',
    });
    expect(media.keyFrameConsumers.length).toBe(initialKeyframes + 1);

    // Emit mid-call room event via `capture.event` nested `{ recordingId, event: { type, at, ... } }`
    await egress.emitEvent('rec-100', {
      type: 'peer.joined',
      peerId: 'p-pat-2',
      participantId: 'u-pat-2',
      displayName: 'Jane Roe',
      role: 'patient',
    });
    const customEventReq = sock.requests.find(
      (r) => r.method === 'capture.event' && (r.data.event as { type?: string })?.type === 'peer.joined',
    );
    expect(customEventReq?.data.recordingId).toBe('rec-100');
    expect(customEventReq?.data.event).toMatchObject({
      type: 'peer.joined',
      peerId: 'p-pat-2',
      userId: 'u-pat-2',
      name: 'Jane Roe',
      userType: 'patient',
    });
    expect(typeof (customEventReq?.data.event as { at?: number })?.at).toBe('number');

    // Detach video producer -> closes consumer + transport, sends `capture.releaseTrack`
    await egress.detachProducer({ recordingId: 'rec-100', producerId: 'prod-video-doc' });
    expect(media.closedConsumers).toHaveLength(1);
    expect(media.closedTransports).toHaveLength(1);
    const releaseReq = sock.requests.find((r) => r.method === 'capture.releaseTrack');
    expect(releaseReq?.data).toEqual({
      recordingId: 'rec-100',
      trackId: 'prod-video-doc',
    });

    // `captureEnded` notification cleans up remaining track & socket
    sock.triggerNotification('captureEnded', {
      recordingId: 'rec-100',
      reason: 'max_duration',
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(media.closedConsumers).toHaveLength(2);
    expect(media.closedTransports).toHaveLength(2);
    expect(sock.disconnected).toBe(true);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.stopReason).toBe('max_duration');

    // Real `mediasoup-recorder:1` Redis status event on `0:recording-events` with RELATIVE artifact paths + `audio.m4a`!
    for (const h of subHandlers) {
      h(
        DEFAULT_RECORDING_EVENTS_CHANNEL,
        JSON.stringify({
          recordingId: 'rec-100',
          status: 'ready',
          at: 1_789_420_300_000,
          artifacts: [
            'tracks/p-doc/prod-audio-doc.webm',
            'events.jsonl',
            'manifest.json',
            'composite.mp4',
            'thumbnail.jpg',
            'audio.m4a',
          ],
          durationMs: 120_000,
        }),
      );
    }

    expect(artifacts).toHaveLength(2);
    expect(artifacts[1]?.status).toBe('ready');
    expect(artifacts[1]?.roomId).toBe('room-clinic');
    expect(artifacts[1]?.prefix).toBe('meet/room-clinic/recordings/rec-100');
    expect(artifacts[1]?.manifestKey).toBe('meet/room-clinic/recordings/rec-100/manifest.json');
    expect(artifacts[1]?.eventsKey).toBe('meet/room-clinic/recordings/rec-100/events.jsonl');
    expect(artifacts[1]?.compositeKey).toBe('meet/room-clinic/recordings/rec-100/composite.mp4');
    expect(artifacts[1]?.mixedAudioKey).toBe('meet/room-clinic/recordings/rec-100/audio.m4a');
    expect(artifacts[1]?.thumbnailKey).toBe('meet/room-clinic/recordings/rec-100/thumbnail.jpg');
    expect(artifacts[1]?.completedAt).toBe(1_789_420_300_000);

    unsubArtifacts();
    await egress.close();
  });

  test('audioOnly=true skips webcam and screen producers and rejects bad recorder secret immediately', async () => {
    const sockets: MockRecorderSocket[] = [];
    const media = createMockMediaDriver();

    // 1. Bad secret causes immediate disconnect before recorderReady
    const badEgress = createRecorderEgressDriver({
      clientId: 'ctrl',
      secret: 'wrong-secret',
      recorderUrl: 'http://127.0.0.1:3100',
      socketFactory: () => new MockRecorderSocket({ rejectAuth: true }),
    });

    await expect(
      badEgress.startRecording(
        {
          recordingId: 'rec-bad',
          roomId: 'room-1',
          mediaNodeId: 'n1',
          routerId: 'r1',
          peers: [],
          producers: [],
        },
        media.driver,
      ),
    ).rejects.toThrow('recorderReady');
    await badEgress.close();

    // 2. audioOnly skips webcam + screen
    const egress = createRecorderEgressDriver({
      clientId: 'ctrl',
      secret: 'good-secret',
      recorderUrl: 'http://127.0.0.1:3100',
      socketFactory: () => {
        const s = new MockRecorderSocket();
        sockets.push(s);
        return s;
      },
    });

    await egress.startRecording(
      {
        recordingId: 'rec-audio-only',
        roomId: 'room-audio',
        mediaNodeId: 'n1',
        routerId: 'r1',
        audioOnly: true,
        peers: [{ peerId: 'p1', participantId: 'u1', displayName: 'Alice' }],
        producers: [
          { producerId: 'prod-audio-1', peerId: 'p1', kind: 'audio', source: 'mic' },
          { producerId: 'prod-video-1', peerId: 'p1', kind: 'video', source: 'webcam' },
          { producerId: 'prod-screen-1', peerId: 'p1', kind: 'video', source: 'screen' },
        ],
      },
      media.driver,
    );

    const allocs = sockets[0]!.requests.filter((r) => r.method === 'capture.allocateTrack');
    expect(allocs).toHaveLength(1);
    expect(allocs[0]?.data.kind).toBe('mic');

    // close() maps server_lost -> room_server_lost
    await egress.close();
    const stopReq = sockets[0]!.requests.find((r) => r.method === 'capture.stop');
    expect(stopReq?.data).toEqual({
      recordingId: 'rec-audio-only',
      reason: 'room_server_lost',
    });
  });

  test('handleMediaNodeLost cleanly aborts only recordings on the lost node', async () => {
    const sockets = new Map<string, MockRecorderSocket>();
    let idx = 0;

    const egress = createRecorderEgressDriver({
      clientId: 'meet-ctrl',
      secret: 'secret-value',
      recorderUrl: 'http://localhost:3100',
      recorderId: 'dev-rec',
      socketFactory: () => {
        const s = new MockRecorderSocket();
        sockets.set(`s-${++idx}`, s);
        return s;
      },
    });

    const media = createMockMediaDriver();

    await egress.startRecording(
      {
        recordingId: 'rec-node-a',
        roomId: 'room-a',
        mediaNodeId: 'node-A',
        routerId: 'r-a',
        peers: [{ peerId: 'p1', participantId: 'u1', displayName: 'Alice' }],
        producers: [{ producerId: 'prod-audio-1', peerId: 'p1', kind: 'audio', source: 'mic' }],
      },
      media.driver,
    );

    await egress.startRecording(
      {
        recordingId: 'rec-node-b',
        roomId: 'room-b',
        mediaNodeId: 'node-B',
        routerId: 'r-b',
        peers: [{ peerId: 'p2', participantId: 'u2', displayName: 'Bob' }],
        producers: [{ producerId: 'prod-audio-2', peerId: 'p2', kind: 'audio', source: 'mic' }],
      },
      media.driver,
    );

    const aborted = await egress.handleMediaNodeLost('node-A');
    expect(aborted).toEqual(['rec-node-a']);

    const sockA = sockets.get('s-1')!;
    const sockB = sockets.get('s-2')!;

    const stopOnA = sockA.requests.find((r) => r.method === 'capture.stop');
    expect(stopOnA?.data).toEqual({ recordingId: 'rec-node-a', reason: 'media_node_lost' });
    expect(sockA.disconnected).toBe(true);

    // Recording on healthy node-B must remain untouched
    expect(sockB.requests.find((r) => r.method === 'capture.stop')).toBeUndefined();
    expect(sockB.disconnected).toBe(false);

    await egress.close();
    expect(sockB.disconnected).toBe(true);
  });

  test('MS-06: failed recording Redis event (compose_failed) preserves roomId (via prefix/scopeId even on a different pod), recordingId, status=failed, and failReason', async () => {
    expect(extractRoomIdFromPrefix('recordings/room-telemed-7/rec-901', 'rec-901')).toBe(
      'room-telemed-7',
    );
    expect(extractRoomIdFromPrefix('meet/room-telemed-8/recordings/rec-902', 'rec-902')).toBe(
      'room-telemed-8',
    );
    expect(extractRoomIdFromPrefix('clinic/recordings/room-telemed-9/rec-903', 'rec-903')).toBe(
      'room-telemed-9',
    );

    // Direct normalization of mediasoup-recorder compose_failed payload without knownRecordingMeta
    const directFailed = normalizeRecordingArtifact({
      recordingId: 'rec-fail-direct',
      status: 'failed',
      reason: 'compose_failed',
      prefix: 'recordings/room-direct/rec-fail-direct',
    });
    expect(directFailed).toMatchObject({
      recordingId: 'rec-fail-direct',
      roomId: 'room-direct',
      status: 'failed',
      failReason: 'compose_failed',
    });

    // ScopeId + failDetail combination
    const withDetail = normalizeRecordingArtifact({
      recordingId: 'rec-fail-detail',
      scopeId: 'room-scoped',
      status: 'failed',
      reason: 'compose_failed',
      failDetail: 'ffmpeg exited with code 1',
    });
    expect(withDetail).toMatchObject({
      recordingId: 'rec-fail-detail',
      roomId: 'room-scoped',
      status: 'failed',
      failReason: 'compose_failed: ffmpeg exited with code 1',
    });

    // Simulate a DIFFERENT API pod (no knownRecordingMeta!) receiving 0:recording-events compose_failed from Redis
    const subHandlers = new Set<(ch: string, msg: string) => void>();
    const redisSub: RecorderRedisSubClientLike = {
      async subscribe() {},
      async unsubscribe() {},
      on(_evt, listener) {
        subHandlers.add(listener);
      },
      off(_evt, listener) {
        subHandlers.delete(listener);
      },
    };
    const redisCmd: RecorderRedisCommandClientLike = {
      async hgetall() {
        return {};
      },
    };

    const podBDriver = createRecorderEgressDriver({
      clientId: 'pod-b',
      secret: 'secret',
      redis: redisCmd,
      subRedis: redisSub,
    });

    const received: RecordingArtifact[] = [];
    const unsub = podBDriver.onArtifactEvent((a) => received.push(a));

    for (const h of subHandlers) {
      h(
        DEFAULT_RECORDING_EVENTS_CHANNEL,
        JSON.stringify({
          recordingId: 'rec-pod-b-fail',
          status: 'failed',
          reason: 'compose_failed',
          prefix: 'recordings/room-cross-pod/rec-pod-b-fail',
          at: 1_789_420_999_000,
        }),
      );
    }

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      recordingId: 'rec-pod-b-fail',
      roomId: 'room-cross-pod',
      status: 'failed',
      failReason: 'compose_failed',
      prefix: 'recordings/room-cross-pod/rec-pod-b-fail',
      completedAt: 1_789_420_999_000,
    });

    unsub();
    await podBDriver.close();
  });

  test('MS-03: a recorder that disconnects mid-recording is reported, and one lost track does not stop a start', async () => {
    const { driver: mediaDriver } = createMockMediaDriver();
    const consume = mediaDriver.consume.bind(mediaDriver);
    mediaDriver.consume = async (params) => {
      if (params.producerId === 'gone') throw new Error('producer closed');
      return consume(params);
    };
    const sockets: MockRecorderSocket[] = [];
    const egress = createRecorderEgressDriver({
      clientId: 'meet-pod-1',
      secret: 's3cret',
      recorderUrl: 'http://recorder.internal:4000',
      socketFactory: () => {
        const socket = new MockRecorderSocket();
        sockets.push(socket);
        return socket;
      },
    });
    const artifacts: RecordingArtifact[] = [];
    egress.onArtifactEvent((a) => artifacts.push(a));
    const base = {
      roomId: 'visit-1',
      mediaNodeId: 'n1',
      routerId: 'r1',
      prefix: 'meet/visit-1/recordings/rec_1',
      audioOnly: false,
      peers: [],
    };
    const mic = (producerId: string) =>
      ({ producerId, peerId: 'p1', kind: 'audio', source: 'mic' }) as const;

    await egress.startRecording(
      { ...base, recordingId: 'rec_1', producers: [mic('gone'), mic('live')] },
      mediaDriver,
    );
    // The same track asked for twice at once is only captured once
    await Promise.all([
      egress.attachProducer({ recordingId: 'rec_1', ...mic('late') }),
      egress.attachProducer({ recordingId: 'rec_1', ...mic('late') }),
    ]);
    const allocated = sockets[0]!.requests
      .filter((r) => r.method === 'capture.allocateTrack')
      .map((r) => r.data.trackId);
    expect(allocated).toEqual(['live', 'late']);

    expect(artifacts).toEqual([]);
    sockets[0]!.emit('disconnect', 'transport close');
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      recordingId: 'rec_1',
      roomId: 'visit-1',
      status: 'failed',
      stopReason: 'recorder_lost',
    });

    // Every track failing means the recorder, or the room, is the problem
    await expect(
      egress.startRecording({ ...base, recordingId: 'rec_2', producers: [mic('gone')] }, mediaDriver),
    ).rejects.toThrow('producer closed');
    await egress.close();
  });

  test('MS-17: a live track of which nothing arrives is reported once, a muted one is not', async () => {
    const { driver: mediaDriver, keyFrameConsumers } = createMockMediaDriver();
    const activity: Record<string, { packets: number; producerPaused: boolean } | null> = {};
    const producerOf: Record<string, string> = {};
    const consume = mediaDriver.consume.bind(mediaDriver);
    mediaDriver.consume = async (params) => {
      const consumer = await consume(params);
      producerOf[consumer.id] = params.producerId;
      return consumer;
    };
    mediaDriver.getConsumerActivity = async ({ consumerId }) => activity[producerOf[consumerId]!]!;
    const egress = createRecorderEgressDriver({
      clientId: 'meet-pod-1',
      secret: 's3cret',
      recorderUrl: 'http://recorder.internal:4000',
      silentTrackAfterMs: 400,
      socketFactory: () => new MockRecorderSocket(),
    });
    const silent: string[] = [];
    egress.onTrackSilent!((track) => silent.push(`${track.roomId} ${track.peerId} ${track.source}`));

    const live = { packets: 0, producerPaused: false };
    activity.camera = live;
    activity.ok = { packets: 7, producerPaused: false };
    activity['audio-muted'] = { packets: 0, producerPaused: true };
    activity.short = live;
    const camera = (producerId: string, peerId: string) =>
      ({ producerId, peerId, kind: 'video', source: 'webcam' }) as const;
    await egress.startRecording(
      {
        recordingId: 'rec_1',
        roomId: 'visit-1',
        mediaNodeId: 'n1',
        routerId: 'r1',
        prefix: 'x',
        audioOnly: false,
        peers: [],
        producers: [
          camera('camera', 'phone'),
          camera('ok', 'web'),
          { producerId: 'audio-muted', peerId: 'quiet', kind: 'audio', source: 'mic' },
        ],
      },
      mediaDriver,
    );
    await new Promise((r) => setTimeout(r, 250));
    expect(silent).toEqual([]);
    expect(keyFrameConsumers.length).toBeGreaterThan(2);
    await new Promise((r) => setTimeout(r, 500));
    expect(silent).toEqual(['visit-1 phone webcam']);

    // Ends before the wait is over, without ever having had a packet
    await egress.attachProducer({ recordingId: 'rec_1', ...camera('short', 'brief') });
    await new Promise((r) => setTimeout(r, 280));
    await egress.detachProducer({ recordingId: 'rec_1', producerId: 'short' });
    expect(silent).toEqual(['visit-1 phone webcam', 'visit-1 brief webcam']);

    await egress.stopRecording('rec_1', 'user');
    expect(silent).toHaveLength(2);
    await egress.close();
  });
});
