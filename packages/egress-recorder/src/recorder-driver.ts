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
  type RecordingStopReason,
} from '@scriptechn/meet-protocol';
import {
  DEFAULT_RECORDING_EVENTS_CHANNEL,
  discoverRecorderEndpoint,
  normalizeRecordingArtifact,
} from './discovery.js';
import type {
  AllocateTrackAck,
  AllocateTrackPayload,
  CaptureEndedPayload,
  CaptureStartAck,
  CaptureStartPayload,
  NeedKeyFramePayload,
  RecorderEgressConfig,
  RecorderRedisCommandClientLike,
  RecorderRedisSubClientLike,
  RecorderSocketFactory,
  RecorderSocketLike,
  TrackConnectedPayload,
} from './types.js';

interface ActiveTrack {
  trackId: string;
  producerId: string;
  peerId: string;
  kind: MediaKind;
  source: MediaSource;
  transportId: string;
  consumerId: string;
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
  recorderRtpCapabilities?: Record<string, unknown>;
  tracks: Map<string, ActiveTrack>; // keyed by producerId
  socketCleanups: Array<() => void>;
  stopping: boolean;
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

function waitForSocketConnect(
  socket: RecorderSocketLike,
  timeoutMs: number,
): Promise<void> {
  if (socket.connected) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      removeSocketListener(socket, 'connect', onConnect);
      removeSocketListener(socket, 'connect_error', onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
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
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new MeetProtocolError(
          'INTERNAL_ERROR',
          `Recorder socket connection timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    socket.on('connect', onConnect);
    socket.on('connect_error', onError);
  });
}

function emitWithAck<TRes>(
  socket: RecorderSocketLike,
  event: string,
  payload: unknown,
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
          `Recorder Socket.IO event "${event}" timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    socket.emit(event, payload, (response: TRes) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(response);
    });
  });
}

function shouldSkipProducerForAudioOnly(kind: MediaKind, source: MediaSource): boolean {
  return kind === 'video' || source === 'webcam' || source === 'screen';
}

/**
 * Creates a production `RecorderEgressDriver` speaking the `scriptechn/mediasoup-recorder`
 * Socket.IO v5 + Redis protocol.
 *
 * Security & Reliability guarantees:
 * - Handshake sends `{ clientId, secret }` via query and NEVER logs `secret` or `redisUrl`.
 * - Supports Redis discovery (`recorders:` hash, lowest load) OR direct `recorderUrl`.
 * - Enforces `audioOnly: true` by skipping `webcam` / `screen` / `video` producers.
 * - `handleMediaNodeLost(mediaNodeId)` cleanly aborts affected recordings instead of
 *   leaving recordings stuck forever.
 * - Subscribes to Redis `recording-events` and emits normalized `RecordingArtifact` events.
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
  const connectTimeoutMs = config.connectTimeoutMs ?? 8_000;
  const ackTimeoutMs = config.ackTimeoutMs ?? 8_000;
  const recordingEventsChannel =
    config.recordingEventsChannel ?? DEFAULT_RECORDING_EVENTS_CHANNEL;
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
    }) as unknown as RecorderRedisSubClientLike;
    ownsSubRedis = true;
  }

  const activeSessions = new Map<string, ActiveRecordingSession>();
  const knownRecordingMeta = new Map<
    string,
    { roomId: string; prefix: string; startedAt: number }
  >();
  const artifactHandlers = new Set<(artifact: RecordingArtifact) => void>();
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
    if (channel !== recordingEventsChannel || closed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawMessage) as Record<string, unknown>;
    } catch {
      logger?.warn('Malformed JSON received on recording-events channel');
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
      .subscribe(recordingEventsChannel)
      .then(() => {
        redisSubscribed = true;
      })
      .catch((err) => {
        logger?.warn('Failed to subscribe to recording-events Redis channel', {
          channel: recordingEventsChannel,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  const cleanupSessionMediaAndSocket = async (
    session: ActiveRecordingSession,
    skipMediaNodeCalls = false,
  ): Promise<void> => {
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

  const attachProducerToSession = async (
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

    let plainTransportId: string | undefined;
    let consumerId: string | undefined;

    try {
      const plainTransport = await session.mediaDriver.createPlainTransport({
        nodeId: session.mediaNodeId,
        routerId: session.routerId,
        enableSrtp,
        rtcpMux,
        comedia: false,
      });
      plainTransportId = plainTransport.id;

      const allocatePayload: AllocateTrackPayload = {
        recordingId: session.recordingId,
        peerId: params.peerId,
        producerId: params.producerId,
        kind: params.kind,
        source: params.source,
        enableSrtp,
        ...(plainTransport.srtpParameters
          ? { srtpParameters: plainTransport.srtpParameters }
          : {}),
      };

      const allocated = await emitWithAck<AllocateTrackAck>(
        session.socket,
        'capture.allocateTrack',
        allocatePayload,
        ackTimeoutMs,
      );
      if (!allocated || allocated.ok === false || !allocated.trackId || !allocated.ip || !allocated.port) {
        throw new MeetProtocolError(
          'INTERNAL_ERROR',
          allocated?.error ?? `Recorder rejected capture.allocateTrack for producer ${params.producerId}`,
        );
      }

      const rtpCapabilities =
        allocated.rtpCapabilities ??
        session.recorderRtpCapabilities ??
        (await session.mediaDriver.getRouterRtpCapabilities({
          nodeId: session.mediaNodeId,
          routerId: session.routerId,
        }));

      const consumer = await session.mediaDriver.consume({
        nodeId: session.mediaNodeId,
        routerId: session.routerId,
        transportId: plainTransport.id,
        producerId: params.producerId,
        rtpCapabilities,
        paused: true,
      });
      consumerId = consumer.id;

      await session.mediaDriver.connectPlainTransport({
        nodeId: session.mediaNodeId,
        transportId: plainTransport.id,
        ip: allocated.ip,
        port: allocated.port,
        ...(allocated.rtcpPort !== undefined ? { rtcpPort: allocated.rtcpPort } : {}),
        ...(allocated.srtpParameters ? { srtpParameters: allocated.srtpParameters } : {}),
      });

      const connectedPayload: TrackConnectedPayload = {
        recordingId: session.recordingId,
        trackId: allocated.trackId,
        peerId: params.peerId,
        producerId: params.producerId,
        consumerId: consumer.id,
        kind: params.kind,
        source: params.source,
        rtpParameters: consumer.rtpParameters,
      };

      const connectedAck = await emitWithAck<{ ok?: boolean; error?: string }>(
        session.socket,
        'capture.trackConnected',
        connectedPayload,
        ackTimeoutMs,
      );
      if (connectedAck && connectedAck.ok === false) {
        throw new MeetProtocolError(
          'INTERNAL_ERROR',
          connectedAck.error ?? `Recorder rejected capture.trackConnected for track ${allocated.trackId}`,
        );
      }

      await session.mediaDriver.resumeConsumer({
        nodeId: session.mediaNodeId,
        consumerId: consumer.id,
      });

      session.tracks.set(params.producerId, {
        trackId: allocated.trackId,
        producerId: params.producerId,
        peerId: params.peerId,
        kind: params.kind,
        source: params.source,
        transportId: plainTransport.id,
        consumerId: consumer.id,
      });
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

    try {
      await emitWithAck(
        session.socket,
        'capture.stop',
        { recordingId, reason },
        Math.min(ackTimeoutMs, 5_000),
      );
    } catch (err) {
      logger?.warn('capture.stop ack failed during recording teardown', {
        recordingId,
        reason,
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
        reconnection: true,
      });

      const startedAt = Date.now();
      const prefix = (
        params.prefix ?? `recordings/${params.roomId}/${params.recordingId}`
      ).replace(/\/+$/, '');

      try {
        await waitForSocketConnect(socket, connectTimeoutMs);

        const startPayload: CaptureStartPayload = {
          recordingId: params.recordingId,
          roomId: params.roomId,
          startedAt,
          prefix,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.startedByName !== undefined ? { startedByName: params.startedByName } : {}),
          audioOnly: Boolean(params.audioOnly),
          ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
          peers: params.peers,
        };

        const startAck = await emitWithAck<CaptureStartAck>(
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
          recorderRtpCapabilities: startAck?.rtpCapabilities,
          tracks: new Map(),
          socketCleanups: [],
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

        trackSocketListener('needKeyFrame', (payload: NeedKeyFramePayload) => {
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
        });

        trackSocketListener('captureEnded', (payload: CaptureEndedPayload) => {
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
        });

        activeSessions.set(params.recordingId, session);
        knownRecordingMeta.set(params.recordingId, {
          roomId: params.roomId,
          prefix,
          startedAt,
        });

        for (const producer of params.producers) {
          await attachProducerToSession(session, producer);
        }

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

      try {
        await emitWithAck(
          session.socket,
          'capture.detachTrack',
          {
            recordingId: session.recordingId,
            trackId: track.trackId,
            producerId: track.producerId,
          },
          Math.min(ackTimeoutMs, 4_000),
        );
      } catch {
        // Best-effort notify recorder
      }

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
    },

    async emitEvent(recordingId, event) {
      const session = activeSessions.get(recordingId);
      if (!session || session.stopping) return;
      const payload = {
        recordingId,
        timestamp: typeof event.timestamp === 'number' ? event.timestamp : Date.now(),
        ...event,
      };
      session.socket.emit('capture.event', payload);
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
        if (redisSubscribed) {
          try {
            await subRedis.unsubscribe(recordingEventsChannel);
          } catch {
            // Ignore shutdown errors
          }
        }
        if (ownsSubRedis) {
          try {
            await subRedis.quit?.();
          } catch {
            subRedis.disconnect?.();
          }
        }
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
