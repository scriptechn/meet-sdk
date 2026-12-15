import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { MediaPlaneDriver, RecordingArtifact } from '@scriptechn/meet-protocol';
import {
  DEFAULT_RECORDERS_HASH_KEY,
  DEFAULT_RECORDING_EVENTS_CHANNEL,
  createRecorderEgressDriver,
  type RecorderRedisCommandClientLike,
  type RecorderRedisSubClientLike,
  type RecorderSocketFactory,
  type RecorderSocketLike,
} from '../src/index.js';

interface RecordedEmit {
  event: string;
  payload: Record<string, unknown>;
}

class MockRecorderSocket extends EventEmitter implements RecorderSocketLike {
  connected = true;
  disconnected = false;
  readonly emitted: RecordedEmit[] = [];
  private trackSeq = 0;

  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (typeof event === 'string') {
      const maybeAck = args[args.length - 1];
      const payload = (args[0] ?? {}) as Record<string, unknown>;
      if (event.startsWith('capture.')) {
        this.emitted.push({ event, payload });
        if (typeof maybeAck === 'function') {
          if (event === 'capture.start') {
            maybeAck({
              ok: true,
              rtpCapabilities: { codecs: [{ mimeType: 'audio/opus' }, { mimeType: 'video/VP8' }] },
            });
          } else if (event === 'capture.allocateTrack') {
            this.trackSeq += 1;
            maybeAck({
              ok: true,
              trackId: `trk-${this.trackSeq}`,
              ip: '10.9.0.20',
              port: 60000 + this.trackSeq * 2,
              rtcpPort: 60001 + this.trackSeq * 2,
            });
          } else {
            maybeAck({ ok: true });
          }
        }
        return true;
      }
    }
    return super.emit(event, ...args);
  }

  triggerServerEvent(event: string, payload: unknown): void {
    super.emit(event, payload);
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
} {
  let seq = 0;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const closedTransports: string[] = [];
  const closedConsumers: string[] = [];
  const keyFrameConsumers: string[] = [];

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
      return { codecs: [] };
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
      return {
        id: `cons-${seq}`,
        producerId: p.producerId,
        kind: p.producerId.includes('audio') ? 'audio' : 'video',
        rtpParameters: { codecs: [{ mimeType: 'audio/opus' }], encodings: [{ ssrc: 100 + seq }] },
        type: 'simple',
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
    async setConsumerPreferredLayers() {},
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
        ip: '10.0.0.10',
        port: 41000 + seq * 2,
        rtcpPort: 41001 + seq * 2,
        ...(p.enableSrtp
          ? { srtpParameters: { cryptoSuite: 'AES_CM_128_HMAC_SHA1_80', keyBase64: 'KEY' } }
          : {}),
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

  return { driver, calls, closedTransports, closedConsumers, keyFrameConsumers };
}

describe('RecorderEgressDriver', () => {
  test('discovers lowest-load recorder from Redis, runs full capture lifecycle, handles audioOnly, needKeyFrame, mid-call attach/detach, and captureEnded', async () => {
    const connectCalls: Array<{ url: string; clientId: string; secret: string }> = [];
    const createdSockets: MockRecorderSocket[] = [];

    const socketFactory: RecorderSocketFactory = (url, options) => {
      connectCalls.push({
        url,
        clientId: options.query.clientId,
        secret: options.query.secret,
      });
      const sock = new MockRecorderSocket();
      createdSockets.push(sock);
      return sock;
    };

    const redisCmd: RecorderRedisCommandClientLike = {
      async hgetall(key) {
        expect(key).toBe(DEFAULT_RECORDERS_HASH_KEY);
        return {
          'rec-busy': JSON.stringify({ id: 'rec-busy', host: 'rec1.local', port: 4000, tls: false, load: 0.9 }),
          'rec-idle': JSON.stringify({ id: 'rec-idle', host: 'rec2.local', port: 4443, tls: true, load: 0.15 }),
        };
      },
    };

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

    const egress = createRecorderEgressDriver({
      clientId: 'meet-server-1',
      secret: 'top-secret-recorder-key',
      redis: redisCmd,
      subRedis: redisSub,
      socketFactory,
    });

    const artifacts: RecordingArtifact[] = [];
    const unsubArtifacts = egress.onArtifactEvent((a) => artifacts.push(a));

    const media = createMockMediaDriver();

    // Start an audioOnly recording with both audio + video producers
    const { recorderId } = await egress.startRecording(
      {
        recordingId: 'rec-100',
        roomId: 'room-clinic',
        mediaNodeId: 'media-node-1',
        routerId: 'router-1',
        prefix: 'recordings/room-clinic/rec-100',
        title: 'Patient Follow-Up',
        startedByName: 'Dr. Sarah',
        audioOnly: true,
        metadata: { encounterId: 'enc-77' },
        peers: [
          { peerId: 'p-doc', participantId: 'u-doc', displayName: 'Dr. Sarah', role: 'doctor' },
          { peerId: 'p-pat', participantId: 'u-pat', displayName: 'John Doe', role: 'patient' },
        ],
        producers: [
          { producerId: 'prod-audio-doc', peerId: 'p-doc', kind: 'audio', source: 'mic' },
          { producerId: 'prod-video-doc', peerId: 'p-doc', kind: 'video', source: 'webcam' },
          { producerId: 'prod-screen-doc', peerId: 'p-doc', kind: 'video', source: 'screen' },
        ],
      },
      media.driver,
    );

    // Picked lowest-load recorder with TLS
    expect(recorderId).toBe('rec-idle');
    expect(connectCalls).toEqual([
      {
        url: 'https://rec2.local:4443',
        clientId: 'meet-server-1',
        secret: 'top-secret-recorder-key',
      },
    ]);

    const sock = createdSockets[0]!;
    // audioOnly=true must have skipped webcam + screen and ONLY attached mic!
    const allocateEvents = sock.emitted.filter((e) => e.event === 'capture.allocateTrack');
    expect(allocateEvents).toHaveLength(1);
    expect(allocateEvents[0]?.payload.producerId).toBe('prod-audio-doc');
    expect(allocateEvents[0]?.payload.enableSrtp).toBe(false);

    // Exact mediasoup sequence: createPlainTransport -> consume(paused:true) -> connectPlainTransport -> resumeConsumer
    expect(media.calls.map((c) => c.method)).toEqual([
      'createPlainTransport',
      'consume',
      'connectPlainTransport',
      'resumeConsumer',
    ]);
    expect(media.calls[1]?.params.paused).toBe(true);

    // Mid-call attach: webcam skipped under audioOnly, patient mic attached
    await egress.attachProducer({
      recordingId: 'rec-100',
      producerId: 'prod-video-pat',
      peerId: 'p-pat',
      kind: 'video',
      source: 'webcam',
    });
    await egress.attachProducer({
      recordingId: 'rec-100',
      producerId: 'prod-audio-pat',
      peerId: 'p-pat',
      kind: 'audio',
      source: 'mic',
    });
    expect(sock.emitted.filter((e) => e.event === 'capture.allocateTrack')).toHaveLength(2);

    // needKeyFrame by trackId calls mediaDriver.requestConsumerKeyFrame
    sock.triggerServerEvent('needKeyFrame', { recordingId: 'rec-100', trackId: 'trk-2' });
    expect(media.keyFrameConsumers).toHaveLength(1);

    // Emit mid-call mute event
    await egress.emitEvent('rec-100', { type: 'peer.muted', peerId: 'p-pat' });
    const customEvent = sock.emitted.find((e) => e.event === 'capture.event');
    expect(customEvent?.payload.type).toBe('peer.muted');

    // Detach patient producer
    await egress.detachProducer({ recordingId: 'rec-100', producerId: 'prod-audio-pat' });
    expect(media.closedConsumers).toHaveLength(1);
    expect(media.closedTransports).toHaveLength(1);

    // captureEnded cleans up remaining track and emits artifact
    sock.triggerServerEvent('captureEnded', {
      recordingId: 'rec-100',
      status: 'captured',
      artifacts: [
        'recordings/room-clinic/rec-100/manifest.json',
        'recordings/room-clinic/rec-100/events.jsonl',
      ],
      durationMs: 120_000,
    });
    // Allow microtasks from async cleanup
    await new Promise((r) => setTimeout(r, 10));

    expect(media.closedConsumers).toHaveLength(2);
    expect(media.closedTransports).toHaveLength(2);
    expect(sock.disconnected).toBe(true);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.status).toBe('captured');
    expect(artifacts[0]?.manifestKey).toBe('recordings/room-clinic/rec-100/manifest.json');

    // Redis `recording-events` message (e.g. compositor finished!) emits normalized artifact
    for (const h of subHandlers) {
      h(
        DEFAULT_RECORDING_EVENTS_CHANNEL,
        JSON.stringify({
          recordingId: 'rec-100',
          roomId: 'room-clinic',
          status: 'ready',
          prefix: 'recordings/room-clinic/rec-100',
          artifacts: [
            'recordings/room-clinic/rec-100/manifest.json',
            'recordings/room-clinic/rec-100/events.jsonl',
            'recordings/room-clinic/rec-100/composite.mp4',
            'recordings/room-clinic/rec-100/mixed.ogg',
          ],
          durationMs: 120_000,
        }),
      );
    }

    expect(artifacts).toHaveLength(2);
    expect(artifacts[1]?.status).toBe('ready');
    expect(artifacts[1]?.compositeKey).toBe('recordings/room-clinic/rec-100/composite.mp4');
    expect(artifacts[1]?.mixedAudioKey).toBe('recordings/room-clinic/rec-100/mixed.ogg');

    unsubArtifacts();
    await egress.close();
  });

  test('handleMediaNodeLost cleanly aborts only recordings on the lost node', async () => {
    const sockets = new Map<string, MockRecorderSocket>();
    let idx = 0;

    const egress = createRecorderEgressDriver({
      clientId: 'meet-ctrl',
      secret: 'secret-value',
      recorderUrl: 'http://localhost:4100',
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

    const stopOnA = sockA.emitted.find((e) => e.event === 'capture.stop');
    expect(stopOnA?.payload).toEqual({ recordingId: 'rec-node-a', reason: 'media_node_lost' });
    expect(sockA.disconnected).toBe(true);

    // Recording on healthy node-B must remain untouched
    expect(sockB.emitted.find((e) => e.event === 'capture.stop')).toBeUndefined();
    expect(sockB.disconnected).toBe(false);

    await egress.close();
    expect(sockB.disconnected).toBe(true);
  });
});
