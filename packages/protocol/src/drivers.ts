import type { MediaKind, MediaNodeHeartbeat, MediaSource } from './wire.js';
import type { RecordingArtifact, RecordingStopReason, TranscriptDocument } from './egress.js';
import type { StorageAdapter } from './storage.js';

export interface CreatedTransportInfo {
  id: string;
  iceParameters: Record<string, unknown>;
  iceCandidates: unknown[];
  dtlsParameters: Record<string, unknown>;
  sctpParameters?: Record<string, unknown>;
}

export interface CreatedConsumerInfo {
  id: string;
  producerId: string;
  kind: MediaKind;
  rtpParameters: Record<string, unknown>;
  type: string;
  producerPaused: boolean;
}

export interface PlainTransportInfo {
  id: string;
  ip: string;
  port: number;
  rtcpPort?: number;
  srtpParameters?: Record<string, unknown>;
}

export interface MediaAudioLevelsEvent {
  readonly roomId: string;
  readonly activeSpeakerPeerId: string | null;
  readonly volume?: number;
  readonly levels: Record<string, number>;
}

/**
 * Abstraction over the Media Plane.
 * Implemented by:
 * - EmbeddedMediaDriver (in-process mediasoup worker for dev/single-node)
 * - RemoteMediaDriver (Redis RPC client dispatching to remote @scriptechn/meet-media-worker pods)
 */
export interface MediaPlaneDriver {
  readonly mode: 'embedded' | 'remote';

  listHealthyNodes(region?: string): Promise<MediaNodeHeartbeat[]>;

  createRouter(params: {
    nodeId?: string;
    roomId: string;
    region?: string;
  }): Promise<{ nodeId: string; routerId: string; rtpCapabilities: Record<string, unknown> }>;

  closeRouter(params: { nodeId: string; routerId: string }): Promise<void>;

  getRouterRtpCapabilities(params: {
    nodeId: string;
    routerId: string;
  }): Promise<Record<string, unknown>>;

  createWebRtcTransport(params: {
    nodeId: string;
    routerId: string;
    peerId: string;
    direction: 'send' | 'recv';
    forceTcp?: boolean;
  }): Promise<CreatedTransportInfo>;

  connectWebRtcTransport(params: {
    nodeId: string;
    transportId: string;
    dtlsParameters: Record<string, unknown>;
  }): Promise<void>;

  restartIce(params: {
    nodeId: string;
    transportId: string;
  }): Promise<Record<string, unknown>>;

  closeTransport(params: { nodeId: string; transportId: string }): Promise<void>;

  produce(params: {
    nodeId: string;
    transportId: string;
    kind: MediaKind;
    source: MediaSource;
    rtpParameters: Record<string, unknown>;
    appData?: Record<string, unknown>;
  }): Promise<{ producerId: string }>;

  closeProducer(params: { nodeId: string; producerId: string }): Promise<void>;
  pauseProducer(params: { nodeId: string; producerId: string }): Promise<void>;
  resumeProducer(params: { nodeId: string; producerId: string }): Promise<void>;
  /**
   * Percent of a producer's packets that got lost on their way to the media node, lately. Null when
   * nothing arrives or the producer is gone. Tells a sender's weak uplink from a receiver's own link.
   */
  getProducerLoss?(params: { nodeId: string; producerId: string }): Promise<number | null>;

  consume(params: {
    nodeId: string;
    routerId: string;
    transportId: string;
    producerId: string;
    rtpCapabilities: Record<string, unknown>;
    paused?: boolean;
  }): Promise<CreatedConsumerInfo>;

  closeConsumer(params: { nodeId: string; consumerId: string }): Promise<void>;
  pauseConsumer(params: { nodeId: string; consumerId: string }): Promise<void>;
  resumeConsumer(params: { nodeId: string; consumerId: string }): Promise<void>;

  setConsumerPreferredLayers(params: {
    nodeId: string;
    consumerId: string;
    spatialLayer: number;
    temporalLayer?: number;
  }): Promise<void>;

  setConsumerPriority(params: {
    nodeId: string;
    consumerId: string;
    priority: number;
  }): Promise<void>;

  requestConsumerKeyFrame(params: { nodeId: string; consumerId: string }): Promise<void>;
  /**
   * How many packets a consumer was sent so far, and whether its producer is paused. Null when the
   * consumer is gone. Tells a recorder that a track it records stays empty.
   */
  getConsumerActivity?(params: {
    nodeId: string;
    consumerId: string;
  }): Promise<{ packets: number; producerPaused: boolean } | null>;

  createPlainTransport(params: {
    nodeId: string;
    routerId: string;
    enableSrtp?: boolean;
    rtcpMux?: boolean;
    comedia?: boolean;
  }): Promise<PlainTransportInfo>;

  connectPlainTransport(params: {
    nodeId: string;
    transportId: string;
    ip: string;
    port: number;
    rtcpPort?: number;
    srtpParameters?: Record<string, unknown>;
  }): Promise<void>;

  pipeProducerToRouter(params: {
    sourceNodeId: string;
    sourceRouterId: string;
    targetNodeId: string;
    targetRouterId: string;
    producerId: string;
  }): Promise<{ pipedProducerId: string }>;

  onNodeLost?(handler: (nodeId: string) => void): () => void;
  onAudioLevels?(handler: (event: MediaAudioLevelsEvent) => void): () => void;
  close(): Promise<void>;
}

/**
 * Multi-sink Egress interface implemented by `@scriptechn/meet-egress-recorder`
 * (and future sinks like live streaming / live captions).
 */
export interface EgressStartParams {
  recordingId: string;
  roomId: string;
  mediaNodeId: string;
  routerId: string;
  prefix?: string;
  title?: string;
  startedByName?: string;
  audioOnly?: boolean;
  metadata?: Record<string, unknown>;
  peers: Array<{
    peerId: string;
    participantId: string;
    displayName: string;
    role?: string;
  }>;
  producers: Array<{
    producerId: string;
    peerId: string;
    kind: MediaKind;
    source: MediaSource;
  }>;
}

export interface RecorderEgressDriver {
  startRecording(params: EgressStartParams, mediaDriver: MediaPlaneDriver): Promise<{ recorderId: string }>;
  attachProducer(params: {
    recordingId: string;
    producerId: string;
    peerId: string;
    kind: MediaKind;
    source: MediaSource;
  }): Promise<void>;
  detachProducer(params: { recordingId: string; producerId: string }): Promise<void>;
  emitEvent(recordingId: string, event: Record<string, unknown>): Promise<void>;
  stopRecording(recordingId: string, reason: RecordingStopReason): Promise<void>;
  handleMediaNodeLost(mediaNodeId: string): Promise<string[]>;
  onArtifactEvent(handler: (artifact: RecordingArtifact) => void): () => void;
  /** A track is being recorded but nothing of it arrives, though it isn't paused. Once per track. */
  onTrackSilent?(handler: (track: SilentRecordingTrack) => void): () => void;
  close(): Promise<void>;
}

export interface SilentRecordingTrack {
  readonly recordingId: string;
  readonly roomId: string;
  readonly peerId: string;
  readonly producerId: string;
  readonly kind: MediaKind;
  readonly source: MediaSource;
}

export interface TranscriptionPipelineDriver {
  transcribeRecording(params: {
    artifact: RecordingArtifact;
    storage: StorageAdapter;
    languageHint?: string;
  }): Promise<TranscriptDocument>;
  onTranscriptReady(handler: (doc: TranscriptDocument) => void): () => void;
  close(): Promise<void>;
}
