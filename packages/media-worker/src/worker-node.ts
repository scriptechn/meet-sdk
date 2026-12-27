import Redis from 'ioredis';
import {
  MeetProtocolError,
  type MediaKind,
  type MediaSource,
  type MediaWorkerRpcRequest,
  type MediaWorkerRpcResponse,
} from '@scriptechn/meet-protocol';
import { MediaWorkerEngine } from './engine.js';
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TTL_SECONDS,
  mediaAudioLevelsChannel,
  mediaNodeKey,
  mediaRpcChannel,
  mediaRpcReplyChannel,
} from './redis-keys.js';
import type {
  MediaWorkerNode,
  MediaWorkerNodeConfig,
  RedisCommandClientLike,
  RedisSubClientLike,
} from './types.js';

function removeRedisMessageListener(
  sub: RedisSubClientLike,
  listener: (channel: string, message: string) => void,
): void {
  if (typeof sub.off === 'function') {
    sub.off('message', listener);
  } else if (typeof sub.removeListener === 'function') {
    sub.removeListener('message', listener);
  }
}

async function dispatchRpcAction(
  engine: MediaWorkerEngine,
  req: MediaWorkerRpcRequest,
): Promise<unknown> {
  const d = req.data;
  switch (req.action) {
    case 'createRouter':
      return engine.createRouter({ roomId: String(d.roomId) });
    case 'closeRouter':
      await engine.closeRouter({ routerId: String(d.routerId) });
      return {};
    case 'getRouterRtpCapabilities':
      return engine.getRouterRtpCapabilities({ routerId: String(d.routerId) });
    case 'createWebRtcTransport':
      return engine.createWebRtcTransport({
        routerId: String(d.routerId),
        peerId: String(d.peerId),
        direction: d.direction as 'send' | 'recv',
        forceTcp: d.forceTcp as boolean | undefined,
      });
    case 'connectWebRtcTransport':
      await engine.connectWebRtcTransport({
        transportId: String(d.transportId),
        dtlsParameters: (d.dtlsParameters ?? {}) as Record<string, unknown>,
      });
      return {};
    case 'restartIce':
      return engine.restartIce({ transportId: String(d.transportId) });
    case 'closeTransport':
      await engine.closeTransport({ transportId: String(d.transportId) });
      return {};
    case 'produce':
      return engine.produce({
        transportId: String(d.transportId),
        kind: d.kind as MediaKind,
        source: d.source as MediaSource,
        rtpParameters: (d.rtpParameters ?? {}) as Record<string, unknown>,
        appData: d.appData as Record<string, unknown> | undefined,
      });
    case 'closeProducer':
      await engine.closeProducer({ producerId: String(d.producerId) });
      return {};
    case 'pauseProducer':
      await engine.pauseProducer({ producerId: String(d.producerId) });
      return {};
    case 'resumeProducer':
      await engine.resumeProducer({ producerId: String(d.producerId) });
      return {};
    case 'getProducerLoss':
      return { loss: await engine.getProducerLoss({ producerId: String(d.producerId) }) };
    case 'consume':
      return engine.consume({
        routerId: String(d.routerId),
        transportId: String(d.transportId),
        producerId: String(d.producerId),
        rtpCapabilities: (d.rtpCapabilities ?? {}) as Record<string, unknown>,
        paused: d.paused as boolean | undefined,
      });
    case 'closeConsumer':
      await engine.closeConsumer({ consumerId: String(d.consumerId) });
      return {};
    case 'pauseConsumer':
      await engine.pauseConsumer({ consumerId: String(d.consumerId) });
      return {};
    case 'resumeConsumer':
      await engine.resumeConsumer({ consumerId: String(d.consumerId) });
      return {};
    case 'setConsumerPreferredLayers':
      await engine.setConsumerPreferredLayers({
        consumerId: String(d.consumerId),
        spatialLayer: Number(d.spatialLayer),
        temporalLayer: d.temporalLayer !== undefined ? Number(d.temporalLayer) : undefined,
      });
      return {};
    case 'setConsumerPriority':
      await engine.setConsumerPriority({
        consumerId: String(d.consumerId),
        priority: Number(d.priority),
      });
      return {};
    case 'getConsumerActivity':
      return { activity: await engine.getConsumerActivity({ consumerId: String(d.consumerId) }) };
    case 'requestConsumerKeyFrame':
      await engine.requestConsumerKeyFrame({ consumerId: String(d.consumerId) });
      return {};
    case 'createPlainTransport':
      return engine.createPlainTransport({
        routerId: String(d.routerId),
        enableSrtp: d.enableSrtp as boolean | undefined,
        rtcpMux: d.rtcpMux as boolean | undefined,
        comedia: d.comedia as boolean | undefined,
      });
    case 'connectPlainTransport':
      await engine.connectPlainTransport({
        transportId: String(d.transportId),
        ip: String(d.ip),
        port: Number(d.port),
        rtcpPort: d.rtcpPort !== undefined ? Number(d.rtcpPort) : undefined,
        srtpParameters: d.srtpParameters as Record<string, unknown> | undefined,
      });
      return {};
    case 'pipeProducerToRouter':
      return engine.pipeProducerToRouter({
        sourceRouterId: String(d.sourceRouterId),
        targetRouterId: String(d.targetRouterId),
        producerId: String(d.producerId),
      });
    default: {
      const exhaustive: never = req.action;
      throw new MeetProtocolError('UNKNOWN_ACTION', `Unsupported RPC action: ${String(exhaustive)}`);
    }
  }
}

/**
 * Starts a remote mediasoup worker node connected to Redis:
 * - Registers heartbeat in `meet:media-nodes:{nodeId}` with 10s TTL, refreshed every 3s.
 * - Subscribes to `meet:rpc:media:{nodeId}` and publishes responses to `meet:rpc:reply:{replyTo}`.
 * - Supports graceful `drain()` so active calls finish naturally while new rooms are excluded.
 */
export async function startMediaWorker(config: MediaWorkerNodeConfig): Promise<MediaWorkerNode> {
  const engine = new MediaWorkerEngine(config);
  const logger = config.logger;
  const heartbeatTtlSeconds = config.heartbeatTtlSeconds ?? DEFAULT_HEARTBEAT_TTL_SECONDS;
  const heartbeatIntervalMs = config.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;

  let ownsCmdRedis = false;
  let ownsSubRedis = false;

  let cmdRedis: RedisCommandClientLike;
  let subRedis: RedisSubClientLike;

  if (config.redis && config.subRedis) {
    cmdRedis = config.redis;
    subRedis = config.subRedis;
  } else if (config.redisUrl) {
    const cmd = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
    // The ready check would clash with subscribing right after connecting, and lose the subscription
    const sub = new Redis(config.redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false });
    cmdRedis = cmd as unknown as RedisCommandClientLike;
    subRedis = sub as unknown as RedisSubClientLike;
    ownsCmdRedis = true;
    ownsSubRedis = true;
  } else {
    throw new MeetProtocolError(
      'MEDIA_WORKER_UNAVAILABLE',
      'MediaWorkerNode requires either redisUrl or { redis, subRedis } clients',
    );
  }

  await engine.init();

  const rpcChannel = mediaRpcChannel(engine.nodeId);
  const audioLevelsChannel = mediaAudioLevelsChannel(config.keyPrefix);
  const nodeKey = mediaNodeKey(engine.nodeId);
  let closed = false;
  let consecutiveHeartbeatFailures = 0;
  const maxMissedHeartbeats = Math.max(2, Math.ceil((heartbeatTtlSeconds * 1000) / heartbeatIntervalMs));

  const unsubAudioLevels = engine.onAudioLevels((event) => {
    if (closed) return;
    const payload = JSON.stringify({
      roomId: event.roomId,
      activeSpeakerPeerId: event.activeSpeakerPeerId,
      ...(event.volume !== undefined ? { volume: event.volume } : {}),
      levels: event.levels,
    });
    void cmdRedis.publish(audioLevelsChannel, payload).catch((err) => {
      logger?.warn('Failed to publish audio levels event', {
        nodeId: engine.nodeId,
        roomId: event.roomId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });

  const publishHeartbeat = async (): Promise<void> => {
    if (closed) return;
    const heartbeat = engine.getHeartbeat();
    await cmdRedis.setex(nodeKey, heartbeatTtlSeconds, JSON.stringify(heartbeat));
    consecutiveHeartbeatFailures = 0;
  };

  const onMessage = (channel: string, rawMessage: string) => {
    if (channel !== rpcChannel || closed) return;

    void (async () => {
      let req: MediaWorkerRpcRequest;
      try {
        req = JSON.parse(rawMessage) as MediaWorkerRpcRequest;
      } catch {
        logger?.warn('Received malformed RPC payload on media worker channel', {
          nodeId: engine.nodeId,
        });
        return;
      }

      if (!req?.id || !req?.replyTo || !req?.action) {
        return;
      }

      // Drop stale RPC commands whose caller has already timed out (prevents orphan resources)
      if (typeof req.sentAt === 'number' && Date.now() - req.sentAt > 15_000) {
        return;
      }

      let response: MediaWorkerRpcResponse;
      try {
        const result = await dispatchRpcAction(engine, req);
        response = { id: req.id, ok: true, data: result };
      } catch (err) {
        if (err instanceof MeetProtocolError) {
          response = {
            id: req.id,
            ok: false,
            error: { code: err.code, message: err.message },
          };
        } else {
          response = {
            id: req.id,
            ok: false,
            error: {
              code: 'MEDIA_WORKER_ERROR',
              message: err instanceof Error ? err.message : 'Media worker RPC failure',
            },
          };
        }
      }

      try {
        await cmdRedis.publish(mediaRpcReplyChannel(req.replyTo), JSON.stringify(response));
      } catch (pubErr) {
        logger?.error('Failed to publish RPC reply', {
          nodeId: engine.nodeId,
          action: req.action,
          error: pubErr instanceof Error ? pubErr.message : String(pubErr),
        });
      }
    })();
  };

  subRedis.on('message', onMessage);
  await subRedis.subscribe(rpcChannel);
  await publishHeartbeat();

  const heartbeatTimer = setInterval(() => {
    void publishHeartbeat().catch(async (err) => {
      consecutiveHeartbeatFailures += 1;
      logger?.warn('Failed to refresh media node heartbeat', {
        nodeId: engine.nodeId,
        consecutiveFailures: consecutiveHeartbeatFailures,
        error: err instanceof Error ? err.message : String(err),
      });
      // Self-fence if heartbeat TTL has likely expired so we don't hold zombie routers after partition (H12)
      if (consecutiveHeartbeatFailures >= maxMissedHeartbeats) {
        logger?.error('Media node lost Redis heartbeat lease; self-fencing local routers', {
          nodeId: engine.nodeId,
        });
        await engine.closeAllRouters?.().catch(() => {});
      }
    });
  }, heartbeatIntervalMs);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  logger?.info('Media worker node started', {
    nodeId: engine.nodeId,
    region: engine.region,
    workers: engine.getStats().workers,
  });

  return {
    nodeId: engine.nodeId,
    region: engine.region,

    getStatus() {
      return engine.getStatus();
    },

    getStats() {
      return engine.getStats();
    },

    async publishHeartbeatNow() {
      await publishHeartbeat();
    },

    async drain() {
      engine.drain();
      await publishHeartbeat();
      logger?.info('Media worker node entered draining state', {
        nodeId: engine.nodeId,
        activeRouters: engine.getStats().routers,
      });
    },

    async waitForDrain(timeoutMs = 60_000) {
      return engine.waitForZeroRouters(timeoutMs);
    },

    async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeatTimer);
      unsubAudioLevels();

      removeRedisMessageListener(subRedis, onMessage);
      // Never waits for the subscriber: without Redis, its last command would not finish
      void subRedis.unsubscribe(rpcChannel).catch(() => {});
      if (ownsSubRedis) subRedis.disconnect?.();
      try {
        await cmdRedis.del(nodeKey);
      } catch {
        // Ignore errors while shutting down
      }

      await engine.close();

      if (ownsCmdRedis) {
        try {
          await cmdRedis.quit?.();
        } catch {
          cmdRedis.disconnect?.();
        }
      }
    },
  };
}
