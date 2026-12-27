import Redis from 'ioredis';
import { io } from 'socket.io-client';
import {
  MeetProtocolError,
  type EgressStartParams,
  type MediaKind,
  type MediaPlaneDriver,
  type MediaSource,
  type RecorderEgressDriver,
  type RecordingArtifact,
  type SilentRecordingTrack,
  type RecordingStopReason,
} from '@scriptechn/meet-protocol';
import {
  discoverRecorderEndpoint,
  normalizeRecordingArtifact,
  resolveRecordingEventsChannels,
} from './discovery.js';
import type {
  AllocateTrackAck,
  AllocateTrackPayload,
  CaptureEndedPayload,
  CaptureEventPayload,
  CaptureStartAck,
  CaptureStartPayload,
  CaptureStopPayload,
  NeedKeyFramePayload,
  RecorderEgressConfig,
  RecorderNotificationEnvelope,
  RecorderPeerInfo,
  RecorderRedisCommandClientLike,
  RecorderRedisSubClientLike,
  RecorderSocketFactory,
  RecorderSocketLike,
  RecorderTrackKind,
  ReleaseTrackPayload,
  TrackConnectedPayload,
  WireStopReason,
} from './types.js';

const RECORDER_VIDEO_CODECS = new Set(['video/vp8', 'video/vp9', 'video/h264']);
const RECORDER_AUDIO_CODECS = new Set(['audio/opus']);
const VIDEO_ORIENTATION_EXT_URI = 'urn:3gpp:video-orientation';

interface ActiveTrack {
  trackId: string;
  producerId: string;
  peerId: string;
  kind: MediaKind;
  source: MediaSource;
  recorderKind: RecorderTrackKind;
  transportId: string;
  consumerId: string;
  /** Since when it is known to be live without a packet. */
  liveSince?: number;
  hasPackets?: boolean;
  reportedSilent?: boolean;
}

interface ActiveRecordingSession {
  recordingId: string;
  roomId: string;
  mediaNodeId: string;
  routerId: string;
  prefix: string;
  audioOnly: boolean;
  startedAt: number;
  recorderId: string;
  socket: RecorderSocketLike;
  mediaDriver: MediaPlaneDriver;
  recorderRtpCapabilities: Record<string, unknown>;
  tracks: Map<string, ActiveTrack>; // keyed by producerId
  /** Producers being attached right now, so a second request for one joins the first. */
  attaching: Map<string, Promise<void>>;
  socketCleanups: Array<() => void>;
  trackWatch?: ReturnType<typeof setInterval>;
  /** False until `startRecording` has succeeded; before that its caller gets the error. */
  started: boolean;
  stopping: boolean;
}

interface RtpCodecCapabilityLike {
  kind?: string;
  mimeType?: string;
  clockRate?: number;
  channels?: number;
  preferredPayloadType?: number;
  parameters?: Record<string, unknown>;
  rtcpFeedback?: Array<{ type: string; parameter?: string }>;
  [key: string]: unknown;
}

interface RtpHeaderExtensionLike {
  uri?: string;
  [key: string]: unknown;
}

/**
 * Derives recorder-safe mediasoup RTP capabilities from the router's capabilities,
 * matching `scriptechn/mediasoup-recorder`'s `docs/mediasoup.md` requirements:
 * - Only VP8, VP9, H264, and Opus codecs (strictly NO RTX codec!).
 * - `nack` / `nack pli` / `ccm fir` feedback for video, `nack` for audio
 *   (NO `transport-cc` or `goog-remb` bandwidth estimation).
 * - Only `urn:3gpp:video-orientation` header extension.
 */
export function buildRecorderRtpCapabilities(
  routerCapabilities: Record<string, unknown>,
): Record<string, unknown> {
  const rawCodecs = Array.isArray(routerCapabilities.codecs)
    ? (routerCapabilities.codecs as RtpCodecCapabilityLike[])
    : [];

  const codecs = rawCodecs
    .filter((c) => {
      const mime = typeof c?.mimeType === 'string' ? c.mimeType.toLowerCase() : '';
      return RECORDER_VIDEO_CODECS.has(mime) || RECORDER_AUDIO_CODECS.has(mime);
    })
    .map((c) => {
      const mime = typeof c.mimeType === 'string' ? c.mimeType.toLowerCase() : '';
      const isVideo = c.kind === 'video' || mime.startsWith('video/');
      return {
        ...c,
        rtcpFeedback: isVideo
          ? [
              { type: 'nack' },
              { type: 'nack', parameter: 'pli' },
              { type: 'ccm', parameter: 'fir' },
            ]
          : [{ type: 'nack' }],
      };
    });

  const rawHeaderExtensions = Array.isArray(routerCapabilities.headerExtensions)
    ? (routerCapabilities.headerExtensions as RtpHeaderExtensionLike[])
    : [];

  const headerExtensions = rawHeaderExtensions.filter(
    (ext) => ext?.uri === VIDEO_ORIENTATION_EXT_URI,
  );

  return { codecs, headerExtensions };
}

export function mapToRecorderTrackKind(
  kind: MediaKind,
  source: MediaSource,
): RecorderTrackKind {
  if (source === 'screen' && kind === 'video') return 'screen';
  if (kind === 'video' || source === 'webcam') return 'webcam';
  return 'mic';
}

export function mapToRecorderStopReason(reason: RecordingStopReason): WireStopReason {
  switch (reason) {
    case 'server_lost':
      return 'room_server_lost';
    case 'consent_denied':
      return 'user';
    case 'user':
    case 'room_closed':
    case 'media_node_lost':
    case 'recorder_lost':
    case 'disk_full':
    case 'max_duration':
      return reason;
  }
}

function removeSocketListener(
  socket: RecorderSocketLike,
  event: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listener: (...args: any[]) => void,
): void {
  if (typeof socket.off === 'function') {
    socket.off(event, listener);
  } else if (typeof socket.removeListener === 'function') {
    socket.removeListener(event, listener);
  }
}

function removeRedisListener(
  sub: RecorderRedisSubClientLike,
  listener: (channel: string, message: string) => void,
): void {
  if (typeof sub.off === 'function') {
    sub.off('message', listener);
  } else if (typeof sub.removeListener === 'function') {
    sub.removeListener('message', listener);
  }
}

function defaultSocketFactory(): RecorderSocketFactory {
  return (url, options) =>
    io(url, {
      query: options.query,
      transports: options.transports,
      reconnection: options.reconnection,
    }) as unknown as RecorderSocketLike;
}

/**
 * Waits for the recorder to accept the handshake and emit
 * `notification { method: 'recorderReady', data: { load } }`.
 * Rejects immediately on `connect_error` or premature `disconnect` (e.g. bad secret).
 */
function waitForRecorderReady(
  socket: RecorderSocketLike,
  timeoutMs: number,
): Promise<{ load: number }> {
  return new Promise<{ load: number }>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      removeSocketListener(socket, 'notification', onNotification);
      removeSocketListener(socket, 'connect_error', onError);
      removeSocketListener(socket, 'disconnect', onDisconnect);
    };

    const onNotification = (envelope: RecorderNotificationEnvelope<{ load?: number }>) => {
      if (settled || !envelope || envelope.method !== 'recorderReady') return;
      settled = true;
      cleanup();
      const load =
        typeof envelope.data?.load === 'number' && Number.isFinite(envelope.data.load)
          ? envelope.data.load
          : 0;
      resolve({ load });
    };

    const onError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new MeetProtocolError(
          'INTERNAL_ERROR',
          `Recorder socket connection failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    };

    const onDisconnect = (reason: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new MeetProtocolError(
          'INTERNAL_ERROR',
          `Recorder disconnected before recorderReady (check RECORDER_SECRET / clientId): ${String(reason ?? 'disconnected')}`,
        ),
      );
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new MeetProtocolError(
          'INTERNAL_ERROR',
          `Timed out after ${timeoutMs}ms waiting for recorderReady`,
        ),
      );
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    socket.on('notification', onNotification);
    socket.on('connect_error', onError);
    socket.on('disconnect', onDisconnect);
  });
}

/**
 * Sends a `scriptechn/mediasoup-recorder:1` Socket.IO `request` envelope
 * `{ method, data }` and handles its two-argument ack `(serverError, response)`.
 */
function sendRecorderRequest<TRes>(
  socket: RecorderSocketLike,
  method: string,
  data: unknown,
  timeoutMs: number,
): Promise<TRes> {
  return new Promise<TRes>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new MeetProtocolError(
          'INTERNAL_ERROR',
          `Recorder request "${method}" timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    socket.emit('request', { method, data }, (serverError: unknown, response: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (serverError) {
        reject(
          new MeetProtocolError(
            'INTERNAL_ERROR',
            `Recorder request "${method}" failed: ${
              serverError instanceof Error ? serverError.message : String(serverError)
            }`,
          ),
        );
        return;
      }

      resolve(response as TRes);
    });
  });
}

function shouldSkipProducerForAudioOnly(kind: MediaKind, source: MediaSource): boolean {
  return kind === 'video' || source === 'webcam' || source === 'screen';
}

function extractPrimaryCodec(
  rtpParameters: Record<string, unknown>,
  fallbackKind: MediaKind,
): { codec: string; clockRate: number } {
  const codecs = Array.isArray(rtpParameters.codecs)
    ? (rtpParameters.codecs as Array<{ mimeType?: string; clockRate?: number }>)
    : [];
  const first = codecs[0];
  const codec =
    typeof first?.mimeType === 'string' && first.mimeType.trim()
      ? first.mimeType.trim()
      : fallbackKind === 'audio'
        ? 'audio/opus'
        : 'video/VP8';
  const clockRate =
    typeof first?.clockRate === 'number' && Number.isFinite(first.clockRate) && first.clockRate > 0
      ? Math.round(first.clockRate)
      : fallbackKind === 'audio'
        ? 48_000
        : 90_000;
  return { codec, clockRate };
}

function normalizeCaptureEvent(event: Record<string, unknown>): CaptureEventPayload['event'] {
  const { timestamp, at, displayName, participantId, role, ...rest } = event;
  const type = typeof rest.type === 'string' && rest.type.trim() ? rest.type.trim() : 'custom.event';
  const normalizedAt =
    typeof at === 'number' && Number.isFinite(at)
      ? Math.round(at)
      : typeof timestamp === 'number' && Number.isFinite(timestamp)
        ? Math.round(timestamp)
        : Date.now();

  const mapped: CaptureEventPayload['event'] = {
    ...rest,
    type,
    at: normalizedAt,
  };

  if (typeof displayName === 'string' && displayName && mapped.name === undefined) {
    mapped.name = displayName;
  }
  if (typeof participantId === 'string' && participantId && mapped.userId === undefined) {
    mapped.userId = participantId;
  }
  if (typeof role === 'string' && role && mapped.userType === undefined) {
    mapped.userType = role;
  }

  return mapped;
}

/**
 * Creates a production `RecorderEgressDriver` speaking the real
 * `ghcr.io/scriptechn/mediasoup-recorder:1` Socket.IO v5 + Redis protocol.
 *
 * Protocol guarantees (verified against `scriptechn/mediasoup-recorder` v1):
 * - Handshake sends `{ clientId, secret }` via query and waits for `notification { method: 'recorderReady' }`.
 * - NEVER logs `secret` or `redisUrl`.
 * - All controller → recorder RPCs use Socket.IO `request` `{ method, data }` with 2-arg ack `(serverError, response)`.
 * - All recorder → controller events arrive via `notification` `{ method, data }` (`needKeyFrame`, `captureEnded`).
 * - Consumes using recorder-safe RTP capabilities (VP8/VP9/H264/Opus, no RTX, only `urn:3gpp:video-orientation`),
 *   creates `PlainTransport` (`rtcpMux: false, comedia: false`), allocates track with `consumer.rtpParameters`,
 *   connects `PlainTransport`, resumes consumer, requests initial video keyframe, and reports SFU RTCP target.
 * - Subscribes to Redis `<db>:recording-events` (and `recording-events`) and normalizes `audio.m4a`,
 *   `composite.mp4`, `thumbnail.jpg`, `manifest.json`, `events.jsonl` resolved under the recording `prefix`.
 */
export function createRecorderEgressDriver(
  config: RecorderEgressConfig,
): RecorderEgressDriver {
  if (!config.clientId?.trim() || !config.secret?.trim()) {
    throw new MeetProtocolError(
      'RECORDING_NOT_CONFIGURED',
      'Recorder clientId and secret are required',
    );
  }

  const clientId = config.clientId.trim();
  const secret = config.secret;
  const enableSrtp = config.enableSrtp ?? false;
  const rtcpMux = config.rtcpMux ?? false;
  const sfuRtcpIpOverride = config.sfuRtcpIp?.trim() || undefined;
  const policy = config.policy ?? { name: 'auto', version: 1 };
  const connectTimeoutMs = config.connectTimeoutMs ?? 8_000;
  const ackTimeoutMs = config.ackTimeoutMs ?? 8_000;
  const silentTrackAfterMs = config.silentTrackAfterMs ?? 10_000;
  const recordingEventsChannels = resolveRecordingEventsChannels(config);
  const recordingEventsChannelSet = new Set(recordingEventsChannels);
  const socketFactory = config.socketFactory ?? defaultSocketFactory();
  const logger = config.logger;

  let ownsCmdRedis = false;
  let ownsSubRedis = false;
  let cmdRedis: RecorderRedisCommandClientLike | undefined = config.redis;
  let subRedis: RecorderRedisSubClientLike | undefined = config.subRedis;

  if (!cmdRedis && config.redisUrl) {
    cmdRedis = new Redis(config.redisUrl, {
      maxRetriesPerRequest: 3,
    }) as unknown as RecorderRedisCommandClientLike;
    ownsCmdRedis = true;
  }
  if (!subRedis && config.redisUrl) {
    subRedis = new Redis(config.redisUrl, {
      maxRetriesPerRequest: null,
      // The ready check would clash with subscribing right after connecting, and lose the subscription
      enableReadyCheck: false,
    }) as unknown as RecorderRedisSubClientLike;
    ownsSubRedis = true;
  }

  const activeSessions = new Map<string, ActiveRecordingSession>();
  const knownRecordingMeta = new Map<
    string,
    { roomId: string; prefix: string; startedAt: number }
  >();
  const artifactHandlers = new Set<(artifact: RecordingArtifact) => void>();
  const silentTrackHandlers = new Set<(track: SilentRecordingTrack) => void>();
  let closed = false;

  const emitArtifact = (artifact: RecordingArtifact) => {
    for (const handler of Array.from(artifactHandlers)) {
      try {
        handler(artifact);
      } catch (err) {
        logger?.error('onArtifactEvent handler threw', {
          recordingId: artifact.recordingId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  const onRedisMessage = (channel: string, rawMessage: string) => {
    if (!recordingEventsChannelSet.has(channel) || closed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawMessage) as Record<string, unknown>;
    } catch {
      logger?.warn('Malformed JSON received on recording-events channel', { channel });
      return;
    }

    const recId = String(parsed.recordingId ?? parsed.recording_id ?? '');
    const meta = recId ? knownRecordingMeta.get(recId) : undefined;
    const artifact = normalizeRecordingArtifact(parsed, {
      recordingId: recId || undefined,
      roomId: meta?.roomId,
      prefix: meta?.prefix,
      startedAt: meta?.startedAt,
    });
    if (!artifact) return;

    if (artifact.status === 'ready' || artifact.status === 'failed') {
      knownRecordingMeta.delete(artifact.recordingId);
    }
    emitArtifact(artifact);
  };

  let redisSubscribed = false;
  if (subRedis) {
    subRedis.on('message', onRedisMessage);
    void subRedis
      .subscribe(...recordingEventsChannels)
      .then(() => {
        redisSubscribed = true;
      })
      .catch((err) => {
        logger?.warn('Failed to subscribe to recording-events Redis channels', {
          channels: recordingEventsChannels,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /**
   * Checks a track that hasn't had a packet yet. One that is live but empty is asked for a new
   * key frame each time, and reported once it has been empty for `emptyForMs`.
   */
  const checkTrack = async (
    session: ActiveRecordingSession,
    track: ActiveTrack,
    emptyForMs: number,
  ): Promise<void> => {
    if (track.hasPackets || track.reportedSilent || !session.mediaDriver.getConsumerActivity) return;
    const target = { nodeId: session.mediaNodeId, consumerId: track.consumerId };
    const activity = await session.mediaDriver.getConsumerActivity(target).catch(() => null);
    if (!activity || track.reportedSilent) return;
    if (activity.packets > 0) {
      track.hasPackets = true;
      return;
    }
    if (activity.producerPaused) {
      track.liveSince = undefined;
      return;
    }
    const now = Date.now();
    track.liveSince ??= now;
    if (now - track.liveSince < emptyForMs) {
      if (track.kind === 'video') {
        await session.mediaDriver.requestConsumerKeyFrame(target).catch(() => {});
      }
      return;
    }
    track.reportedSilent = true;
    logger?.warn('Nothing arrives of a track that is being recorded', {
      recordingId: session.recordingId,
      producerId: track.producerId,
      peerId: track.peerId,
      source: track.source,
    });
    for (const handler of Array.from(silentTrackHandlers)) {
      try {
        handler({
          recordingId: session.recordingId,
          roomId: session.roomId,
          peerId: track.peerId,
          producerId: track.producerId,
          kind: track.kind,
          source: track.source,
        });
      } catch (err) {
        logger?.error('onTrackSilent handler threw', {
          recordingId: session.recordingId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  /** A track that ends: a quarter of the usual wait is enough to call it empty. */
  const checkTrackAtEnd = async (
    session: ActiveRecordingSession,
    track: ActiveTrack,
  ): Promise<void> => {
    if (silentTrackAfterMs > 0 && track.liveSince !== undefined) {
      await checkTrack(session, track, silentTrackAfterMs / 4);
    }
  };

  const watchTracks = (session: ActiveRecordingSession): void => {
    if (silentTrackAfterMs <= 0 || !session.mediaDriver.getConsumerActivity) return;
    let checking = false;
    session.trackWatch = setInterval(() => {
      if (checking) return;
      checking = true;
      void Promise.all(
        Array.from(session.tracks.values(), (track) =>
          checkTrack(session, track, silentTrackAfterMs),
        ),
      ).finally(() => {
        checking = false;
      });
    }, Math.max(50, silentTrackAfterMs / 5));
    session.trackWatch.unref?.();
  };

  const cleanupSessionMediaAndSocket = async (
    session: ActiveRecordingSession,
    skipMediaNodeCalls = false,
  ): Promise<void> => {
    clearInterval(session.trackWatch);
    const tracks = Array.from(session.tracks.values());
    session.tracks.clear();

    if (!skipMediaNodeCalls && tracks.length > 0) {
      await Promise.allSettled(
        tracks.flatMap((t) => [
          session.mediaDriver.closeConsumer({
            nodeId: session.mediaNodeId,
            consumerId: t.consumerId,
          }),
          session.mediaDriver.closeTransport({
            nodeId: session.mediaNodeId,
            transportId: t.transportId,
          }),
        ]),
      );
    }

    while (session.socketCleanups.length > 0) {
      const fn = session.socketCleanups.pop();
      try {
        fn?.();
      } catch {
        // Ignore cleanup errors
      }
    }
    try {
      session.socket.disconnect();
    } catch {
      // Ignore disconnect errors
    }
  };

  const sendCaptureEventBestEffort = (
    session: ActiveRecordingSession,
    event: Record<string, unknown>,
  ): void => {
    if (session.stopping) return;
    const payload: CaptureEventPayload = {
      recordingId: session.recordingId,
      event: normalizeCaptureEvent(event),
    };
    void sendRecorderRequest(
      session.socket,
      'capture.event',
      payload,
      Math.min(ackTimeoutMs, 4_000),
    ).catch((err) => {
      logger?.debug?.('capture.event request failed', {
        recordingId: session.recordingId,
        type: payload.event.type,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };

  const attachProducerToSession = (
    session: ActiveRecordingSession,
    params: { producerId: string; peerId: string; kind: MediaKind; source: MediaSource },
  ): Promise<void> => {
    const inFlight = session.attaching.get(params.producerId);
    if (inFlight) return inFlight;
    const task = attachProducerOnce(session, params).finally(() => {
      session.attaching.delete(params.producerId);
    });
    session.attaching.set(params.producerId, task);
    return task;
  };

  const attachProducerOnce = async (
    session: ActiveRecordingSession,
    params: {
      producerId: string;
      peerId: string;
      kind: MediaKind;
      source: MediaSource;
    },
  ): Promise<void> => {
    if (session.audioOnly && shouldSkipProducerForAudioOnly(params.kind, params.source)) {
      return;
    }
    if (session.tracks.has(params.producerId)) {
      return;
    }

    const trackId = params.producerId;
    const recorderKind = mapToRecorderTrackKind(params.kind, params.source);
    let plainTransportId: string | undefined;
    let consumerId: string | undefined;

    try {
      // 1. Create PlainTransport (`rtcpMux: false`, `comedia: false`) per docs/mediasoup.md
      const plainTransport = await session.mediaDriver.createPlainTransport({
        nodeId: session.mediaNodeId,
        routerId: session.routerId,
        enableSrtp,
        rtcpMux,
        comedia: false,
      });
      plainTransportId = plainTransport.id;

      // 2. Consume paused using recorder-safe RTP capabilities (no RTX, only video-orientation ext)
      const consumer = await session.mediaDriver.consume({
        nodeId: session.mediaNodeId,
        routerId: session.routerId,
        transportId: plainTransport.id,
        producerId: params.producerId,
        rtpCapabilities: session.recorderRtpCapabilities,
        paused: true,
      });
      consumerId = consumer.id;

      // Pin top simulcast/SVC layer on video consumers (best-effort for non-simulcast streams)
      if (consumer.kind === 'video') {
        await session.mediaDriver
          .setConsumerPreferredLayers({
            nodeId: session.mediaNodeId,
            consumerId: consumer.id,
            spatialLayer: 2,
            temporalLayer: 2,
          })
          .catch(() => {});
      }

      // 3. Allocate RTP/RTCP ports on recorder using consumer's exact rtpParameters
      const { codec, clockRate } = extractPrimaryCodec(consumer.rtpParameters, consumer.kind);
      const allocatePayload: AllocateTrackPayload = {
        recordingId: session.recordingId,
        trackId,
        peerId: params.peerId,
        kind: recorderKind,
        codec,
        clockRate,
        rtpParameters: consumer.rtpParameters,
      };

      const allocated = await sendRecorderRequest<AllocateTrackAck>(
        session.socket,
        'capture.allocateTrack',
        allocatePayload,
        ackTimeoutMs,
      );
      if (
        !allocated ||
        !allocated.ip ||
        !Number.isFinite(allocated.port) ||
        allocated.port <= 0
      ) {
        throw new MeetProtocolError(
          'INTERNAL_ERROR',
          `Recorder returned invalid capture.allocateTrack response for producer ${params.producerId}`,
        );
      }

      // 4. Connect PlainTransport to recorder's returned { ip, port, rtcpPort }
      await session.mediaDriver.connectPlainTransport({
        nodeId: session.mediaNodeId,
        transportId: plainTransport.id,
        ip: allocated.ip,
        port: allocated.port,
        ...(allocated.rtcpPort !== undefined ? { rtcpPort: allocated.rtcpPort } : {}),
      });

      // 5. Resume consumer and request initial keyframe for video tracks
      await session.mediaDriver.resumeConsumer({
        nodeId: session.mediaNodeId,
        consumerId: consumer.id,
      });
      if (consumer.kind === 'video') {
        await session.mediaDriver
          .requestConsumerKeyFrame({
            nodeId: session.mediaNodeId,
            consumerId: consumer.id,
          })
          .catch(() => {});
      }

      // 6. Tell recorder where the SFU listens for RTCP NACK/PLI feedback
      const rtcpIp =
        sfuRtcpIpOverride ??
        (plainTransport.ip && plainTransport.ip !== '0.0.0.0' ? plainTransport.ip : '127.0.0.1');
      const rtcpPort = plainTransport.rtcpPort ?? plainTransport.port;

      const connectedPayload: TrackConnectedPayload = {
        recordingId: session.recordingId,
        trackId,
        consumerId: consumer.id,
        rtcp: {
          ip: rtcpIp,
          port: rtcpPort,
        },
      };

      await sendRecorderRequest<{ ok?: boolean }>(
        session.socket,
        'capture.trackConnected',
        connectedPayload,
        ackTimeoutMs,
      );

      session.tracks.set(params.producerId, {
        trackId,
        producerId: params.producerId,
        peerId: params.peerId,
        kind: params.kind,
        source: params.source,
        recorderKind,
        transportId: plainTransport.id,
        consumerId: consumer.id,
      });

      if (recorderKind === 'screen') {
        sendCaptureEventBestEffort(session, {
          type: 'share.started',
          peerId: params.peerId,
          trackId,
        });
      }
    } catch (err) {
      await Promise.allSettled([
        consumerId
          ? session.mediaDriver.closeConsumer({
              nodeId: session.mediaNodeId,
              consumerId,
            })
          : Promise.resolve(),
        plainTransportId
          ? session.mediaDriver.closeTransport({
              nodeId: session.mediaNodeId,
              transportId: plainTransportId,
            })
          : Promise.resolve(),
      ]);
      throw err;
    }
  };

  const stopRecordingInternal = async (
    recordingId: string,
    reason: RecordingStopReason,
    options: { skipMediaNodeCalls?: boolean } = {},
  ): Promise<void> => {
    const session = activeSessions.get(recordingId);
    if (!session || session.stopping) return;
    session.stopping = true;
    activeSessions.delete(recordingId);
    if (!options.skipMediaNodeCalls) {
      await Promise.all(Array.from(session.tracks.values(), (t) => checkTrackAtEnd(session, t)));
    }

    const stopPayload: CaptureStopPayload = {
      recordingId,
      reason: mapToRecorderStopReason(reason),
    };

    try {
      await sendRecorderRequest(
        session.socket,
        'capture.stop',
        stopPayload,
        Math.min(ackTimeoutMs, 5_000),
      );
    } catch (err) {
      logger?.warn('capture.stop request failed during recording teardown', {
        recordingId,
        reason: stopPayload.reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    await cleanupSessionMediaAndSocket(session, Boolean(options.skipMediaNodeCalls));
  };

  const driver: RecorderEgressDriver = {
    async startRecording(
      params: EgressStartParams,
      mediaDriver: MediaPlaneDriver,
    ): Promise<{ recorderId: string }> {
      if (closed) {
        throw new MeetProtocolError('RECORDING_NOT_CONFIGURED', 'Recorder egress driver is closed');
      }
      if (activeSessions.has(params.recordingId)) {
        throw new MeetProtocolError(
          'RECORDING_ALREADY_ACTIVE',
          `Recording ${params.recordingId} is already active`,
        );
      }

      const endpoint = await discoverRecorderEndpoint(config, cmdRedis);
      const socket = socketFactory(endpoint.url, {
        query: { clientId, secret },
        transports: ['websocket'],
        reconnection: false,
      });

      const startedAt = Date.now();
      const prefix = (
        params.prefix ?? `recordings/${params.roomId}/${params.recordingId}`
      ).replace(/^\/+|\/+$/g, '');

      try {
        await waitForRecorderReady(socket, connectTimeoutMs);

        const routerRtpCapabilities = await mediaDriver.getRouterRtpCapabilities({
          nodeId: params.mediaNodeId,
          routerId: params.routerId,
        });
        const recorderRtpCapabilities = buildRecorderRtpCapabilities(routerRtpCapabilities);

        const peers: RecorderPeerInfo[] = params.peers.map((p) => ({
          peerId: p.peerId,
          userId: p.participantId,
          name: p.displayName,
          ...(p.role ? { userType: p.role } : {}),
        }));

        const startPayload: CaptureStartPayload = {
          recordingId: params.recordingId,
          startedAt,
          prefix,
          scopeId: params.roomId,
          policy,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.startedByName !== undefined ? { startedByName: params.startedByName } : {}),
          metadata: {
            ...(params.metadata ?? {}),
            roomId: params.roomId,
            audioOnly: Boolean(params.audioOnly),
          },
          peers,
        };

        const startAck = await sendRecorderRequest<CaptureStartAck>(
          socket,
          'capture.start',
          startPayload,
          ackTimeoutMs,
        );
        if (startAck && startAck.ok === false) {
          throw new MeetProtocolError(
            'INTERNAL_ERROR',
            startAck.error ?? `Recorder rejected capture.start for ${params.recordingId}`,
          );
        }

        const session: ActiveRecordingSession = {
          recordingId: params.recordingId,
          roomId: params.roomId,
          mediaNodeId: params.mediaNodeId,
          routerId: params.routerId,
          prefix,
          audioOnly: Boolean(params.audioOnly),
          startedAt,
          recorderId: endpoint.id,
          socket,
          mediaDriver,
          recorderRtpCapabilities,
          tracks: new Map(),
          attaching: new Map(),
          socketCleanups: [],
          started: false,
          stopping: false,
        };

        const trackSocketListener = (
          event: string,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          listener: (...args: any[]) => void,
        ) => {
          socket.on(event, listener);
          session.socketCleanups.push(() => removeSocketListener(socket, event, listener));
        };

        const handleNeedKeyFrame = (payload?: NeedKeyFramePayload) => {
          if (!payload) return;
          if (payload.recordingId && payload.recordingId !== session.recordingId) return;

          let targetConsumerId = payload.consumerId;
          if (!targetConsumerId && payload.producerId) {
            targetConsumerId = session.tracks.get(payload.producerId)?.consumerId;
          }
          if (!targetConsumerId && payload.trackId) {
            for (const track of session.tracks.values()) {
              if (track.trackId === payload.trackId) {
                targetConsumerId = track.consumerId;
                break;
              }
            }
          }
          if (!targetConsumerId) return;

          void session.mediaDriver
            .requestConsumerKeyFrame({
              nodeId: session.mediaNodeId,
              consumerId: targetConsumerId,
            })
            .catch((err) => {
              logger?.warn('requestConsumerKeyFrame failed for recording track', {
                recordingId: session.recordingId,
                consumerId: targetConsumerId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
        };

        const handleCaptureEnded = (payload?: CaptureEndedPayload) => {
          if (!payload) return;
          if (payload.recordingId && payload.recordingId !== session.recordingId) return;

          const active = activeSessions.get(session.recordingId);
          if (active && !active.stopping) {
            active.stopping = true;
            activeSessions.delete(session.recordingId);
            void cleanupSessionMediaAndSocket(active, false);
          }

          const artifact = normalizeRecordingArtifact(
            payload as unknown as Record<string, unknown>,
            {
              recordingId: session.recordingId,
              roomId: session.roomId,
              prefix: session.prefix,
              startedAt: session.startedAt,
            },
          );
          if (artifact) {
            emitArtifact(artifact);
          }
        };

        trackSocketListener('notification', (envelope: RecorderNotificationEnvelope) => {
          if (!envelope || typeof envelope.method !== 'string') return;
          if (
            envelope.method === 'needKeyFrame' ||
            envelope.method === 'capture.requestKeyFrame'
          ) {
            handleNeedKeyFrame(envelope.data as NeedKeyFramePayload | undefined);
          } else if (envelope.method === 'captureEnded') {
            handleCaptureEnded(envelope.data as CaptureEndedPayload | undefined);
          }
        });

        trackSocketListener('disconnect', (reason: unknown) => {
          const active = activeSessions.get(session.recordingId);
          if (!active || active.stopping) return;
          active.stopping = true;
          activeSessions.delete(session.recordingId);
          logger?.warn('Recorder control socket disconnected during active recording', {
            recordingId: session.recordingId,
            reason: String(reason ?? 'disconnect'),
          });
          void cleanupSessionMediaAndSocket(active, false);
          if (!active.started) return;
          // Otherwise nobody learns that the rest of the call isn't being recorded. If the recorder
          // is still alive it reports the files it has over Redis later.
          emitArtifact({
            recordingId: session.recordingId,
            roomId: session.roomId,
            status: 'failed',
            prefix: session.prefix,
            artifacts: [],
            stopReason: 'recorder_lost',
            failReason: 'recorder_lost',
            startedAt: session.startedAt,
            completedAt: Date.now(),
          });
        });

        activeSessions.set(params.recordingId, session);
        knownRecordingMeta.set(params.recordingId, {
          roomId: params.roomId,
          prefix,
          startedAt,
        });

        // A track can close while the recorder starts: record the others. Only when none of them
        // can be attached is the recorder itself at fault.
        let attached = 0;
        let attachError: unknown;
        for (const producer of params.producers) {
          try {
            await attachProducerToSession(session, producer);
            attached += 1;
          } catch (err) {
            attachError = err;
            logger?.warn('Could not record a track at recording start', {
              recordingId: session.recordingId,
              producerId: producer.producerId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (attached === 0 && attachError) throw attachError;
        if (session.stopping) {
          throw new MeetProtocolError('INTERNAL_ERROR', 'Recorder disconnected while starting');
        }
        session.started = true;
        watchTracks(session);

        return { recorderId: endpoint.id };
      } catch (err) {
        const existing = activeSessions.get(params.recordingId);
        if (existing) {
          await stopRecordingInternal(params.recordingId, 'recorder_lost').catch(() => {});
        } else {
          try {
            socket.disconnect();
          } catch {
            // Ignore
          }
        }
        throw err;
      }
    },

    async attachProducer(params) {
      const session = activeSessions.get(params.recordingId);
      if (!session || session.stopping) {
        throw new MeetProtocolError(
          'RECORDING_NOT_ACTIVE',
          `Recording ${params.recordingId} is not active`,
        );
      }
      await attachProducerToSession(session, {
        producerId: params.producerId,
        peerId: params.peerId,
        kind: params.kind,
        source: params.source,
      });
    },

    async detachProducer(params) {
      const session = activeSessions.get(params.recordingId);
      if (!session || session.stopping) return;
      const track = session.tracks.get(params.producerId);
      if (!track) return;
      session.tracks.delete(params.producerId);
      await checkTrackAtEnd(session, track);

      await Promise.allSettled([
        session.mediaDriver.closeConsumer({
          nodeId: session.mediaNodeId,
          consumerId: track.consumerId,
        }),
        session.mediaDriver.closeTransport({
          nodeId: session.mediaNodeId,
          transportId: track.transportId,
        }),
      ]);

      if (track.recorderKind === 'screen') {
        sendCaptureEventBestEffort(session, {
          type: 'share.stopped',
          peerId: track.peerId,
          trackId: track.trackId,
        });
      }
      sendCaptureEventBestEffort(session, {
        type: 'track.stopped',
        peerId: track.peerId,
        trackId: track.trackId,
      });

      const releasePayload: ReleaseTrackPayload = {
        recordingId: session.recordingId,
        trackId: track.trackId,
      };
      try {
        await sendRecorderRequest(
          session.socket,
          'capture.releaseTrack',
          releasePayload,
          Math.min(ackTimeoutMs, 4_000),
        );
      } catch {
        // Best-effort notify recorder
      }
    },

    async emitEvent(recordingId, event) {
      const session = activeSessions.get(recordingId);
      if (!session || session.stopping) return;
      const payload: CaptureEventPayload = {
        recordingId,
        event: normalizeCaptureEvent(event),
      };
      await sendRecorderRequest(
        session.socket,
        'capture.event',
        payload,
        Math.min(ackTimeoutMs, 4_000),
      ).catch((err) => {
        logger?.debug?.('capture.event failed', {
          recordingId,
          type: payload.event.type,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },

    async stopRecording(recordingId, reason) {
      await stopRecordingInternal(recordingId, reason);
    },

    async handleMediaNodeLost(mediaNodeId: string): Promise<string[]> {
      const affectedIds: string[] = [];
      for (const session of Array.from(activeSessions.values())) {
        if (session.mediaNodeId === mediaNodeId && !session.stopping) {
          affectedIds.push(session.recordingId);
        }
      }

      await Promise.allSettled(
        affectedIds.map(async (recordingId) => {
          logger?.warn('Aborting active recording due to media node loss', {
            recordingId,
            mediaNodeId,
          });
          await stopRecordingInternal(recordingId, 'media_node_lost', {
            skipMediaNodeCalls: true,
          });
        }),
      );

      return affectedIds;
    },

    onTrackSilent(handler) {
      silentTrackHandlers.add(handler);
      return () => {
        silentTrackHandlers.delete(handler);
      };
    },

    onArtifactEvent(handler) {
      artifactHandlers.add(handler);
      return () => {
        artifactHandlers.delete(handler);
      };
    },

    async close() {
      if (closed) return;
      closed = true;

      const activeIds = Array.from(activeSessions.keys());
      await Promise.allSettled(
        activeIds.map((id) => stopRecordingInternal(id, 'server_lost')),
      );

      artifactHandlers.clear();
      knownRecordingMeta.clear();

      if (subRedis) {
        removeRedisListener(subRedis, onRedisMessage);
        // Never waits for the subscriber: without Redis, its last command would not finish
        if (redisSubscribed) {
          void subRedis.unsubscribe(...recordingEventsChannels).catch(() => {});
        }
        if (ownsSubRedis) subRedis.disconnect?.();
      }

      if (cmdRedis && ownsCmdRedis) {
        try {
          await cmdRedis.quit?.();
        } catch {
          cmdRedis.disconnect?.();
        }
      }
    },
  };

  return driver;
}
