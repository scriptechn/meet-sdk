import { MeetProtocolError, type MediaNodeHeartbeat } from '@scriptechn/meet-protocol';
import { MediaWorkerEngine } from './engine.js';
import type { EmbeddedMediaDriver, MediaWorkerEngineConfig } from './types.js';

/**
 * Creates an in-process `MediaPlaneDriver` (`mode: 'embedded'`) running mediasoup workers
 * directly inside the control plane process. Ideal for development, single-node deployments,
 * and fast unit testing with an injectable `engineFactory`.
 */
export function createEmbeddedMediaDriver(
  config: MediaWorkerEngineConfig = {},
): EmbeddedMediaDriver {
  const engine = new MediaWorkerEngine(config);

  const assertNodeMatches = (nodeId?: string) => {
    if (nodeId && nodeId !== engine.nodeId) {
      throw new MeetProtocolError(
        'MEDIA_WORKER_UNAVAILABLE',
        `Embedded driver serves node "${engine.nodeId}", not "${nodeId}"`,
      );
    }
  };

  return {
    mode: 'embedded',

    getNodeId() {
      return engine.nodeId;
    },

    getStatus() {
      return engine.getStatus();
    },

    drain() {
      engine.drain();
    },

    getStats() {
      return engine.getStats();
    },

    async listHealthyNodes(region?: string): Promise<MediaNodeHeartbeat[]> {
      if (engine.getStatus() !== 'ready') {
        return [];
      }
      const hb = engine.getHeartbeat();
      if (region && hb.region !== region) {
        return [];
      }
      return [hb];
    },

    async createRouter(params) {
      assertNodeMatches(params.nodeId);
      return engine.createRouter({ roomId: params.roomId });
    },

    async closeRouter(params) {
      assertNodeMatches(params.nodeId);
      return engine.closeRouter({ routerId: params.routerId });
    },

    async getRouterRtpCapabilities(params) {
      assertNodeMatches(params.nodeId);
      return engine.getRouterRtpCapabilities({ routerId: params.routerId });
    },

    async createWebRtcTransport(params) {
      assertNodeMatches(params.nodeId);
      return engine.createWebRtcTransport({
        routerId: params.routerId,
        peerId: params.peerId,
        direction: params.direction,
        forceTcp: params.forceTcp,
      });
    },

    async connectWebRtcTransport(params) {
      assertNodeMatches(params.nodeId);
      return engine.connectWebRtcTransport({
        transportId: params.transportId,
        dtlsParameters: params.dtlsParameters,
      });
    },

    async restartIce(params) {
      assertNodeMatches(params.nodeId);
      return engine.restartIce({ transportId: params.transportId });
    },

    async closeTransport(params) {
      assertNodeMatches(params.nodeId);
      return engine.closeTransport({ transportId: params.transportId });
    },

    async produce(params) {
      assertNodeMatches(params.nodeId);
      return engine.produce({
        transportId: params.transportId,
        kind: params.kind,
        source: params.source,
        rtpParameters: params.rtpParameters,
        appData: params.appData,
      });
    },

    async closeProducer(params) {
      assertNodeMatches(params.nodeId);
      return engine.closeProducer({ producerId: params.producerId });
    },

    async pauseProducer(params) {
      assertNodeMatches(params.nodeId);
      return engine.pauseProducer({ producerId: params.producerId });
    },

    async resumeProducer(params) {
      assertNodeMatches(params.nodeId);
      return engine.resumeProducer({ producerId: params.producerId });
    },

    async getProducerLoss(params) {
      assertNodeMatches(params.nodeId);
      return engine.getProducerLoss({ producerId: params.producerId });
    },

    async consume(params) {
      assertNodeMatches(params.nodeId);
      return engine.consume({
        routerId: params.routerId,
        transportId: params.transportId,
        producerId: params.producerId,
        rtpCapabilities: params.rtpCapabilities,
        paused: params.paused,
      });
    },

    async closeConsumer(params) {
      assertNodeMatches(params.nodeId);
      return engine.closeConsumer({ consumerId: params.consumerId });
    },

    async pauseConsumer(params) {
      assertNodeMatches(params.nodeId);
      return engine.pauseConsumer({ consumerId: params.consumerId });
    },

    async resumeConsumer(params) {
      assertNodeMatches(params.nodeId);
      return engine.resumeConsumer({ consumerId: params.consumerId });
    },

    async setConsumerPreferredLayers(params) {
      assertNodeMatches(params.nodeId);
      return engine.setConsumerPreferredLayers({
        consumerId: params.consumerId,
        spatialLayer: params.spatialLayer,
        temporalLayer: params.temporalLayer,
      });
    },

    async setConsumerPriority(params) {
      assertNodeMatches(params.nodeId);
      return engine.setConsumerPriority({
        consumerId: params.consumerId,
        priority: params.priority,
      });
    },

    async getConsumerActivity(params) {
      assertNodeMatches(params.nodeId);
      return engine.getConsumerActivity({ consumerId: params.consumerId });
    },

    async requestConsumerKeyFrame(params) {
      assertNodeMatches(params.nodeId);
      return engine.requestConsumerKeyFrame({ consumerId: params.consumerId });
    },

    async createPlainTransport(params) {
      assertNodeMatches(params.nodeId);
      return engine.createPlainTransport({
        routerId: params.routerId,
        enableSrtp: params.enableSrtp,
        rtcpMux: params.rtcpMux,
        comedia: params.comedia,
      });
    },

    async connectPlainTransport(params) {
      assertNodeMatches(params.nodeId);
      return engine.connectPlainTransport({
        transportId: params.transportId,
        ip: params.ip,
        port: params.port,
        rtcpPort: params.rtcpPort,
        srtpParameters: params.srtpParameters,
      });
    },

    async pipeProducerToRouter(params) {
      assertNodeMatches(params.sourceNodeId);
      assertNodeMatches(params.targetNodeId);
      return engine.pipeProducerToRouter({
        sourceRouterId: params.sourceRouterId,
        targetRouterId: params.targetRouterId,
        producerId: params.producerId,
      });
    },

    onAudioLevels(handler) {
      return engine.onAudioLevels(handler);
    },

    async close() {
      await engine.close();
    },
  };
}
