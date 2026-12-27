import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import {
  MeetErrorCodeSchema,
  MeetProtocolError,
  MediaNodeHeartbeatSchema,
  type CreatedConsumerInfo,
  type CreatedTransportInfo,
  type MediaAudioLevelsEvent,
  type MediaNodeHeartbeat,
  type MediaWorkerRpcAction,
  type MediaWorkerRpcRequest,
  type MediaWorkerRpcResponse,
  type PlainTransportInfo,
} from '@scriptechn/meet-protocol';
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_RPC_TIMEOUT_MS,
  MEDIA_NODE_KEY_PREFIX,
  mediaAudioLevelsChannel,
  mediaRpcChannel,
  mediaRpcReplyChannel,
} from './redis-keys.js';
import type {
  RedisCommandClientLike,
  RedisSubClientLike,
  RemoteMediaDriver,
  RemoteMediaDriverConfig,
} from './types.js';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  nodeId: string;
  action: MediaWorkerRpcAction;
}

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

async function listNodeKeys(redis: RedisCommandClientLike): Promise<string[]> {
  const pattern = `${MEDIA_NODE_KEY_PREFIX}*`;
  if (typeof redis.scan === 'function') {
    const found: string[] = [];
    let cursor = '0';
    let guard = 0;
    do {
      const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      for (const k of batch) found.push(k);
      cursor = String(nextCursor);
      guard += 1;
    } while (cursor !== '0' && guard < 1000);
    return found;
  }
  if (typeof redis.keys === 'function') {
    return redis.keys(pattern);
  }
  return [];
}

async function fetchRawHeartbeats(
  redis: RedisCommandClientLike,
  keys: string[],
): Promise<Array<string | null>> {
  if (keys.length === 0) return [];
  if (typeof redis.mget === 'function') {
    return redis.mget(...keys);
  }
  return Promise.all(keys.map((k) => redis.get(k)));
}

/**
 * Creates a remote `MediaPlaneDriver` (`mode: 'remote'`) that dispatches all mediasoup
 * control operations to remote `@scriptechn/meet-media-worker` nodes over Redis RPC.
 *
 * Features:
 * - Auto-discovers healthy non-draining nodes from `meet:media-nodes:*` TTL keys.
 * - Lowest CPU load placement, preferring nodes in the requested `region`.
 * - Correlated Redis pub/sub RPC with configurable timeout (`MEDIA_WORKER_TIMEOUT`).
 * - Heartbeat loss monitor emitting `onNodeLost(nodeId)` when a node expires.
 * - Supports both same-node and cross-node `pipeProducerToRouter`.
 */
export async function createRemoteMediaDriver(
  config: RemoteMediaDriverConfig,
): Promise<RemoteMediaDriver> {
  const driverId = config.driverId?.trim() || `ctrl-${randomUUID().slice(0, 12)}`;
  const rpcTimeoutMs = config.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const heartbeatPollIntervalMs =
    config.heartbeatPollIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const logger = config.logger;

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
      'RemoteMediaDriver requires either redisUrl or { redis, subRedis } clients',
    );
  }

  const replyChannel = mediaRpcReplyChannel(driverId);
  const audioLevelsChannel = mediaAudioLevelsChannel(config.keyPrefix);
  const pending = new Map<string, PendingRpc>();
  const nodeLostHandlers = new Set<(nodeId: string) => void>();
  const audioLevelHandlers = new Set<(event: MediaAudioLevelsEvent) => void>();
  const knownNodeIds = new Set<string>();
  let closed = false;

  const onMessage = (channel: string, rawMessage: string) => {
    if (channel === audioLevelsChannel) {
      if (audioLevelHandlers.size === 0 || closed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawMessage);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.roomId !== 'string' || !obj.roomId) return;

      const activeSpeakerPeerId =
        typeof obj.activeSpeakerPeerId === 'string' ? obj.activeSpeakerPeerId : null;
      const volume =
        typeof obj.volume === 'number' && Number.isFinite(obj.volume) ? obj.volume : undefined;
      const levels: Record<string, number> = {};
      if (obj.levels && typeof obj.levels === 'object' && !Array.isArray(obj.levels)) {
        for (const [k, v] of Object.entries(obj.levels as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isFinite(v)) {
            levels[k] = v;
          }
        }
      }

      const event: MediaAudioLevelsEvent = {
        roomId: obj.roomId,
        activeSpeakerPeerId,
        ...(volume !== undefined ? { volume } : {}),
        levels,
      };
      for (const handler of Array.from(audioLevelHandlers)) {
        try {
          handler(event);
        } catch (err) {
          logger?.error('onAudioLevels handler threw error', {
            roomId: event.roomId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    if (channel !== replyChannel) return;

    let res: MediaWorkerRpcResponse;
    try {
      res = JSON.parse(rawMessage) as MediaWorkerRpcResponse;
    } catch {
      return;
    }

    const entry = pending.get(res.id);
    if (!entry) return;
    pending.delete(res.id);
    clearTimeout(entry.timer);

    if (res.ok) {
      entry.resolve(res.data);
    } else {
      const parsedCode = MeetErrorCodeSchema.safeParse(res.error?.code);
      const code = parsedCode.success ? parsedCode.data : 'MEDIA_WORKER_ERROR';
      entry.reject(new MeetProtocolError(code, res.error?.message ?? 'Media worker RPC failed'));
    }
  };

  subRedis.on('message', onMessage);
  await subRedis.subscribe(replyChannel, audioLevelsChannel);

  const readAllLiveHeartbeats = async (): Promise<MediaNodeHeartbeat[]> => {
    const keys = await listNodeKeys(cmdRedis);
    if (keys.length === 0) return [];
    const values = await fetchRawHeartbeats(cmdRedis, keys);
    const nodes: MediaNodeHeartbeat[] = [];
    for (const raw of values) {
      if (!raw) continue;
      try {
        const parsed = MediaNodeHeartbeatSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          nodes.push(parsed.data);
        }
      } catch {
        // Ignore malformed entries
      }
    }
    return nodes;
  };

  const checkNodesNow = async (): Promise<string[]> => {
    if (closed) return [];
    const liveNodes = await readAllLiveHeartbeats();
    const liveIds = new Set(liveNodes.map((n) => n.nodeId));
    const lostIds: string[] = [];

    for (const prevId of Array.from(knownNodeIds)) {
      if (!liveIds.has(prevId)) {
        knownNodeIds.delete(prevId);
        lostIds.push(prevId);
      }
    }
    for (const liveId of liveIds) {
      knownNodeIds.add(liveId);
    }

    for (const lostId of lostIds) {
      for (const handler of Array.from(nodeLostHandlers)) {
        try {
          handler(lostId);
        } catch (err) {
          logger?.error('onNodeLost handler threw error', {
            lostNodeId: lostId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return lostIds;
  };

  let pollTimer: ReturnType<typeof setInterval> | undefined;
  if (heartbeatPollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      void checkNodesNow().catch(() => {
        // Ignore transient poll errors
      });
    }, heartbeatPollIntervalMs);
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  }

  const rpc = async <T>(
    nodeId: string,
    action: MediaWorkerRpcAction,
    data: Record<string, unknown>,
  ): Promise<T> => {
    if (closed) {
      throw new MeetProtocolError('MEDIA_WORKER_UNAVAILABLE', 'RemoteMediaDriver is closed');
    }

    const id = randomUUID();
    const request: MediaWorkerRpcRequest = {
      id,
      replyTo: driverId,
      action,
      data,
      sentAt: Date.now(),
    };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new MeetProtocolError(
            'MEDIA_WORKER_TIMEOUT',
            `RPC "${action}" to media node "${nodeId}" timed out after ${rpcTimeoutMs}ms`,
            { nodeId, action, rpcTimeoutMs },
          ),
        );
      }, rpcTimeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        nodeId,
        action,
      });

      void cmdRedis
        .publish(mediaRpcChannel(nodeId), JSON.stringify(request))
        .catch((err) => {
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          clearTimeout(entry.timer);
          reject(
            new MeetProtocolError(
              'MEDIA_WORKER_UNAVAILABLE',
              `Failed to publish RPC "${action}" to node "${nodeId}": ${
                err instanceof Error ? err.message : String(err)
              }`,
            ),
          );
        });
    });
  };

  const sortByLoad = (nodes: MediaNodeHeartbeat[]): MediaNodeHeartbeat[] =>
    [...nodes].sort((a, b) => {
      if (a.cpuLoad !== b.cpuLoad) return a.cpuLoad - b.cpuLoad;
      if (a.activeRouters !== b.activeRouters) return a.activeRouters - b.activeRouters;
      return a.nodeId.localeCompare(b.nodeId);
    });

  const listHealthyNodes = async (region?: string): Promise<MediaNodeHeartbeat[]> => {
    const allLive = await readAllLiveHeartbeats();
    for (const n of allLive) {
      knownNodeIds.add(n.nodeId);
    }
    const ready = allLive.filter((n) => n.status === 'ready');
    const filtered = region ? ready.filter((n) => n.region === region) : ready;
    return sortByLoad(filtered);
  };

  const selectNodeForPlacement = async (region?: string): Promise<MediaNodeHeartbeat> => {
    const allReady = await listHealthyNodes();
    if (allReady.length === 0) {
      throw new MeetProtocolError('MEDIA_WORKER_UNAVAILABLE', 'No healthy media worker nodes available');
    }
    if (region) {
      const inRegion = allReady.filter((n) => n.region === region);
      if (inRegion.length > 0) {
        return inRegion[0]!;
      }
    }
    return allReady[0]!;
  };

  // Seed known nodes on startup
  await checkNodesNow().catch(() => {});

  const driver: RemoteMediaDriver = {
    mode: 'remote',
    checkNodesNow,
    listHealthyNodes,

    async createRouter(params) {
      let targetNodeId = params.nodeId;
      if (!targetNodeId) {
        const selected = await selectNodeForPlacement(params.region);
        targetNodeId = selected.nodeId;
      }
      const res = await rpc<{
        nodeId: string;
        routerId: string;
        rtpCapabilities: Record<string, unknown>;
      }>(targetNodeId, 'createRouter', { roomId: params.roomId });
      knownNodeIds.add(res.nodeId);
      return res;
    },

    async closeRouter(params) {
      await rpc(params.nodeId, 'closeRouter', { routerId: params.routerId });
    },

    async getRouterRtpCapabilities(params) {
      return rpc<Record<string, unknown>>(params.nodeId, 'getRouterRtpCapabilities', {
        routerId: params.routerId,
      });
    },

    async createWebRtcTransport(params) {
      return rpc<CreatedTransportInfo>(params.nodeId, 'createWebRtcTransport', {
        routerId: params.routerId,
        peerId: params.peerId,
        direction: params.direction,
        forceTcp: params.forceTcp,
      });
    },

    async connectWebRtcTransport(params) {
      await rpc(params.nodeId, 'connectWebRtcTransport', {
        transportId: params.transportId,
        dtlsParameters: params.dtlsParameters,
      });
    },

    async restartIce(params) {
      return rpc<Record<string, unknown>>(params.nodeId, 'restartIce', {
        transportId: params.transportId,
      });
    },

    async closeTransport(params) {
      await rpc(params.nodeId, 'closeTransport', { transportId: params.transportId });
    },

    async produce(params) {
      return rpc<{ producerId: string }>(params.nodeId, 'produce', {
        transportId: params.transportId,
        kind: params.kind,
        source: params.source,
        rtpParameters: params.rtpParameters,
        appData: params.appData,
      });
    },

    async closeProducer(params) {
      await rpc(params.nodeId, 'closeProducer', { producerId: params.producerId });
    },

    async pauseProducer(params) {
      await rpc(params.nodeId, 'pauseProducer', { producerId: params.producerId });
    },

    async resumeProducer(params) {
      await rpc(params.nodeId, 'resumeProducer', { producerId: params.producerId });
    },

    async getProducerLoss(params) {
      const { loss } = await rpc<{ loss: number | null }>(params.nodeId, 'getProducerLoss', {
        producerId: params.producerId,
      });
      return loss;
    },

    async consume(params) {
      return rpc<CreatedConsumerInfo>(params.nodeId, 'consume', {
        routerId: params.routerId,
        transportId: params.transportId,
        producerId: params.producerId,
        rtpCapabilities: params.rtpCapabilities,
        paused: params.paused,
      });
    },

    async closeConsumer(params) {
      await rpc(params.nodeId, 'closeConsumer', { consumerId: params.consumerId });
    },

    async pauseConsumer(params) {
      await rpc(params.nodeId, 'pauseConsumer', { consumerId: params.consumerId });
    },

    async resumeConsumer(params) {
      await rpc(params.nodeId, 'resumeConsumer', { consumerId: params.consumerId });
    },

    async setConsumerPreferredLayers(params) {
      await rpc(params.nodeId, 'setConsumerPreferredLayers', {
        consumerId: params.consumerId,
        spatialLayer: params.spatialLayer,
        temporalLayer: params.temporalLayer,
      });
    },

    async setConsumerPriority(params) {
      await rpc(params.nodeId, 'setConsumerPriority', {
        consumerId: params.consumerId,
        priority: params.priority,
      });
    },

    async getConsumerActivity(params) {
      const { activity } = await rpc<{
        activity: { packets: number; producerPaused: boolean } | null;
      }>(params.nodeId, 'getConsumerActivity', { consumerId: params.consumerId });
      return activity;
    },

    async requestConsumerKeyFrame(params) {
      await rpc(params.nodeId, 'requestConsumerKeyFrame', {
        consumerId: params.consumerId,
      });
    },

    async createPlainTransport(params) {
      return rpc<PlainTransportInfo>(params.nodeId, 'createPlainTransport', {
        routerId: params.routerId,
        enableSrtp: params.enableSrtp,
        rtcpMux: params.rtcpMux,
        comedia: params.comedia,
      });
    },

    async connectPlainTransport(params) {
      await rpc(params.nodeId, 'connectPlainTransport', {
        transportId: params.transportId,
        ip: params.ip,
        port: params.port,
        rtcpPort: params.rtcpPort,
        srtpParameters: params.srtpParameters,
      });
    },

    async pipeProducerToRouter(params) {
      if (params.sourceNodeId === params.targetNodeId) {
        return rpc<{ pipedProducerId: string }>(params.sourceNodeId, 'pipeProducerToRouter', {
          sourceRouterId: params.sourceRouterId,
          targetRouterId: params.targetRouterId,
          producerId: params.producerId,
        });
      }

      // Cross-node piping over PlainTransports using standard protocol RPC actions
      let sourceTransportId: string | undefined;
      let targetTransportId: string | undefined;

      try {
        const [targetTransport, targetCaps, sourceTransport] = await Promise.all([
          driver.createPlainTransport({
            nodeId: params.targetNodeId,
            routerId: params.targetRouterId,
            rtcpMux: true,
            comedia: false,
            enableSrtp: false,
          }),
          driver.getRouterRtpCapabilities({
            nodeId: params.targetNodeId,
            routerId: params.targetRouterId,
          }),
          driver.createPlainTransport({
            nodeId: params.sourceNodeId,
            routerId: params.sourceRouterId,
            rtcpMux: true,
            comedia: false,
            enableSrtp: false,
          }),
        ]);

        sourceTransportId = sourceTransport.id;
        targetTransportId = targetTransport.id;

        await Promise.all([
          driver.connectPlainTransport({
            nodeId: params.sourceNodeId,
            transportId: sourceTransport.id,
            ip: targetTransport.ip,
            port: targetTransport.port,
          }),
          driver.connectPlainTransport({
            nodeId: params.targetNodeId,
            transportId: targetTransport.id,
            ip: sourceTransport.ip,
            port: sourceTransport.port,
          }),
        ]);

        const consumer = await driver.consume({
          nodeId: params.sourceNodeId,
          routerId: params.sourceRouterId,
          transportId: sourceTransport.id,
          producerId: params.producerId,
          rtpCapabilities: targetCaps,
          paused: false,
        });

        const { producerId: pipedProducerId } = await driver.produce({
          nodeId: params.targetNodeId,
          transportId: targetTransport.id,
          kind: consumer.kind,
          source: consumer.kind === 'audio' ? 'mic' : 'webcam',
          rtpParameters: consumer.rtpParameters,
          appData: {
            pipedFromNodeId: params.sourceNodeId,
            pipedFromRouterId: params.sourceRouterId,
            pipedFromProducerId: params.producerId,
          },
        });

        return { pipedProducerId };
      } catch (err) {
        await Promise.allSettled([
          sourceTransportId
            ? driver.closeTransport({ nodeId: params.sourceNodeId, transportId: sourceTransportId })
            : Promise.resolve(),
          targetTransportId
            ? driver.closeTransport({ nodeId: params.targetNodeId, transportId: targetTransportId })
            : Promise.resolve(),
        ]);
        throw err;
      }
    },

    onNodeLost(handler) {
      nodeLostHandlers.add(handler);
      return () => {
        nodeLostHandlers.delete(handler);
      };
    },

    onAudioLevels(handler) {
      audioLevelHandlers.add(handler);
      return () => {
        audioLevelHandlers.delete(handler);
      };
    },

    async close() {
      if (closed) return;
      closed = true;

      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }

      for (const [id, entry] of Array.from(pending.entries())) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(new MeetProtocolError('MEDIA_WORKER_UNAVAILABLE', 'RemoteMediaDriver closed'));
      }

      nodeLostHandlers.clear();
      audioLevelHandlers.clear();
      knownNodeIds.clear();

      removeRedisMessageListener(subRedis, onMessage);
      // Never waits for the subscriber: without Redis, its last command would not finish
      void subRedis.unsubscribe(replyChannel, audioLevelsChannel).catch(() => {});
      if (ownsSubRedis) subRedis.disconnect?.();
      if (ownsCmdRedis) {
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
