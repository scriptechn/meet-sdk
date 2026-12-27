import {
  EncryptedEnvelopeSchema,
  MeetProtocolError,
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  type AudioOnlyReason,
  type ChatMessage,
  type ClientAction,
  type CreatedConsumerInfo,
  type CreatedTransportInfo,
  type EncryptedEnvelope,
  type IceServer,
  type MediaKind,
  type MediaSource,
  type ParticipantSnapshot,
  type PresignedDownloadResult,
  type ProducerSummary,
  type RecordingConsentState,
  type RecordingStatus,
  type RecordingStopReason,
  type RoomStateSnapshot,
  type ProducerLossResult,
  type ServerEventName,
  hasEnvelopeCrypto,
} from '@scriptechn/meet-protocol';
import { AudioOnlyPolicy, type AudioOnlyChange } from './audio-only.js';
import { MeetClientError, asSdkOperation } from './errors.js';
import {
  MeetChatClient,
  type ChatCryptoContext,
  type FileUploader,
  type SendChatMessageOptions,
  type UploadFileOptions,
  type UploadHandle,
  type UploadInput,
} from './chat-client.js';
import {
  createDefaultMediaEngineAdapter,
  type IceParameters,
  type MediaConsumerLike,
  type MediaDeviceLike,
  type MediaEngineAdapter,
  type MediaProducerLike,
  type MediaTrackLike,
  type MediaTransportLike,
  type ProducerCodecOptions,
  type RtpCapabilities,
  type RtpEncodingParameters,
} from './media-adapter.js';
import {
  DEFAULT_NETWORK_POLL_INTERVAL_MS,
  NetworkAdaptationController,
  getDownlinkLayerCap,
  setEncodingsActive,
  shouldEncodingBeActive,
  type NetworkQualityLevel,
  type NetworkQualitySnapshot,
  type NetworkSampleResult,
} from './network-adaptation.js';
import {
  MeetStateStore,
  createInitialMeetState,
  syncPeerRemoteStreams,
  type MeetClientState,
  type MeetingConnectionState,
  type RemoteTrackStream,
  type StateListener,
} from './state.js';
import {
  SESSION_REPLACED_CLOSE_CODE,
  WebSocketSignalingTransport,
  type SignalingCloseInfo,
  type SignalingConnectionState,
  type SignalingTransport,
  type WebSocketSignalingTransportOptions,
} from './transport.js';

// NOTE: Never set differing `priority` / `networkPriority` per simulcast encoding:
// Chromium/libwebrtc throws `OperationError: Attempted to set an unimplemented parameter
// of RtpParameters` in `RTCPeerConnection.addTransceiver()` when multi-layer video
// encodings specify heterogeneous priorities. Voice prioritization is handled via
// `DEFAULT_AUDIO_ENCODINGS` (`networkPriority: 'high'`) and SFU `consumer.setPriority(255)`.
export const DEFAULT_SIMULCAST_ENCODINGS: readonly RtpEncodingParameters[] = [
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
];

export const DEFAULT_AUDIO_ENCODINGS: readonly RtpEncodingParameters[] = [
  { maxBitrate: 40_000, networkPriority: 'high' },
];

export const DEFAULT_VIDEO_CONSTRAINTS: Readonly<MediaTrackConstraints> = {
  width: { ideal: 1280, max: 1280 },
  height: { ideal: 720, max: 720 },
  frameRate: { ideal: 30, max: 30 },
};

export const DEFAULT_SCREEN_SHARE_ENCODINGS: readonly RtpEncodingParameters[] = [
  { maxBitrate: 2_500_000, scalabilityMode: 'L1T3' },
];

export const DEFAULT_VIDEO_CODEC_OPTIONS: Readonly<ProducerCodecOptions> = {
  videoGoogleStartBitrate: 600,
};

export const DEFAULT_AUDIO_CODEC_OPTIONS: Readonly<ProducerCodecOptions> = {
  opusStereo: false,
  opusFec: true,
  opusDtx: true,
  opusMaxAverageBitrate: 36_000,
  opusPtime: 20,
};

/** `endedReason` when the same participant joined from another device. */
export const SESSION_REPLACED_REASON = 'replaced';
export const DEFAULT_TYPING_PEER_EXPIRY_MS = 4_500;
export const DEFAULT_TYPING_SEND_THROTTLE_MS = 2_000;
export const PREFERRED_VIDEO_PEER_PRIORITY = 200;
export const BACKGROUND_VIDEO_PEER_PRIORITY = 64;
export const DEFAULT_VIDEO_PEER_PRIORITY = 128;

export interface TileViewport {
  readonly width: number;
  readonly height: number;
  readonly visible: boolean;
}

export interface PluginMessageEvent<T = unknown> {
  readonly pluginId: string;
  readonly topic: string;
  readonly payload: T;
  readonly senderPeerId: string;
  readonly senderParticipantId?: string;
  readonly senderDisplayName?: string;
  readonly sentAt: number;
  readonly encrypted: boolean;
}

export type PluginMessageHandler<T = unknown> = (event: PluginMessageEvent<T>) => void;
export type ClientEventHandler = (data: unknown) => void;

export interface MeetClientOptions {
  /** Signaling WebSocket URL (used to create default WebSocketSignalingTransport if `transport` is omitted). */
  url?: string;
  /** Custom signaling transport implementation. */
  transport?: SignalingTransport;
  /** Additional options passed to default WebSocketSignalingTransport. */
  transportOptions?: Omit<WebSocketSignalingTransportOptions, 'url'>;
  /** Platform media engine adapter (Web, RN Nitro WebRTC, react-native-webrtc, or test mock). */
  mediaAdapter?: MediaEngineAdapter;
  /** Enable 3-layer simulcast for webcam video (default: true). */
  enableSimulcast?: boolean;
  /** Custom simulcast encoding profile (defaults to 180p/150k, 360p/500k, 720p/1.5M). */
  simulcastEncodings?: readonly RtpEncodingParameters[];
  /** Custom screen-share encoding profile. */
  screenShareEncodings?: readonly RtpEncodingParameters[];
  videoCodecOptions?: ProducerCodecOptions;
  audioCodecOptions?: ProducerCodecOptions;
  /** Require ECDH + AES-256-GCM envelope encryption; throws ENCRYPTION_REQUIRED where the runtime has no WebCrypto (H14). */
  requireEncryption?: boolean;
  /** Sustained ICE 'disconnected' debounce before triggering ICE restart (default: 3_000ms). */
  iceDisconnectRestartDelayMs?: number;
  /** Debounce interval for `setTileViewport` -> `media.setConsumerPreferredLayers` (default: 250ms). */
  viewportLayerDebounceMs?: number;
  /** Periodic heartbeat interval while joined/lobby in ms (default: 15_000; 0 disables). */
  heartbeatIntervalMs?: number;
  /** WebRTC stats polling interval for adaptive congestion control in ms (default: 2_500; 0 disables). */
  networkAdaptationPollIntervalMs?: number;
  /** Auto-expiry window for stale remote `chat.typing` entries in ms (default: 4_500). */
  typingPeerExpiryMs?: number;
  /** Client-side throttle interval for repeated `sendTyping(true)` calls in ms (default: 2_000). */
  typingSendThrottleMs?: number;
  /** Injectable S3 PUT uploader for React Native or tests. */
  fileUploader?: FileUploader;
  /** Enable automatic ECDH P-256 + AES-256-GCM envelope encryption (default: true). */
  enableEncryption?: boolean;
  /** Automatically consume existing and newly arriving remote producers (default: true). */
  autoConsume?: boolean;
  /**
   * Drops the call to audio only when the network stays poor (default: true). With
   * `recover: 'auto'` (the default) video comes back by itself once the network carries it again;
   * with `'manual'` it stays off until `setAudioOnly(false)`. `false` turns the switch off.
   */
  audioOnlyOnWeakNetwork?: boolean | { readonly recover?: 'auto' | 'manual' };
  /** Force WebRTC transports over TCP/TURN (default: false). */
  forceTcp?: boolean;
  /** Maximum number of chat messages retained in memory (ring buffer cap, default: 500). */
  maxMessages?: number;
  /**
   * The name to show for someone, for example in this viewer's language. It is used everywhere:
   * tiles, lists, chat and typing. Return nothing to keep the name they joined with. Called again
   * for each update, so keep it fast.
   */
  participantName?: (person: NamedPerson) => string | null | undefined;
}

export interface NamedPerson {
  readonly peerId: string;
  readonly participantId: string;
  /** The name they joined with. */
  readonly displayName: string;
  readonly role?: string;
}

/** `client.on(AUDIO_ONLY_CHANGED_EVENT, (change: AudioOnlyChange) => …)` */
export const AUDIO_ONLY_CHANGED_EVENT = 'audioOnly.changed';

export interface JoinMeetingOptions {
  roomId: string;
  token: string;
  audio?: boolean;
  video?: boolean;
  audioConstraints?: MediaTrackConstraints;
  videoConstraints?: MediaTrackConstraints;
  resumeSessionId?: string;
}

export interface StartRecordingOptions {
  audioOnly?: boolean;
  requireConsent?: boolean;
  title?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Computes the optimal simulcast spatial layer for a video tile viewport.
 * - Hidden or < 320px wide -> layer 0 (180p)
 * - < 640px wide -> layer 1 (360p)
 * - >= 640px wide -> layer 2 (720p)
 */
export function computePreferredSpatialLayer(viewport: TileViewport): number {
  if (!viewport.visible || viewport.width < 320) {
    return 0;
  }
  if (viewport.width < 640) {
    return 1;
  }
  return 2;
}

/**
 * Unwraps server `media.restartIce` responses cleanly so `transport.restartIce({ iceParameters })`
 * ALWAYS receives flat `IceParameters` and NEVER double-wraps `{ iceParameters: { iceParameters } }`.
 */
export function unwrapIceParameters(response: unknown): IceParameters {
  let current: unknown = response;
  while (
    current &&
    typeof current === 'object' &&
    'iceParameters' in current &&
    (current as Record<string, unknown>).iceParameters &&
    typeof (current as Record<string, unknown>).iceParameters === 'object'
  ) {
    current = (current as Record<string, unknown>).iceParameters;
  }
  if (!current || typeof current !== 'object') {
    throw new MeetClientError(
      'INVALID_RESPONSE',
      'Invalid ICE parameters returned by media.restartIce',
    );
  }
  return current as IceParameters;
}

function extractRtpCapabilities(response: unknown): RtpCapabilities {
  if (response && typeof response === 'object' && 'rtpCapabilities' in response) {
    return (response as { rtpCapabilities: RtpCapabilities }).rtpCapabilities;
  }
  return response as RtpCapabilities;
}

function toParticipantMap(list: readonly ParticipantSnapshot[]): Record<string, ParticipantSnapshot> {
  const map: Record<string, ParticipantSnapshot> = {};
  for (const p of list) {
    map[p.peerId] = p;
  }
  return map;
}

function applyTrackContentHint(track: MediaTrackLike, hint: 'motion' | 'detail'): void {
  try {
    track.contentHint = hint;
  } catch {
    // Non-fatal: some runtimes expose contentHint as read-only or unsupported
  }
}

async function applySenderDegradationPreference(
  producer: MediaProducerLike,
  preference: 'maintain-framerate' | 'maintain-resolution' | 'balanced',
): Promise<void> {
  const sender = producer.rtpSender;
  if (
    !sender ||
    typeof sender.getParameters !== 'function' ||
    typeof sender.setParameters !== 'function'
  ) {
    return;
  }
  try {
    const params = sender.getParameters();
    if (params && params.degradationPreference !== preference) {
      await sender.setParameters({
        ...params,
        degradationPreference: preference,
      });
    }
  } catch {
    // Non-fatal: degradationPreference is not supported on every WebRTC bridge
  }
}

function extractProducerNumericScore(payload: Record<string, unknown>): number | null {
  const rawScore = payload.score;
  if (typeof rawScore === 'number' && Number.isFinite(rawScore)) {
    return rawScore;
  }
  if (Array.isArray(rawScore)) {
    let min: number | null = null;
    for (const item of rawScore) {
      const val =
        typeof item === 'number'
          ? item
          : item && typeof item === 'object' && typeof (item as { score?: unknown }).score === 'number'
            ? (item as { score: number }).score
            : null;
      if (val !== null && Number.isFinite(val)) {
        min = min === null ? val : Math.min(min, val);
      }
    }
    return min;
  }
  if (rawScore && typeof rawScore === 'object' && typeof (rawScore as { score?: unknown }).score === 'number') {
    return (rawScore as { score: number }).score;
  }
  return null;
}

function areAudioLevelsEqual(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  if (a === b) return true;
  let countA = 0;
  for (const key in a) {
    if (Object.prototype.hasOwnProperty.call(a, key)) {
      countA += 1;
      if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) {
        return false;
      }
    }
  }
  let countB = 0;
  for (const key in b) {
    if (Object.prototype.hasOwnProperty.call(b, key)) {
      countB += 1;
    }
  }
  return countA === countB;
}

/** An answer later than this would hold up the measurement it belongs to. */
const LOSS_ANSWER_TIMEOUT_MS = 1_500;

interface TrackedConsumer {
  consumer: MediaConsumerLike;
  peerId: string;
  producerId: string;
  kind: MediaKind;
  source: MediaSource;
}

interface PluginSubscription {
  pluginId: string;
  topic: string;
  handler: PluginMessageHandler;
}

/** One request to turn a device on. */
interface SourceStart {
  cancelled: boolean;
  promise: Promise<void>;
}

function stopTrackQuietly(track: MediaTrackLike): void {
  track.onended = null;
  try {
    track.stop();
  } catch {
    // Ignore stop errors
  }
}

export class MeetClient {
  readonly store: MeetStateStore;
  private readonly transport: SignalingTransport;
  private readonly ownsTransport: boolean;
  private readonly mediaAdapter: MediaEngineAdapter;
  private readonly chatClient: MeetChatClient;

  private readonly participantName: MeetClientOptions['participantName'];
  private readonly startingSources = new Map<MediaSource, SourceStart>();
  private readonly enableSimulcast: boolean;
  private readonly simulcastEncodings: readonly RtpEncodingParameters[];
  private readonly screenShareEncodings: readonly RtpEncodingParameters[];
  private readonly videoCodecOptions: ProducerCodecOptions;
  private readonly audioCodecOptions: ProducerCodecOptions;
  private readonly iceDisconnectRestartDelayMs: number;
  private readonly viewportLayerDebounceMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly typingPeerExpiryMs: number;
  private readonly typingSendThrottleMs: number;
  private readonly enableEncryption: boolean;
  private readonly requireEncryption: boolean;
  private readonly autoConsume: boolean;
  private readonly forceTcp: boolean;
  private readonly networkAdaptation: NetworkAdaptationController;

  private unsubTransportEvent: (() => void) | null = null;
  private unsubTransportState: (() => void) | null = null;
  private unsubNetworkChange: (() => void) | null = null;

  private activeRoomId: string | null = null;
  private activeToken: string | null = null;
  private activeSessionId: string | null = null;
  private stateBeforeReconnect: MeetingConnectionState = 'connected';

  private sessionAesKey: CryptoKey | null = null;
  private encryptionKeyId: string | null = null;

  private iceServers: IceServer[] = [];
  private device: MediaDeviceLike | null = null;
  private sendTransport: MediaTransportLike | null = null;
  private recvTransport: MediaTransportLike | null = null;
  private mediaEpoch = 0;
  private mediaInitPromise: Promise<void> | null = null;
  private readonly pendingInitProducers = new Map<string, ProducerSummary>();

  private readonly producersBySource = new Map<MediaSource, MediaProducerLike>();
  private readonly consumersById = new Map<string, TrackedConsumer>();
  private canAskForLoss = true;
  private readonly consumerIdByProducerId = new Map<string, string>();
  private readonly pendingConsumeByProducerId = new Map<string, Promise<void>>();
  private readonly pendingConsumePeerByProducerId = new Map<string, string>();
  private readonly abortedConsumeProducers = new Set<string>();

  private readonly disconnectIceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlightIceRestarts = new Map<string, Promise<void>>();

  private readonly viewportDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly desiredViewportSpatialLayer = new Map<string, number>();
  private readonly lastSentPreferredLayers = new Map<
    string,
    { spatialLayer: number; temporalLayer?: number }
  >();
  private readonly viewportPausedConsumers = new Set<string>();
  private readonly lowDataPausedConsumers = new Set<string>();
  private lowDataMode = false;
  /** Remote video is off: data saver, audio only, or both. */
  private remoteVideoPaused = false;
  private readonly audioOnlyPolicy: AudioOnlyPolicy | null;
  /** What the server was last told, so a switch made while signaling was down is sent later. */
  private reportedAudioOnly = false;
  /** Pausing or resuming video couldn't be sent to the server: do it after the reconnect. */
  private videoSyncPending = false;
  private preferredVideoPeerId: string | null = null;
  private readonly lastSentConsumerPriority = new Map<string, number>();

  private readonly typingExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastSentTypingAt = 0;
  private lastSentTypingState = false;

  private readonly heldProducerIds = new Set<string>();
  private readonly heldConsumerIds = new Set<string>();

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private failoverChain: Promise<void> = Promise.resolve();
  private chatMissedSince: number | null = null;
  private resuming = false;
  private destroyed = false;

  private readonly pluginSubscriptions = new Set<PluginSubscription>();
  private readonly clientEvents = new Map<string, Set<ClientEventHandler>>();

  constructor(options: MeetClientOptions) {
    if (options.transport) {
      this.transport = options.transport;
      this.ownsTransport = false;
    } else if (options.url) {
      this.transport = new WebSocketSignalingTransport({
        url: options.url,
        ...options.transportOptions,
      });
      this.ownsTransport = true;
    } else {
      throw new Error('MeetClient requires either `transport` or `url`.');
    }

    this.mediaAdapter = options.mediaAdapter ?? createDefaultMediaEngineAdapter();
    this.participantName = options.participantName;
    this.enableSimulcast = options.enableSimulcast ?? true;
    this.simulcastEncodings = options.simulcastEncodings ?? DEFAULT_SIMULCAST_ENCODINGS;
    this.screenShareEncodings = options.screenShareEncodings ?? DEFAULT_SCREEN_SHARE_ENCODINGS;
    this.videoCodecOptions = options.videoCodecOptions ?? { ...DEFAULT_VIDEO_CODEC_OPTIONS };
    this.audioCodecOptions = options.audioCodecOptions ?? { ...DEFAULT_AUDIO_CODEC_OPTIONS };
    this.iceDisconnectRestartDelayMs = options.iceDisconnectRestartDelayMs ?? 3_000;
    this.viewportLayerDebounceMs = options.viewportLayerDebounceMs ?? 250;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.typingPeerExpiryMs = options.typingPeerExpiryMs ?? DEFAULT_TYPING_PEER_EXPIRY_MS;
    this.typingSendThrottleMs = options.typingSendThrottleMs ?? DEFAULT_TYPING_SEND_THROTTLE_MS;
    this.enableEncryption = options.enableEncryption ?? true;
    this.requireEncryption = options.requireEncryption ?? false;
    this.autoConsume = options.autoConsume ?? true;
    this.forceTcp = options.forceTcp ?? false;

    const weakNetwork = options.audioOnlyOnWeakNetwork ?? true;
    this.audioOnlyPolicy = weakNetwork
      ? new AudioOnlyPolicy(weakNetwork === true ? 'auto' : weakNetwork.recover)
      : null;

    this.store = new MeetStateStore(createInitialMeetState());
    this.networkAdaptation = new NetworkAdaptationController({
      pollIntervalMs: options.networkAdaptationPollIntervalMs ?? DEFAULT_NETWORK_POLL_INTERVAL_MS,
      getSendTransport: () => this.sendTransport,
      getRecvTransport: () => this.recvTransport,
      // While audio only its layers are ours: a change of level must not switch them back on
      getWebcamProducer: () =>
        this.isAudioOnly() ? null : (this.producersBySource.get('webcam') ?? null),
      fetchLossAtServer: (ssrcs) => this.fetchLossAtServer(ssrcs),
      isSendingVideo: () => this.isSendingVideo(),
      onSample: (sample) => this.handleNetworkSample(sample),
      onSnapshotChange: (networkQuality) => {
        this.store.setState({ networkQuality });
      },
      onLevelChange: (level) => {
        this.applyDownlinkAdaptationLayers(level);
      },
    });
    this.chatClient = new MeetChatClient({
      transport: this.transport,
      store: this.store,
      getCryptoContext: () => this.getCryptoContext(),
      getRoomId: () => this.activeRoomId,
      uploader: options.fileUploader,
      maxMessages: options.maxMessages,
      getSenderName: (message) =>
        this.named({
          peerId: message.senderPeerId,
          participantId: message.senderParticipantId,
          displayName: message.senderDisplayName,
          role: this.store.getSnapshot().participants[message.senderPeerId]?.role,
        }).displayName,
    });

    this.unsubTransportEvent = this.transport.onEvent((event, data) => {
      void this.handleServerEvent(event, data);
    });
    this.unsubTransportState = this.transport.onStateChange((nextState, closeInfo) => {
      void this.handleTransportStateChange(nextState, closeInfo);
    });
  }

  // --- Observable Store API (`useSyncExternalStore` compatible) ---

  readonly getSnapshot = (): MeetClientState => this.store.getSnapshot();

  readonly subscribe = (listener: StateListener): (() => void) => this.store.subscribe(listener);

  // --- Client Event Bus ---

  on(event: ServerEventName | string, handler: ClientEventHandler): () => void {
    let set = this.clientEvents.get(event);
    if (!set) {
      set = new Set();
      this.clientEvents.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this.clientEvents.delete(event);
      }
    };
  }

  private emitClientEvent(event: string, data: unknown): void {
    const handlers = this.clientEvents.get(event);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      try {
        handler(data);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  // --- Lifecycle: Prejoin / Join / Resume / Leave ---

  enterPrejoin(roomId?: string): void {
    this.store.setState((prev) => ({
      ...prev,
      roomId: roomId ?? prev.roomId,
      connectionState: 'prejoin',
      error: null,
      endedReason: null,
    }));
  }

  async join(options: JoinMeetingOptions): Promise<RoomStateSnapshot> {
    return asSdkOperation(() => this.joinRoom(options));
  }

  private async joinRoom(options: JoinMeetingOptions): Promise<RoomStateSnapshot> {
    if (this.destroyed) {
      throw new MeetClientError(
        'CLIENT_DESTROYED',
        'Cannot join on a destroyed MeetClient instance',
      );
    }
    const currentConnState = this.store.getSnapshot().connectionState;
    if (
      currentConnState === 'joining' ||
      currentConnState === 'connected' ||
      currentConnState === 'lobby'
    ) {
      throw new MeetProtocolError('FORBIDDEN', `Already in state "${currentConnState}"`);
    }

    if (this.requireEncryption && !hasEnvelopeCrypto()) {
      throw new MeetProtocolError(
        'ENCRYPTION_REQUIRED',
        'This runtime has no WebCrypto. On React Native, call setupMeetEncryption() from @scriptechn/meet-react-native/encryption first.',
      );
    }

    const sameRoom = this.activeRoomId === options.roomId;
    this.activeRoomId = options.roomId;
    this.activeToken = options.token;
    this.resetAudioOnly();

    // The people and the recording of the last call must not show while this one connects
    this.store.setState((prev) => ({
      ...prev,
      roomId: options.roomId,
      sessionId: null,
      me: null,
      locked: false,
      participants: {},
      lobbyPeers: {},
      recording: { status: 'idle' },
      ...(sameRoom ? {} : { messages: [], uploads: {} }),
      connectionState: 'joining',
      error: null,
      endedReason: null,
    }));

    let entered = false;
    try {
      const ecdh =
        this.enableEncryption && hasEnvelopeCrypto() ? await generateEcdhKeyPair() : null;

      await this.transport.connect();

      const snapshot = await this.transport.request<RoomStateSnapshot>('session.join', {
        roomId: options.roomId,
        token: options.token,
        ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
        ...(ecdh ? { clientPublicKey: ecdh.publicKeyRaw } : {}),
      });
      entered = true;
      this.canAskForLoss = true;

      await this.setupSessionCrypto(ecdh?.privateKey ?? null, snapshot);
      this.applyRoomSnapshot(snapshot);

      if (snapshot.status === 'lobby') {
        this.store.setState({ connectionState: 'lobby' });
        this.startHeartbeat();
        return snapshot;
      }

      await this.initializeMedia(snapshot.producers);
      this.attachNetworkObserver();
      this.store.setState({ connectionState: 'connected' });
      this.startHeartbeat();
      this.networkAdaptation.start();

      if (options.audio) {
        await this.enableMic(options.audioConstraints);
      }
      if (options.video) {
        await this.enableCam(options.videoConstraints);
      }

      return snapshot;
    } catch (err) {
      const current = this.store.getSnapshot();
      if (current.connectionState === 'ended' && current.endedReason === SESSION_REPLACED_REASON) {
        // Replaced mid-join: the pending request fails too, but the reason is already known
        throw err;
      }
      const errorState = this.normalizeError(err);
      // Failing halfway (a refused camera, say) must not leave the microphone live behind a closed
      // screen, nor the person in the room for the others
      if (entered && this.store.getSnapshot().connectionState !== 'ended') {
        await this.leave(errorState.code);
      }
      this.store.setState({
        connectionState: 'ended',
        error: errorState,
        endedReason: errorState.code,
      });
      throw err;
    }
  }

  async performKeyExchange(): Promise<boolean> {
    if (!hasEnvelopeCrypto() || !this.activeRoomId || !this.activeSessionId) {
      return false;
    }
    const ecdh = await generateEcdhKeyPair();
    const res = await this.transport.request<{
      serverPublicKey?: string;
      encryptionKeyId?: string;
    }>('chat.keyExchange', {
      clientPublicKey: ecdh.publicKeyRaw,
    });

    if (!res?.serverPublicKey) {
      return false;
    }
    const salt = `${this.activeRoomId}:${this.activeSessionId}`;
    this.sessionAesKey = await deriveSessionAesKey({
      privateKey: ecdh.privateKey,
      peerPublicKeyRaw: res.serverPublicKey,
      salt,
    });
    this.encryptionKeyId = res.encryptionKeyId ?? this.activeSessionId;
    this.store.setState({ encryptionActive: true });
    return true;
  }

  async leave(reason = 'user_left'): Promise<void> {
    this.stopHeartbeat();
    this.detachNetworkObserver();
    this.networkAdaptation.reset(false);
    this.lowDataMode = false;
    this.resetAudioOnly();
    this.preferredVideoPeerId = null;
    this.clearAllTypingPeers();
    this.lastSentTypingState = false;
    this.lastSentTypingAt = 0;
    this.chatClient.cancelAllUploads();

    const current = this.store.getSnapshot().connectionState;
    if (
      this.transport.state === 'connected' &&
      (current === 'connected' || current === 'lobby' || current === 'held' || current === 'joining')
    ) {
      try {
        await this.transport.request('session.leave', {}, 3_000);
      } catch {
        // Best-effort leave notification
      }
    }

    this.teardownMedia(true);
    this.sessionAesKey = null;
    this.encryptionKeyId = null;
    this.activeToken = null;
    this.activeSessionId = null;
    this.heldProducerIds.clear();
    this.heldConsumerIds.clear();

    if (this.ownsTransport || this.transport.state !== 'closed') {
      this.transport.close(1000, reason);
    }

    this.store.setState((prev) => ({
      ...prev,
      connectionState: 'ended',
      endedReason: reason,
      encryptionActive: false,
      remoteStreams: {},
      remoteStreamsByPeer: {},
      consumerScores: {},
      audioLevels: {},
      typingPeers: {},
      networkQuality: this.networkAdaptation.getSnapshot(),
      localTracks: { mic: null, webcam: null, screen: null, screenAudio: null },
      localStreams: { webcam: null, screen: null },
      micMuted: true,
      camOff: true,
      screenSharing: false,
      activeSpeakerPeerId: null,
    }));
  }

  async destroy(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    await this.leave('client_destroyed');

    this.unsubTransportEvent?.();
    this.unsubTransportEvent = null;
    this.unsubTransportState?.();
    this.unsubTransportState = null;

    this.pluginSubscriptions.clear();
    this.clientEvents.clear();
    this.store.clearListeners();
  }

  // --- Hold / Resume (CallKit Multi-Call Support) ---

  async setHeld(held: boolean): Promise<void> {
    const state = this.store.getSnapshot().connectionState;

    if (held) {
      if (state === 'held' || state !== 'connected') {
        return;
      }

      this.heldProducerIds.clear();
      this.heldConsumerIds.clear();

      const tasks: Promise<unknown>[] = [];

      for (const producer of this.producersBySource.values()) {
        if (!producer.closed && !producer.paused) {
          this.heldProducerIds.add(producer.id);
          producer.pause();
          tasks.push(
            this.transport
              .request('media.pauseProducer', { producerId: producer.id })
              .catch(() => undefined),
          );
        }
      }

      for (const tracked of this.consumersById.values()) {
        if (!tracked.consumer.closed && !tracked.consumer.paused) {
          this.heldConsumerIds.add(tracked.consumer.id);
          tracked.consumer.pause();
          this.patchRemoteStream(tracked.consumer.id, { paused: true });
          tasks.push(
            this.transport
              .request('media.pauseConsumer', { consumerId: tracked.consumer.id })
              .catch(() => undefined),
          );
        }
      }

      await Promise.all(tasks);
      this.store.setState({ connectionState: 'held' });
      return;
    }

    // Resume from hold
    if (state !== 'held') {
      return;
    }

    const tasks: Promise<unknown>[] = [];

    for (const producer of this.producersBySource.values()) {
      if (!producer.closed && this.heldProducerIds.has(producer.id)) {
        producer.resume();
        if (this.isAudioOnly() && producer.kind === 'video') {
          tasks.push(this.silenceVideoProducer(producer));
          continue;
        }
        tasks.push(
          this.transport
            .request('media.resumeProducer', { producerId: producer.id })
            .catch(() => undefined),
        );
      }
    }

    for (const tracked of this.consumersById.values()) {
      if (
        !tracked.consumer.closed &&
        this.heldConsumerIds.has(tracked.consumer.id) &&
        !this.lowDataPausedConsumers.has(tracked.consumer.id) &&
        !this.viewportPausedConsumers.has(tracked.consumer.id)
      ) {
        tracked.consumer.resume();
        this.patchRemoteStream(tracked.consumer.id, { paused: false });
        tasks.push(
          this.transport
            .request('media.resumeConsumer', { consumerId: tracked.consumer.id })
            .catch(() => undefined),
        );
      }
    }

    this.heldProducerIds.clear();
    this.heldConsumerIds.clear();

    await Promise.all(tasks);
    this.store.setState({ connectionState: 'connected' });
  }

  // --- Local Media Controls ---

  async enableMic(constraints?: MediaTrackConstraints): Promise<void> {
    return asSdkOperation(() =>
      this.startSource('mic', (attempt) => this.startMic(attempt, constraints)),
    );
  }

  private async startMic(attempt: SourceStart, constraints?: MediaTrackConstraints): Promise<void> {
    const existing = this.producersBySource.get('mic');
    if (existing && !existing.closed) {
      if (existing.paused) {
        existing.resume();
        await this.transport.request('media.resumeProducer', { producerId: existing.id });
      }
      if (existing.track) {
        existing.track.enabled = true;
      }
      this.store.setState({ micMuted: false });
      return;
    }

    this.requireSendTransport();
    const stream = await this.mediaAdapter.getUserMedia({ audio: constraints ?? true });
    const track = stream.getAudioTracks()[0] ?? stream.getTracks()[0];
    if (!track) {
      throw new MeetClientError('MEDIA_UNAVAILABLE', 'No audio track returned by getUserMedia');
    }

    const producer = await this.sendCapturedTrack(attempt, {
      track,
      encodings: DEFAULT_AUDIO_ENCODINGS.map((e) => ({ ...e })),
      codecOptions: this.audioCodecOptions,
      stopTracks: false,
      appData: { source: 'mic' satisfies MediaSource },
    });
    if (!producer) return;

    this.registerLocalProducer('mic', producer, track);
    this.store.setState((prev) => ({
      ...prev,
      localTracks: { ...prev.localTracks, mic: track },
      micMuted: false,
    }));
  }

  async muteMic(): Promise<void> {
    const producer = this.producersBySource.get('mic');
    if (producer && !producer.closed && !producer.paused) {
      producer.pause();
      if (producer.track) {
        producer.track.enabled = false;
      }
      await this.transport.request('media.pauseProducer', { producerId: producer.id });
    }
    this.store.setState({ micMuted: true });
  }

  async unmuteMic(constraints?: MediaTrackConstraints): Promise<void> {
    await this.enableMic(constraints);
  }

  async disableMic(): Promise<void> {
    await this.closeLocalSource('mic', true);
    this.store.setState((prev) => ({
      ...prev,
      localTracks: { ...prev.localTracks, mic: null },
      micMuted: true,
    }));
  }

  async toggleMic(constraints?: MediaTrackConstraints): Promise<boolean> {
    if (this.store.getSnapshot().micMuted) {
      await this.unmuteMic(constraints);
      return false; // not muted
    }
    await this.muteMic();
    return true; // muted
  }

  async enableCam(constraints?: MediaTrackConstraints): Promise<void> {
    return asSdkOperation(() =>
      this.startSource('webcam', (attempt) => this.startCam(attempt, constraints)),
    );
  }

  private async startCam(attempt: SourceStart, constraints?: MediaTrackConstraints): Promise<void> {
    const existing = this.producersBySource.get('webcam');
    if (existing && !existing.closed) {
      if (existing.paused) {
        existing.resume();
        if (this.isAudioOnly()) {
          await this.silenceVideoProducer(existing);
        } else {
          await this.transport.request('media.resumeProducer', { producerId: existing.id });
        }
      }
      this.store.setState({ camOff: false });
      return;
    }

    this.requireSendTransport();
    const videoConstraints: MediaTrackConstraints = constraints ?? {
      width: { ideal: 1280, max: 1280 },
      height: { ideal: 720, max: 720 },
      frameRate: { ideal: 30, max: 30 },
    };
    const stream = await this.mediaAdapter.getUserMedia({ video: videoConstraints });
    const track = stream.getVideoTracks()[0] ?? stream.getTracks()[0];
    if (!track) {
      throw new MeetClientError('MEDIA_UNAVAILABLE', 'No video track returned by getUserMedia');
    }

    applyTrackContentHint(track, 'motion');

    const producer = await this.sendCapturedTrack(
      attempt,
      {
        track,
        encodings: this.enableSimulcast ? [...this.simulcastEncodings] : undefined,
        codecOptions: this.videoCodecOptions,
        stopTracks: false,
        appData: { source: 'webcam' satisfies MediaSource },
      },
      async (created) => {
        await applySenderDegradationPreference(created, 'maintain-framerate');
        await this.networkAdaptation.syncWebcamProducer(created);
      },
    );
    if (!producer) return;

    const cachedStream = this.mediaAdapter.createMediaStream([track]);
    this.registerLocalProducer('webcam', producer, track);
    if (this.isAudioOnly()) await this.silenceVideoProducer(producer);
    this.store.setState((prev) => ({
      ...prev,
      localTracks: { ...prev.localTracks, webcam: track },
      localStreams: { ...prev.localStreams, webcam: cachedStream },
      camOff: false,
    }));
  }

  async disableCam(): Promise<void> {
    await this.closeLocalSource('webcam', true);
    this.store.setState((prev) => ({
      ...prev,
      localTracks: { ...prev.localTracks, webcam: null },
      localStreams: { ...prev.localStreams, webcam: null },
      camOff: true,
    }));
  }

  async toggleCam(constraints?: MediaTrackConstraints): Promise<boolean> {
    if (this.store.getSnapshot().camOff) {
      await this.enableCam(constraints);
      return false; // cam is on (camOff=false)
    }
    await this.disableCam();
    return true; // cam is off (camOff=true)
  }

  async startScreenShare(constraints?: MediaStreamConstraints | Record<string, unknown>): Promise<void> {
    return asSdkOperation(() =>
      this.startSource('screen', (attempt) => this.captureScreen(attempt, constraints)),
    );
  }

  private async captureScreen(
    attempt: SourceStart,
    constraints?: MediaStreamConstraints | Record<string, unknown>,
  ): Promise<void> {
    if (!this.mediaAdapter.getDisplayMedia) {
      throw new MeetClientError(
        'SCREEN_SHARE_UNSUPPORTED',
        'Screen sharing is not supported by the current MediaEngineAdapter',
      );
    }
    if (this.producersBySource.has('screen')) {
      return;
    }

    this.requireSendTransport();
    const stream = await this.mediaAdapter.getDisplayMedia(constraints ?? { video: true, audio: false });
    const videoTrack = stream.getVideoTracks()[0] ?? stream.getTracks().find((t) => t.kind === 'video');
    if (!videoTrack) {
      throw new MeetClientError('MEDIA_UNAVAILABLE', 'No video track returned by getDisplayMedia');
    }

    applyTrackContentHint(videoTrack, 'detail');

    const audioTrack = stream.getAudioTracks()[0] ?? null;
    let videoProducer: MediaProducerLike | null;
    try {
      videoProducer = await this.sendCapturedTrack(
        attempt,
        {
          track: videoTrack,
          encodings: [...this.screenShareEncodings],
          codecOptions: this.videoCodecOptions,
          stopTracks: false,
          appData: { source: 'screen' satisfies MediaSource },
        },
        (created) => applySenderDegradationPreference(created, 'maintain-resolution'),
      );
    } catch (err) {
      if (audioTrack) stopTrackQuietly(audioTrack);
      throw err;
    }
    if (!videoProducer) {
      if (audioTrack) stopTrackQuietly(audioTrack);
      return;
    }

    if (audioTrack) {
      let audioProducer: MediaProducerLike | null;
      try {
        audioProducer = await this.sendCapturedTrack(attempt, {
          track: audioTrack,
          codecOptions: this.audioCodecOptions,
          stopTracks: false,
          appData: { source: 'screen-audio' satisfies MediaSource },
        });
      } catch (err) {
        this.discardCapture(videoTrack, videoProducer);
        throw err;
      }
      if (!audioProducer) {
        this.discardCapture(videoTrack, videoProducer);
        return;
      }
      this.registerLocalProducer('screen-audio', audioProducer, audioTrack);
    }

    this.registerLocalProducer('screen', videoProducer, videoTrack, () => {
      void this.stopScreenShare();
    });
    if (this.isAudioOnly()) await this.silenceVideoProducer(videoProducer);

    const cachedStream = this.mediaAdapter.createMediaStream([videoTrack]);
    this.store.setState((prev) => ({
      ...prev,
      localTracks: {
        ...prev.localTracks,
        screen: videoTrack,
        screenAudio: audioTrack,
      },
      localStreams: {
        ...prev.localStreams,
        screen: cachedStream,
      },
      screenSharing: true,
    }));
  }

  async stopScreenShare(): Promise<void> {
    await this.closeLocalSource('screen', true);
    await this.closeLocalSource('screen-audio', true);
    this.store.setState((prev) => ({
      ...prev,
      localTracks: { ...prev.localTracks, screen: null, screenAudio: null },
      localStreams: { ...prev.localStreams, screen: null },
      screenSharing: false,
    }));
  }

  async toggleScreenShare(constraints?: MediaStreamConstraints | Record<string, unknown>): Promise<boolean> {
    if (this.store.getSnapshot().screenSharing) {
      await this.stopScreenShare();
      return false;
    }
    await this.startScreenShare(constraints);
    return true;
  }

  async setNoiseSuppression(enabled: boolean): Promise<void> {
    if (this.mediaAdapter.setNoiseSuppression) {
      await this.mediaAdapter.setNoiseSuppression(enabled);
    }
    this.store.setState({ noiseSuppressionEnabled: enabled });
  }

  async toggleNoiseSuppression(): Promise<boolean> {
    const next = !this.store.getSnapshot().noiseSuppressionEnabled;
    await this.setNoiseSuppression(next);
    return next;
  }

  // --- Viewport-Aware Layer Selection & Consumer Controls ---

  setTileViewport(consumerId: string, viewport: TileViewport): void {
    const tracked = this.consumersById.get(consumerId);
    if (tracked && tracked.kind !== 'video') {
      return;
    }

    const spatialLayer = computePreferredSpatialLayer(viewport);
    const isVisible = viewport.visible;
    const existingTimer = this.viewportDebounceTimers.get(consumerId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      this.viewportDebounceTimers.delete(consumerId);
      if (this.destroyed) {
        return;
      }
      const currentTracked = this.consumersById.get(consumerId);
      if (currentTracked && (currentTracked.consumer.closed || currentTracked.kind !== 'video')) {
        return;
      }

      const isHeld = this.store.getSnapshot().connectionState === 'held';

      if (!isVisible) {
        // Offscreen video tile: drop to spatial layer 0 and pause consumer for 0 kbps bandwidth
        this.sendPreferredLayersIfChanged(consumerId, spatialLayer);

        if (!this.viewportPausedConsumers.has(consumerId)) {
          this.viewportPausedConsumers.add(consumerId);
          if (isHeld) {
            this.heldConsumerIds.delete(consumerId);
          }
          if (currentTracked && !currentTracked.consumer.paused) {
            currentTracked.consumer.pause();
            this.patchRemoteStream(consumerId, { paused: true });
          }
          if (!isHeld && !this.lowDataPausedConsumers.has(consumerId)) {
            void this.transport
              .request('media.pauseConsumer', { consumerId })
              .catch(() => {
                // Allow retry on subsequent viewport updates if RPC failed
                this.viewportPausedConsumers.delete(consumerId);
              });
          }
        }
        return;
      }

      this.desiredViewportSpatialLayer.set(consumerId, spatialLayer);

      // Tile became visible: resume if previously paused due to offscreen viewport (unless low-data mode is active)
      const wasViewportPaused = this.viewportPausedConsumers.delete(consumerId);
      const isLowDataPaused = this.lowDataPausedConsumers.has(consumerId);
      if (wasViewportPaused && !isLowDataPaused) {
        if (isHeld) {
          this.heldConsumerIds.add(consumerId);
        } else {
          if (currentTracked && currentTracked.consumer.paused) {
            currentTracked.consumer.resume();
            this.patchRemoteStream(consumerId, { paused: false });
          }
          void this.transport
            .request('media.resumeConsumer', { consumerId })
            .catch(() => {
              this.viewportPausedConsumers.add(consumerId);
            });
        }
      }

      if (isLowDataPaused) {
        return;
      }

      const effective = this.computeEffectiveLayersForConsumer(consumerId, spatialLayer);
      this.sendPreferredLayersIfChanged(
        consumerId,
        effective.spatialLayer,
        effective.temporalLayer,
        wasViewportPaused,
      );
    }, this.viewportLayerDebounceMs);

    this.viewportDebounceTimers.set(consumerId, timer);
  }

  /**
   * Toggles Low-Data Mode:
   * - When enabled: pauses all incoming remote video consumers (0 kbps video downlink while
   *   keeping audio 100% active) without forcing the user's local camera off.
   * - When disabled: cleanly resumes remote video consumers that aren't viewport-paused or held.
   */
  async setLowDataMode(enabled: boolean): Promise<void> {
    if (this.lowDataMode === enabled) {
      return;
    }
    this.lowDataMode = enabled;
    this.networkAdaptation.setLowDataMode(enabled);
    await this.applyRemoteVideoPaused();
  }

  // --- Audio Only ---

  /**
   * Stops sending and receiving video and keeps the audio, or brings video back. The camera stays
   * on and ready, so the person still sees themselves and video returns at once.
   *
   * The SDK switches by itself on a weak network (see `audioOnlyOnWeakNetwork`). Turning audio only
   * off here overrules that for a minute; turning it on keeps it on until it is turned off here.
   */
  async setAudioOnly(enabled: boolean): Promise<void> {
    if (enabled) {
      this.audioOnlyPolicy?.reset();
    } else {
      this.audioOnlyPolicy?.overrideToVideo();
    }
    const { audioOnly } = this.store.getSnapshot();
    if (audioOnly.active === enabled) {
      if (enabled && audioOnly.reason !== 'user') {
        this.store.setState({ audioOnly: { active: true, reason: 'user' } });
      }
      return;
    }
    await this.switchAudioOnly(enabled, 'user');
  }

  private isAudioOnly(): boolean {
    return this.store.getSnapshot().audioOnly.active;
  }

  private async fetchLossAtServer(ssrcs: readonly number[]): Promise<Map<number, number>> {
    const producerIdBySsrc = new Map<number, string>();
    const streams = [
      ...[...this.producersBySource.values()].map((p) => ({ producerId: p.id, stream: p })),
      ...[...this.consumersById.values()].map((c) => ({
        producerId: c.producerId,
        stream: c.consumer,
      })),
    ];
    for (const { producerId, stream } of streams) {
      for (const { ssrc } of stream.rtpParameters?.encodings ?? []) {
        if (ssrc !== undefined && ssrcs.includes(ssrc)) producerIdBySsrc.set(ssrc, producerId);
      }
    }
    const answers = new Map<number, number>();
    if (producerIdBySsrc.size === 0 || !this.canAskForLoss || this.transport.state !== 'connected') {
      return answers;
    }
    try {
      const { loss } = await this.transport.request<ProducerLossResult>(
        'media.getProducerLoss',
        { producerIds: [...new Set(producerIdBySsrc.values())].slice(0, 32) },
        LOSS_ANSWER_TIMEOUT_MS,
      );
      for (const [ssrc, producerId] of producerIdBySsrc) {
        const pct = loss?.[producerId];
        if (typeof pct === 'number') answers.set(ssrc, pct);
      }
    } catch (err) {
      // A server too old to know the action. Every other failure may pass
      if (err instanceof MeetProtocolError && err.code === 'UNKNOWN_ACTION') this.canAskForLoss = false;
    }
    return answers;
  }

  private localVideoProducers(): MediaProducerLike[] {
    return (['webcam', 'screen'] as const)
      .map((source) => this.producersBySource.get(source))
      .filter((p): p is MediaProducerLike => p !== undefined && !p.closed);
  }

  private isSendingVideo(): boolean {
    if (this.isAudioOnly() && !this.audioOnlyPolicy?.isProbing) return false;
    return this.localVideoProducers().some((p) => !p.paused);
  }

  private handleNetworkSample(sample: NetworkSampleResult): void {
    const policy = this.audioOnlyPolicy;
    const { connectionState, audioOnly } = this.store.getSnapshot();
    if (!policy || audioOnly.reason === 'user') return;
    // On hold nothing flows, so there is nothing to judge
    if (connectionState !== 'connected' && connectionState !== 'reconnecting') return;
    // Without signaling the server can't be asked to let video through for a probe
    if (audioOnly.active && !policy.isProbing && this.transport.state !== 'connected') return;

    const action = policy.tick({ ...sample, hasVideo: this.hasFlowingVideo() });
    if (action === 'enter') {
      void this.switchAudioOnly(true, 'network');
    } else if (action === 'exit') {
      void this.switchAudioOnly(false, 'network');
    } else if (action === 'probe') {
      void this.probeVideo(true);
    } else if (action === 'abandon') {
      void this.probeVideo(false);
    } else if (action === 'widen') {
      void this.setWebcamLayersForLevel('constrained');
    }
  }

  private hasFlowingVideo(): boolean {
    if (this.isSendingVideo()) return true;
    for (const { kind, consumer } of this.consumersById.values()) {
      if (kind === 'video' && !consumer.closed && !consumer.paused) return true;
    }
    return false;
  }

  private async switchAudioOnly(active: boolean, reason: AudioOnlyReason): Promise<void> {
    if (this.transport.state !== 'connected') this.videoSyncPending = true;
    this.store.setState({ audioOnly: { active, reason: active ? reason : null } });
    if (active) this.forgetVideoScores();
    const change: AudioOnlyChange = { audioOnly: active, reason };
    this.emitClientEvent(AUDIO_ONLY_CHANGED_EVENT, change);
    await Promise.all([
      this.applyRemoteVideoPaused(),
      ...this.localVideoProducers().map((p) =>
        active ? this.silenceVideoProducer(p) : this.restoreVideoProducer(p),
      ),
      this.reportAudioOnly(reason),
    ]);
  }

  /** Lets video flow, unseen on either side, to find out whether the network carries it again. */
  private async probeVideo(on: boolean): Promise<void> {
    const tasks: Promise<unknown>[] = [
      on ? this.setWebcamLayersForLevel('constrained') : this.stopWebcamLayers(),
    ];
    for (const { kind, consumer } of this.consumersById.values()) {
      const cid = consumer.id;
      if (kind !== 'video' || consumer.closed || !this.lowDataPausedConsumers.has(cid)) continue;
      // Data saver, or a tile out of view: this video wouldn't come back anyway
      if (this.lowDataMode || this.viewportPausedConsumers.has(cid)) continue;
      if (on) this.sendPreferredLayersIfChanged(cid, 0, 1, true);
      tasks.push(
        this.transport
          .request(on ? 'media.resumeConsumer' : 'media.pauseConsumer', { consumerId: cid })
          .catch(() => undefined),
      );
    }
    if (!on) this.forgetVideoScores();
    await Promise.all(tasks);
  }

  private forgetVideoScores(): void {
    const videoIds = [...this.consumersById.values()]
      .filter((tracked) => tracked.kind === 'video')
      .map((tracked) => tracked.consumer.id);
    this.networkAdaptation.forgetVideoScores(videoIds);
  }

  private async setWebcamLayersForLevel(level: NetworkQualityLevel): Promise<void> {
    const webcam = this.producersBySource.get('webcam');
    if (!webcam || webcam.closed || webcam.paused) return;
    await setEncodingsActive(webcam, (enc, idx) => shouldEncodingBeActive(enc, idx, level));
  }

  private async stopWebcamLayers(): Promise<void> {
    const webcam = this.producersBySource.get('webcam');
    if (webcam) await setEncodingsActive(webcam, () => false);
  }

  /** Stops the packets but not the capture, so the person keeps their own preview. */
  private async silenceVideoProducer(producer: MediaProducerLike): Promise<void> {
    const stopped = await setEncodingsActive(producer, () => false);
    // Turned back on while that ran
    if (!this.isAudioOnly()) return this.restoreVideoProducer(producer);
    if (!stopped) producer.pause();
    await this.transport
      .request('media.pauseProducer', { producerId: producer.id })
      .catch(() => undefined);
  }

  private async restoreVideoProducer(producer: MediaProducerLike): Promise<void> {
    // On hold it stays paused; taking the call off hold resumes it
    const held = this.heldProducerIds.has(producer.id);
    if (producer === this.producersBySource.get('webcam')) {
      await this.networkAdaptation.syncWebcamProducer(producer);
    } else {
      await setEncodingsActive(producer, () => true);
    }
    if (held || producer.closed || this.isAudioOnly()) return;
    if (producer.paused) producer.resume();
    await this.transport
      .request('media.resumeProducer', { producerId: producer.id })
      .catch(() => undefined);
  }

  private async reportAudioOnly(reason: AudioOnlyReason): Promise<void> {
    const audioOnly = this.isAudioOnly();
    if (audioOnly === this.reportedAudioOnly || this.transport.state !== 'connected') return;
    this.reportedAudioOnly = audioOnly;
    try {
      await this.transport.request('media.setAudioOnly', { audioOnly, reason });
    } catch (err) {
      // An answer, even a refusal from a server too old to know the action, is final
      if (!(err instanceof MeetProtocolError)) this.reportedAudioOnly = !audioOnly;
    }
  }

  /** Repeats to the server what it missed while signaling was down. */
  private async syncVideoAfterReconnect(): Promise<void> {
    const { audioOnly } = this.store.getSnapshot();
    if (this.videoSyncPending) {
      this.videoSyncPending = false;
      const tasks: Promise<unknown>[] = this.localVideoProducers().map((p) =>
        audioOnly.active ? this.silenceVideoProducer(p) : this.restoreVideoProducer(p),
      );
      for (const { kind, consumer } of this.consumersById.values()) {
        if (kind !== 'video' || consumer.closed) continue;
        tasks.push(
          this.transport
            .request(consumer.paused ? 'media.pauseConsumer' : 'media.resumeConsumer', {
              consumerId: consumer.id,
            })
            .catch(() => undefined),
        );
      }
      await Promise.all(tasks);
    }
    await this.reportAudioOnly(audioOnly.reason ?? 'network');
  }

  private resetAudioOnly(): void {
    this.audioOnlyPolicy?.reset();
    this.remoteVideoPaused = this.lowDataMode;
    this.reportedAudioOnly = false;
    this.videoSyncPending = false;
    this.store.setState((prev) =>
      prev.audioOnly.active ? { ...prev, audioOnly: { active: false, reason: null } } : prev,
    );
  }

  private async applyRemoteVideoPaused(): Promise<void> {
    const enabled = this.lowDataMode || this.isAudioOnly();
    if (this.remoteVideoPaused === enabled) return;
    this.remoteVideoPaused = enabled;

    const isHeld = this.store.getSnapshot().connectionState === 'held';
    const tasks: Promise<unknown>[] = [];

    if (enabled) {
      for (const tracked of this.consumersById.values()) {
        if (tracked.kind !== 'video' || tracked.consumer.closed) {
          continue;
        }
        const cid = tracked.consumer.id;
        this.lowDataPausedConsumers.add(cid);
        if (isHeld) {
          this.heldConsumerIds.delete(cid);
        }
        const alreadyPausedLocally = tracked.consumer.paused;
        if (!alreadyPausedLocally) {
          tracked.consumer.pause();
          this.patchRemoteStream(cid, { paused: true });
        }
        if (!isHeld && !this.viewportPausedConsumers.has(cid)) {
          tasks.push(
            this.transport
              .request('media.pauseConsumer', { consumerId: cid })
              .catch(() => undefined),
          );
        }
      }
      await Promise.all(tasks);
      return;
    }

    for (const cid of [...this.lowDataPausedConsumers]) {
      this.lowDataPausedConsumers.delete(cid);
      const tracked = this.consumersById.get(cid);
      if (!tracked || tracked.consumer.closed) {
        continue;
      }
      if (this.viewportPausedConsumers.has(cid)) {
        continue;
      }
      if (isHeld) {
        this.heldConsumerIds.add(cid);
        continue;
      }
      if (tracked.consumer.paused) {
        tracked.consumer.resume();
        this.patchRemoteStream(cid, { paused: false });
      }
      tasks.push(
        this.transport
          .request('media.resumeConsumer', { consumerId: cid })
          .catch(() => undefined),
      );
      if (tracked.source !== 'screen') {
        const desired = this.desiredViewportSpatialLayer.get(cid) ?? 2;
        const effective = this.computeEffectiveLayersForConsumer(cid, desired);
        this.sendPreferredLayersIfChanged(cid, effective.spatialLayer, effective.temporalLayer, true);
      }
    }

    await Promise.all(tasks);
  }

  /**
   * Boosts RTP consumer priority (`200`) for a focused/pinned/active-speaker peer's video
   * while lowering background peers (`64`) so mediasoup BWE preserves the active stage under load.
   * Pass `null` to restore balanced default priority (`128`) across all video consumers.
   */
  async setPreferredVideoPeer(peerId: string | null): Promise<void> {
    this.preferredVideoPeerId = peerId;
    const tasks: Promise<unknown>[] = [];

    for (const tracked of this.consumersById.values()) {
      if (tracked.kind !== 'video' || tracked.consumer.closed) {
        continue;
      }
      const targetPriority =
        peerId === null
          ? DEFAULT_VIDEO_PEER_PRIORITY
          : tracked.peerId === peerId
            ? PREFERRED_VIDEO_PEER_PRIORITY
            : BACKGROUND_VIDEO_PEER_PRIORITY;
      if (this.lastSentConsumerPriority.get(tracked.consumer.id) === targetPriority) {
        continue;
      }
      this.lastSentConsumerPriority.set(tracked.consumer.id, targetPriority);
      tasks.push(
        this.transport
          .request('media.setConsumerPriority', {
            consumerId: tracked.consumer.id,
            priority: targetPriority,
          })
          .catch(() => {
            this.lastSentConsumerPriority.delete(tracked.consumer.id);
          }),
      );
    }

    await Promise.all(tasks);
  }

  /**
   * Triggers an immediate network telemetry poll (primarily for diagnostics and deterministic tests).
   */
  async pollNetworkStats(): Promise<NetworkQualitySnapshot> {
    return this.networkAdaptation.poll();
  }

  async setConsumerPriority(consumerId: string, priority: number): Promise<void> {
    await this.transport.request('media.setConsumerPriority', { consumerId, priority });
  }

  async requestConsumerKeyFrame(consumerId: string): Promise<void> {
    await this.transport.request('media.requestConsumerKeyFrame', { consumerId });
  }

  // --- Manual / Proactive ICE Restart ---

  async restartIce(direction: 'send' | 'recv' | 'both' = 'both'): Promise<void> {
    const targets: MediaTransportLike[] = [];
    if ((direction === 'send' || direction === 'both') && this.sendTransport && !this.sendTransport.closed) {
      targets.push(this.sendTransport);
    }
    if ((direction === 'recv' || direction === 'both') && this.recvTransport && !this.recvTransport.closed) {
      targets.push(this.recvTransport);
    }
    await Promise.all(targets.map((t) => this.restartTransportIce(t)));
  }

  // --- Encrypted Chat & S3 File Upload ---

  uploadFile(file: UploadInput, options?: UploadFileOptions): UploadHandle {
    return this.chatClient.uploadFile(file, options);
  }

  /** Takes a file off `state.uploads`, for example a failed one. One still being sent is cancelled. */
  dismissUpload(uploadId: string): void {
    this.chatClient.dismissUpload(uploadId);
  }

  async sendChatMessage(options: SendChatMessageOptions): Promise<ChatMessage | undefined> {
    this.lastSentTypingState = false;
    this.lastSentTypingAt = 0;
    return this.chatClient.sendChatMessage(options);
  }

  /**
   * Emits an ephemeral `chat.typing` signal.
   * Internally throttled to at most once every `typingSendThrottleMs` (~2s) while typing (`true`),
   * and sent immediately on `false`.
   */
  async sendTyping(isTyping: boolean): Promise<void> {
    if (this.destroyed || this.transport.state !== 'connected') {
      return;
    }
    const connState = this.store.getSnapshot().connectionState;
    if (connState !== 'connected' && connState !== 'held') {
      return;
    }

    const now = Date.now();
    if (isTyping) {
      if (this.lastSentTypingState && now - this.lastSentTypingAt < this.typingSendThrottleMs) {
        return;
      }
      this.lastSentTypingState = true;
      this.lastSentTypingAt = now;
    } else {
      this.lastSentTypingState = false;
      this.lastSentTypingAt = 0;
    }

    await this.transport
      .request('chat.typing', { isTyping })
      .catch(() => undefined);
  }

  async getAttachmentDownloadUrl(fileId: string): Promise<PresignedDownloadResult> {
    return this.chatClient.getAttachmentDownloadUrl(fileId);
  }

  async getChatHistory(options?: { limit?: number; before?: number }): Promise<ChatMessage[]> {
    return this.chatClient.getHistory(options);
  }

  // --- Namespaced Encrypted Plugin Messaging ---

  async sendPluginMessage(
    pluginId: string,
    topic: string,
    payload?: unknown,
    targetPeerId?: string,
  ): Promise<void> {
    const cryptoCtx = this.getCryptoContext();
    if (cryptoCtx) {
      const envelope = await encryptEnvelope({
        key: cryptoCtx.key,
        kid: cryptoCtx.kid,
        payload: payload ?? null,
        aad: cryptoCtx.roomId,
      });
      await this.transport.request('plugin.send', {
        pluginId,
        topic,
        ...(targetPeerId ? { targetPeerId } : {}),
        envelope,
      });
      return;
    }

    await this.transport.request('plugin.send', {
      pluginId,
      topic,
      ...(targetPeerId ? { targetPeerId } : {}),
      ...(payload !== undefined ? { payload } : {}),
    });
  }

  onPluginMessage<T = unknown>(
    pluginId: string,
    topic: string,
    handler: PluginMessageHandler<T>,
  ): () => void {
    const sub: PluginSubscription = {
      pluginId,
      topic,
      handler: handler as PluginMessageHandler,
    };
    this.pluginSubscriptions.add(sub);
    return () => {
      this.pluginSubscriptions.delete(sub);
    };
  }

  // --- Recording & Consent ---

  async startRecording(options?: StartRecordingOptions): Promise<unknown> {
    return this.transport.request('recording.start', options ?? {});
  }

  async stopRecording(): Promise<unknown> {
    return this.transport.request('recording.stop', {});
  }

  async respondRecordingConsent(
    recordingId: string,
    decision: 'accepted' | 'declined',
  ): Promise<unknown> {
    return this.transport.request('recording.respondConsent', { recordingId, decision });
  }

  // --- Moderation & Lobby ---

  async lockRoom(): Promise<void> {
    await this.transport.request('room.lock', {});
  }

  async unlockRoom(): Promise<void> {
    await this.transport.request('room.unlock', {});
  }

  async admitLobbyPeer(peerId: string): Promise<void> {
    await this.transport.request('lobby.admit', { peerId });
  }

  async rejectLobbyPeer(peerId: string): Promise<void> {
    await this.transport.request('lobby.reject', { peerId });
  }

  async mutePeer(peerId: string): Promise<void> {
    await this.transport.request('moderator.mutePeer', { peerId });
  }

  async stopPeerVideo(peerId: string): Promise<void> {
    await this.transport.request('moderator.stopPeerVideo', { peerId });
  }

  async kickPeer(peerId: string): Promise<void> {
    await this.transport.request('moderator.kickPeer', { peerId });
  }

  async closeRoom(): Promise<void> {
    await this.transport.request('moderator.closeRoom', {});
  }

  // --- Internal Media & Signaling Orchestration ---

  private getCryptoContext(): ChatCryptoContext | null {
    if (!this.sessionAesKey || !this.encryptionKeyId || !this.activeRoomId) {
      return null;
    }
    return {
      key: this.sessionAesKey,
      kid: this.encryptionKeyId,
      roomId: this.activeRoomId,
    };
  }

  private async setupSessionCrypto(
    privateKey: CryptoKey | null,
    snapshot: RoomStateSnapshot,
  ): Promise<void> {
    if (privateKey && snapshot.serverPublicKey && hasEnvelopeCrypto()) {
      const salt = `${snapshot.roomId}:${snapshot.sessionId}`;
      this.sessionAesKey = await deriveSessionAesKey({
        privateKey,
        peerPublicKeyRaw: snapshot.serverPublicKey,
        salt,
      });
      this.encryptionKeyId = snapshot.encryptionKeyId ?? snapshot.sessionId;
      this.store.setState({ encryptionActive: true });
    } else {
      this.sessionAesKey = null;
      this.encryptionKeyId = null;
      this.store.setState({ encryptionActive: false });
    }
  }

  /** The person as this viewer sees them. */
  private named<T extends NamedPerson>(person: T): T {
    if (!this.participantName || !person?.peerId) return person;
    let name: string | null | undefined;
    try {
      name = this.participantName(person);
    } catch {
      // A mistake in the host's lookup must not break the call
    }
    return name && name !== person.displayName ? { ...person, displayName: name } : person;
  }

  private applyRoomSnapshot(snapshot: RoomStateSnapshot): void {
    this.activeRoomId = snapshot.roomId;
    this.activeSessionId = snapshot.sessionId;
    this.iceServers = [...snapshot.iceServers];

    const me = this.named(snapshot.me);
    const participants = toParticipantMap(snapshot.participants.map((peer) => this.named(peer)));
    participants[me.peerId] = me;

    this.store.setState((prev) => ({
      ...prev,
      roomId: snapshot.roomId,
      sessionId: snapshot.sessionId,
      locked: snapshot.locked,
      me,
      participants,
      lobbyPeers: toParticipantMap(snapshot.lobbyPeers.map((peer) => this.named(peer))),
      recording: {
        status: snapshot.recording.status,
        recordingId: snapshot.recording.recordingId,
        consent: snapshot.recording.consent,
        ...(snapshot.recording.automatic ? { automatic: true } : {}),
      },
    }));
  }

  private enqueuePendingProducers(producers: readonly ProducerSummary[]): void {
    const myPeerId = this.store.getSnapshot().me?.peerId;
    for (const producer of producers) {
      if (!producer?.producerId || producer.peerId === myPeerId) continue;
      if (this.consumerIdByProducerId.has(producer.producerId)) continue;
      this.pendingInitProducers.set(producer.producerId, producer);
    }
  }

  private async flushPendingProducers(expectedEpoch = this.mediaEpoch): Promise<void> {
    if (!this.autoConsume) {
      this.pendingInitProducers.clear();
      return;
    }
    while (
      !this.destroyed &&
      expectedEpoch === this.mediaEpoch &&
      this.device &&
      this.recvTransport &&
      !this.recvTransport.closed &&
      this.pendingInitProducers.size > 0
    ) {
      const batch = Array.from(this.pendingInitProducers.values());
      this.pendingInitProducers.clear();
      const myPeerId = this.store.getSnapshot().me?.peerId;
      await Promise.all(
        batch
          .filter((p) => p.peerId !== myPeerId && !this.consumerIdByProducerId.has(p.producerId))
          .map((p) => this.consumeProducer(p).catch(() => undefined)),
      );
    }
  }

  private async initializeMedia(
    initialProducers: readonly ProducerSummary[],
    routerCapsOverride?: RtpCapabilities,
  ): Promise<void> {
    if (this.destroyed) {
      return;
    }

    if (this.autoConsume) {
      this.enqueuePendingProducers(initialProducers);
    }

    // Single-flight guard: if media initialization is already in progress (e.g. server sends
    // `lobby.peerAdmitted` and `room.state` back-to-back on the same tick), coalesce onto the
    // active promise instead of issuing duplicate router/transport RPCs and clobbering consumers.
    if (this.mediaInitPromise) {
      await this.mediaInitPromise;
      await this.flushPendingProducers();
      return;
    }

    // Already initialized with healthy open transports: never recreate transports; only reconcile
    // any unconsumed producers.
    if (
      this.device &&
      this.sendTransport &&
      !this.sendTransport.closed &&
      this.recvTransport &&
      !this.recvTransport.closed
    ) {
      await this.flushPendingProducers();
      return;
    }

    const epoch = this.mediaEpoch;
    const initTask = (async () => {
      const isStale = () => this.destroyed || epoch !== this.mediaEpoch;

      const routerRtpCapabilities =
        routerCapsOverride ??
        extractRtpCapabilities(await this.transport.request('media.getRouterRtpCapabilities', {}));
      if (isStale()) return;

      const device = (await this.mediaAdapter.createDevice()) as MediaDeviceLike;
      if (isStale()) return;

      await device.load({ routerRtpCapabilities });
      if (isStale()) return;

      await this.transport.request('media.setRtpCapabilities', {
        rtpCapabilities: device.rtpCapabilities,
      });
      if (isStale()) return;

      await this.createTransports(device, epoch);
      if (isStale()) return;

      this.device = device;
      await this.flushPendingProducers(epoch);
    })();

    this.mediaInitPromise = initTask;
    try {
      await initTask;
    } finally {
      if (this.mediaInitPromise === initTask) {
        this.mediaInitPromise = null;
      }
    }
  }

  private async createTransports(device: MediaDeviceLike, expectedEpoch: number): Promise<void> {
    const [sendInfo, recvInfo] = await Promise.all([
      this.transport.request<CreatedTransportInfo>('media.createTransport', {
        direction: 'send',
        ...(this.forceTcp ? { forceTcp: true } : {}),
      }),
      this.transport.request<CreatedTransportInfo>('media.createTransport', {
        direction: 'recv',
        ...(this.forceTcp ? { forceTcp: true } : {}),
      }),
    ]);

    if (this.destroyed || expectedEpoch !== this.mediaEpoch) {
      return;
    }

    const iceServers = this.iceServers.map((s) => ({ ...s })) as RTCIceServer[];

    const sendTransport = device.createSendTransport({
      id: sendInfo.id,
      iceParameters: sendInfo.iceParameters as unknown as IceParameters,
      iceCandidates: sendInfo.iceCandidates as unknown as import('./media-adapter.js').IceCandidate[],
      dtlsParameters: sendInfo.dtlsParameters as unknown as import('./media-adapter.js').DtlsParameters,
      sctpParameters: sendInfo.sctpParameters as never,
      iceServers,
    });

    const recvTransport = device.createRecvTransport({
      id: recvInfo.id,
      iceParameters: recvInfo.iceParameters as unknown as IceParameters,
      iceCandidates: recvInfo.iceCandidates as unknown as import('./media-adapter.js').IceCandidate[],
      dtlsParameters: recvInfo.dtlsParameters as unknown as import('./media-adapter.js').DtlsParameters,
      sctpParameters: recvInfo.sctpParameters as never,
      iceServers,
    });

    if (this.destroyed || expectedEpoch !== this.mediaEpoch) {
      try {
        if (!sendTransport.closed) sendTransport.close();
      } catch {
        // Ignore close errors
      }
      try {
        if (!recvTransport.closed) recvTransport.close();
      } catch {
        // Ignore close errors
      }
      return;
    }

    this.bindTransportEvents(sendTransport, true);
    this.bindTransportEvents(recvTransport, false);

    this.sendTransport = sendTransport;
    this.recvTransport = recvTransport;
  }

  private bindTransportEvents(transport: MediaTransportLike, isSend: boolean): void {
    transport.on(
      'connect',
      (
        { dtlsParameters }: { dtlsParameters: Record<string, unknown> },
        callback: () => void,
        errback: (err: Error) => void,
      ) => {
        this.transport
          .request('media.connectTransport', {
            transportId: transport.id,
            dtlsParameters,
          })
          .then(() => callback())
          .catch((err) => errback(err instanceof Error ? err : new Error(String(err))));
      },
    );

    if (isSend) {
      transport.on(
        'produce',
        (
          {
            kind,
            rtpParameters,
            appData,
          }: {
            kind: MediaKind;
            rtpParameters: Record<string, unknown>;
            appData: Record<string, unknown>;
          },
          callback: (res: { id: string }) => void,
          errback: (err: Error) => void,
        ) => {
          const source =
            (appData?.source as MediaSource | undefined) ?? (kind === 'audio' ? 'mic' : 'webcam');
          this.transport
            .request<{ producerId?: string; id?: string }>('media.produce', {
              transportId: transport.id,
              kind,
              source,
              rtpParameters,
              appData,
            })
            .then((res) => {
              const id = res.producerId ?? res.id;
              if (!id) {
                throw new MeetClientError(
                  'INVALID_RESPONSE',
                  'Server media.produce response missing producerId',
                );
              }
              callback({ id });
            })
            .catch((err) => errback(err instanceof Error ? err : new Error(String(err))));
        },
      );
    }

    transport.on('connectionstatechange', (state: string) => {
      this.handleIceConnectionStateChange(transport, state);
    });
  }

  private handleIceConnectionStateChange(transport: MediaTransportLike, state: string): void {
    const existingTimer = this.disconnectIceTimers.get(transport.id);

    if (state === 'connected' || state === 'closed') {
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        this.disconnectIceTimers.delete(transport.id);
      }
      return;
    }

    if (state === 'failed') {
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        this.disconnectIceTimers.delete(transport.id);
      }
      void this.restartTransportIce(transport).catch(() => undefined);
      return;
    }

    if (state === 'disconnected' && existingTimer === undefined) {
      const timer = setTimeout(() => {
        this.disconnectIceTimers.delete(transport.id);
        if (!transport.closed && transport.connectionState === 'disconnected') {
          void this.restartTransportIce(transport).catch(() => undefined);
        }
      }, this.iceDisconnectRestartDelayMs);
      this.disconnectIceTimers.set(transport.id, timer);
    }
  }

  private restartTransportIce(transport: MediaTransportLike): Promise<void> {
    if (transport.closed) {
      return Promise.resolve();
    }
    const existing = this.inFlightIceRestarts.get(transport.id);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      try {
        const res = await this.transport.request<unknown>('media.restartIce', {
          transportId: transport.id,
        });
        if (transport.closed) {
          return;
        }
        const iceParameters = unwrapIceParameters(res);
        await transport.restartIce({ iceParameters });
      } finally {
        this.inFlightIceRestarts.delete(transport.id);
      }
    })();

    this.inFlightIceRestarts.set(transport.id, promise);
    return promise;
  }

  private closeOrphanConsumerBestEffort(consumerId: string): void {
    try {
      void this.transport
        .request('media.closeConsumer' as unknown as ClientAction, { consumerId })
        .catch(() => undefined);
    } catch {
      // Best-effort cleanup when transport is already closed
    }
  }

  private async consumeProducer(summary: ProducerSummary): Promise<void> {
    if (
      this.destroyed ||
      !this.recvTransport ||
      this.recvTransport.closed ||
      !this.device ||
      this.consumerIdByProducerId.has(summary.producerId)
    ) {
      return;
    }

    const inflight = this.pendingConsumeByProducerId.get(summary.producerId);
    if (inflight) {
      return inflight;
    }

    const expectedRecvTransport = this.recvTransport;
    const peerWasPresent = Boolean(this.store.getSnapshot().participants[summary.peerId]);
    this.abortedConsumeProducers.delete(summary.producerId);
    this.pendingConsumePeerByProducerId.set(summary.producerId, summary.peerId);

    const isOrphaned = (): boolean =>
      this.destroyed ||
      !this.recvTransport ||
      this.recvTransport !== expectedRecvTransport ||
      this.recvTransport.closed ||
      this.abortedConsumeProducers.has(summary.producerId) ||
      (peerWasPresent && !(summary.peerId in this.store.getSnapshot().participants));

    const task = (async () => {
      try {
        if (isOrphaned() || !this.device) {
          return;
        }
        const info = await this.transport.request<CreatedConsumerInfo>('media.consume', {
          producerId: summary.producerId,
          transportId: expectedRecvTransport.id,
          rtpCapabilities: this.device.rtpCapabilities,
        });

        if (isOrphaned()) {
          if (info?.id) {
            this.closeOrphanConsumerBestEffort(info.id);
          }
          return;
        }

        const consumer = await expectedRecvTransport.consume({
          id: info.id,
          producerId: info.producerId,
          kind: info.kind,
          rtpParameters: info.rtpParameters,
          appData: {
            peerId: summary.peerId,
            source: summary.source,
          },
        });

        if (isOrphaned()) {
          try {
            if (!consumer.closed) {
              consumer.close();
            }
          } catch {
            // Ignore close errors
          }
          this.closeOrphanConsumerBestEffort(consumer.id);
          return;
        }

        const isHeld = this.store.getSnapshot().connectionState === 'held';
        const isLowDataVideo = this.remoteVideoPaused && info.kind === 'video';
        if (isHeld) {
          consumer.pause();
          this.heldConsumerIds.add(consumer.id);
        } else if (isLowDataVideo) {
          consumer.pause();
          this.lowDataPausedConsumers.add(consumer.id);
        } else {
          await this.transport
            .request('media.resumeConsumer', { consumerId: consumer.id })
            .catch(() => undefined);
        }

        if (isOrphaned()) {
          this.heldConsumerIds.delete(consumer.id);
          this.lowDataPausedConsumers.delete(consumer.id);
          try {
            if (!consumer.closed) {
              consumer.close();
            }
          } catch {
            // Ignore close errors
          }
          this.closeOrphanConsumerBestEffort(consumer.id);
          return;
        }

        const cachedStream = this.mediaAdapter.createMediaStream([consumer.track]);
        const entry: RemoteTrackStream = {
          consumerId: consumer.id,
          producerId: info.producerId,
          peerId: summary.peerId,
          kind: info.kind,
          source: summary.source,
          track: consumer.track,
          stream: cachedStream,
          paused: isHeld || isLowDataVideo,
          producerPaused: info.producerPaused || summary.paused,
        };

        this.consumersById.set(consumer.id, {
          consumer,
          peerId: summary.peerId,
          producerId: info.producerId,
          kind: info.kind,
          source: summary.source,
        });
        this.consumerIdByProducerId.set(info.producerId, consumer.id);

        if (
          info.kind === 'video' &&
          summary.source !== 'screen' &&
          !isHeld &&
          !isLowDataVideo &&
          this.networkAdaptation.getSnapshot().level !== 'good'
        ) {
          const effective = this.computeEffectiveLayersForConsumer(consumer.id, 2);
          this.sendPreferredLayersIfChanged(
            consumer.id,
            effective.spatialLayer,
            effective.temporalLayer,
          );
        }

        if (info.kind === 'video' && this.preferredVideoPeerId !== null) {
          const priority =
            summary.peerId === this.preferredVideoPeerId
              ? PREFERRED_VIDEO_PEER_PRIORITY
              : BACKGROUND_VIDEO_PEER_PRIORITY;
          this.lastSentConsumerPriority.set(consumer.id, priority);
          void this.transport
            .request('media.setConsumerPriority', { consumerId: consumer.id, priority })
            .catch(() => {
              this.lastSentConsumerPriority.delete(consumer.id);
            });
        }

        consumer.on('transportclose', () => {
          this.removeConsumerState(consumer.id);
        });

        this.store.setState((prev) => {
          const remoteStreams = {
            ...prev.remoteStreams,
            [consumer.id]: entry,
          };
          return {
            ...prev,
            remoteStreams,
            remoteStreamsByPeer: syncPeerRemoteStreams(prev.remoteStreamsByPeer, remoteStreams),
          };
        });
      } finally {
        this.pendingConsumeByProducerId.delete(summary.producerId);
        this.pendingConsumePeerByProducerId.delete(summary.producerId);
        this.abortedConsumeProducers.delete(summary.producerId);
      }
    })();

    this.pendingConsumeByProducerId.set(summary.producerId, task);
    return task;
  }

  private removeConsumerState(consumerId: string): void {
    const tracked = this.consumersById.get(consumerId);
    if (tracked) {
      this.consumersById.delete(consumerId);
      if (this.consumerIdByProducerId.get(tracked.producerId) === consumerId) {
        this.consumerIdByProducerId.delete(tracked.producerId);
      }
      if (!tracked.consumer.closed) {
        try {
          tracked.consumer.close();
        } catch {
          // Ignore close errors
        }
      }
    }

    const viewportTimer = this.viewportDebounceTimers.get(consumerId);
    if (viewportTimer !== undefined) {
      clearTimeout(viewportTimer);
      this.viewportDebounceTimers.delete(consumerId);
    }
    this.desiredViewportSpatialLayer.delete(consumerId);
    this.lastSentPreferredLayers.delete(consumerId);
    this.viewportPausedConsumers.delete(consumerId);
    this.lowDataPausedConsumers.delete(consumerId);
    this.lastSentConsumerPriority.delete(consumerId);
    this.heldConsumerIds.delete(consumerId);
    this.networkAdaptation.removeConsumer(consumerId);

    this.store.setState((prev) => {
      if (!(consumerId in prev.remoteStreams) && !(consumerId in prev.consumerScores)) {
        return prev;
      }
      const { [consumerId]: _removedStream, ...remoteStreams } = prev.remoteStreams;
      const { [consumerId]: _removedScore, ...consumerScores } = prev.consumerScores;
      return {
        ...prev,
        remoteStreams,
        remoteStreamsByPeer: syncPeerRemoteStreams(prev.remoteStreamsByPeer, remoteStreams),
        consumerScores,
      };
    });
  }

  private patchRemoteStream(
    consumerId: string,
    patch: Partial<Pick<RemoteTrackStream, 'paused' | 'producerPaused' | 'currentLayers'>>,
  ): void {
    this.store.setState((prev) => {
      const existing = prev.remoteStreams[consumerId];
      if (!existing) {
        return prev;
      }
      const nextPaused = patch.paused !== undefined ? patch.paused : existing.paused;
      const nextProducerPaused =
        patch.producerPaused !== undefined ? patch.producerPaused : existing.producerPaused;
      const layersUnchanged =
        patch.currentLayers === undefined ||
        (existing.currentLayers !== undefined &&
          existing.currentLayers.spatialLayer === patch.currentLayers.spatialLayer &&
          existing.currentLayers.temporalLayer === patch.currentLayers.temporalLayer);

      if (
        nextPaused === existing.paused &&
        nextProducerPaused === existing.producerPaused &&
        layersUnchanged
      ) {
        return prev;
      }

      const updated: RemoteTrackStream = {
        ...existing,
        ...patch,
      };
      const remoteStreams = {
        ...prev.remoteStreams,
        [consumerId]: updated,
      };
      return {
        ...prev,
        remoteStreams,
        remoteStreamsByPeer: syncPeerRemoteStreams(prev.remoteStreamsByPeer, remoteStreams),
      };
    });
  }

  /**
   * Turns a source on once at a time: a second request joins the one still running. Turning the
   * source off or leaving meanwhile cancels it, and whatever it captured is released.
   */
  private startSource(
    source: MediaSource,
    start: (attempt: SourceStart) => Promise<void>,
  ): Promise<void> {
    const running = this.startingSources.get(source);
    if (running && !running.cancelled) return running.promise;

    const attempt: SourceStart = { cancelled: false, promise: Promise.resolve() };
    this.startingSources.set(source, attempt);
    attempt.promise = start(attempt).finally(() => {
      if (this.startingSources.get(source) === attempt) this.startingSources.delete(source);
    });
    return attempt.promise;
  }

  /**
   * Sends a track that was just captured. When that fails, or the call ended meanwhile, the device
   * is released and the error thrown. Returns `null` when the source was turned off meanwhile.
   */
  private async sendCapturedTrack(
    attempt: SourceStart,
    options: Parameters<MediaTransportLike['produce']>[0] & { track: MediaTrackLike },
    prepare?: (producer: MediaProducerLike) => Promise<unknown>,
  ): Promise<MediaProducerLike | null> {
    let producer: MediaProducerLike | null = null;
    try {
      // The call may be moving to another media server right now
      await this.mediaInitPromise?.catch(() => undefined);
      if (!attempt.cancelled) {
        const sendTransport = this.requireSendTransport();
        producer = await sendTransport.produce(options);
        await prepare?.(producer);
        if (!attempt.cancelled) {
          if (this.requireSendTransport() !== sendTransport || producer.closed) {
            throw new MeetClientError('MEDIA_UNAVAILABLE', 'The media connection changed while the device was starting');
          }
          return producer;
        }
      }
    } catch (err) {
      this.discardCapture(options.track, producer);
      if (attempt.cancelled) return null;
      throw err;
    }
    this.discardCapture(options.track, producer);
    return null;
  }

  private discardCapture(track: MediaTrackLike, producer: MediaProducerLike | null): void {
    stopTrackQuietly(track);
    if (!producer) return;
    try {
      if (!producer.closed) producer.close();
    } catch {
      // Ignore close errors
    }
    if (this.transport.state === 'connected') {
      void this.transport
        .request('media.closeProducer', { producerId: producer.id })
        .catch(() => undefined);
    }
  }

  private registerLocalProducer(
    source: MediaSource,
    producer: MediaProducerLike,
    track: MediaTrackLike,
    onTrackEnded?: () => void,
  ): void {
    this.producersBySource.set(source, producer);
    producer.on('trackended', () => {
      onTrackEnded?.();
    });
    if (onTrackEnded) {
      track.onended = () => onTrackEnded();
    }
  }

  private async closeLocalSource(source: MediaSource, stopTrack: boolean): Promise<void> {
    const starting = this.startingSources.get(source);
    if (starting) starting.cancelled = true;

    const producer = this.producersBySource.get(source);
    if (producer) {
      this.producersBySource.delete(source);
      this.heldProducerIds.delete(producer.id);
      if (!producer.closed) {
        try {
          producer.close();
        } catch {
          // Ignore close errors
        }
        if (this.transport.state === 'connected') {
          await this.transport
            .request('media.closeProducer', { producerId: producer.id })
            .catch(() => undefined);
        }
      }
    }

    if (stopTrack) {
      const tracks = this.store.getSnapshot().localTracks;
      const track =
        source === 'mic'
          ? tracks.mic
          : source === 'webcam'
            ? tracks.webcam
            : source === 'screen'
              ? tracks.screen
              : tracks.screenAudio;
      if (track) {
        track.onended = null;
        try {
          track.stop();
        } catch {
          // Ignore stop errors
        }
      }
    }
  }

  private requireSendTransport(): MediaTransportLike {
    if (!this.sendTransport || this.sendTransport.closed) {
      throw new MeetClientError(
        'NOT_JOINED',
        'Send transport is not initialized. Join the meeting first.',
      );
    }
    return this.sendTransport;
  }

  private teardownMedia(stopLocalTracks: boolean): void {
    // Invalidate any in-flight initializeMedia() so stale transports are cleanly disposed
    this.mediaEpoch += 1;
    this.mediaInitPromise = null;
    this.pendingInitProducers.clear();

    for (const timer of this.disconnectIceTimers.values()) {
      clearTimeout(timer);
    }
    this.disconnectIceTimers.clear();
    this.inFlightIceRestarts.clear();

    for (const timer of this.viewportDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.viewportDebounceTimers.clear();
    this.desiredViewportSpatialLayer.clear();
    this.lastSentPreferredLayers.clear();
    this.viewportPausedConsumers.clear();
    this.lowDataPausedConsumers.clear();
    this.lastSentConsumerPriority.clear();

    for (const producer of this.producersBySource.values()) {
      if (!producer.closed) {
        try {
          producer.close();
        } catch {
          // Ignore
        }
      }
    }
    this.producersBySource.clear();

    if (stopLocalTracks) {
      for (const starting of this.startingSources.values()) starting.cancelled = true;
      const tracks = this.store.getSnapshot().localTracks;
      for (const track of [tracks.mic, tracks.webcam, tracks.screen, tracks.screenAudio]) {
        if (track) {
          track.onended = null;
          try {
            track.stop();
          } catch {
            // Ignore
          }
        }
      }
    }

    for (const tracked of this.consumersById.values()) {
      if (!tracked.consumer.closed) {
        try {
          tracked.consumer.close();
        } catch {
          // Ignore
        }
      }
    }
    this.consumersById.clear();
    this.consumerIdByProducerId.clear();
    this.pendingConsumeByProducerId.clear();
    this.pendingConsumePeerByProducerId.clear();
    this.abortedConsumeProducers.clear();

    if (this.sendTransport && !this.sendTransport.closed) {
      try {
        this.sendTransport.close();
      } catch {
        // Ignore
      }
    }
    this.sendTransport = null;

    if (this.recvTransport && !this.recvTransport.closed) {
      try {
        this.recvTransport.close();
      } catch {
        // Ignore
      }
    }
    this.recvTransport = null;
    this.device = null;

    if (stopLocalTracks) {
      void Promise.resolve()
        .then(() => this.mediaAdapter.releaseAudioSession?.())
        .catch(() => undefined);
    }
  }

  // --- Media Worker Failover Recovery ---

  private handleWorkerFailover(raw: unknown): Promise<void> {
    // Always recover failoverChain after an error so subsequent failovers still run (H3)
    this.failoverChain = this.failoverChain
      .catch(() => undefined)
      .then(() => this.executeWorkerFailover(raw));
    return this.failoverChain;
  }

  private async executeWorkerFailover(raw: unknown): Promise<void> {
    const payload = (raw && typeof raw === 'object' ? raw : {}) as {
      routerRtpCapabilities?: RtpCapabilities;
      rtpCapabilities?: RtpCapabilities;
      iceServers?: IceServer[];
      producers?: ProducerSummary[];
      mediaUnavailable?: boolean;
    };

    if (payload.mediaUnavailable) {
      this.teardownMedia(false);
      this.store.setState({
        error: {
          code: 'MEDIA_WORKER_UNAVAILABLE',
          message: 'Media worker unavailable during failover',
        },
      });
      this.emitClientEvent('media.workerFailover', payload);
      return;
    }

    const snapBefore = this.store.getSnapshot();
    const savedTracks = { ...snapBefore.localTracks };
    const savedMicMuted = snapBefore.micMuted;
    const isHeld = snapBefore.connectionState === 'held';

    if (Array.isArray(payload.iceServers) && payload.iceServers.length > 0) {
      this.iceServers = [...payload.iceServers];
    }

    // Close old transports/producers/consumers WITHOUT stopping active local tracks
    // and WITHOUT touching chat, participants, or host plugins!
    this.teardownMedia(false);
    this.heldProducerIds.clear();
    this.heldConsumerIds.clear();

    this.store.setState((prev) => ({
      ...prev,
      remoteStreams: {},
      remoteStreamsByPeer: {},
      consumerScores: {},
      audioLevels: {},
      activeSpeakerPeerId: null,
    }));

    const nextCaps = payload.routerRtpCapabilities ?? payload.rtpCapabilities;
    await this.initializeMedia(payload.producers ?? [], nextCaps);

    // Re-produce all active local tracks on the new router
    const sendTransport = this.sendTransport;
    if (sendTransport && !sendTransport.closed) {
      if (savedTracks.mic) {
        const producer = await sendTransport.produce({
          track: savedTracks.mic,
          encodings: DEFAULT_AUDIO_ENCODINGS.map((e) => ({ ...e })),
          codecOptions: this.audioCodecOptions,
          stopTracks: false,
          appData: { source: 'mic' satisfies MediaSource },
        });
        this.registerLocalProducer('mic', producer, savedTracks.mic);
        if (savedMicMuted || isHeld) {
          producer.pause();
          if (isHeld && !savedMicMuted) {
            this.heldProducerIds.add(producer.id);
          }
          await this.transport
            .request('media.pauseProducer', { producerId: producer.id })
            .catch(() => undefined);
        }
      }

      if (savedTracks.webcam) {
        const producer = await sendTransport.produce({
          track: savedTracks.webcam,
          encodings: this.enableSimulcast ? [...this.simulcastEncodings] : undefined,
          codecOptions: this.videoCodecOptions,
          stopTracks: false,
          appData: { source: 'webcam' satisfies MediaSource },
        });
        await applySenderDegradationPreference(producer, 'maintain-framerate');
        await this.networkAdaptation.syncWebcamProducer(producer);
        this.registerLocalProducer('webcam', producer, savedTracks.webcam);
        if (isHeld) {
          producer.pause();
          this.heldProducerIds.add(producer.id);
          await this.transport
            .request('media.pauseProducer', { producerId: producer.id })
            .catch(() => undefined);
        } else if (this.isAudioOnly()) {
          await this.silenceVideoProducer(producer);
        }
      }

      if (savedTracks.screen) {
        const producer = await sendTransport.produce({
          track: savedTracks.screen,
          encodings: [...this.screenShareEncodings],
          codecOptions: this.videoCodecOptions,
          stopTracks: false,
          appData: { source: 'screen' satisfies MediaSource },
        });
        await applySenderDegradationPreference(producer, 'maintain-resolution');
        this.registerLocalProducer('screen', producer, savedTracks.screen, () => {
          void this.stopScreenShare();
        });
        if (isHeld) {
          producer.pause();
          this.heldProducerIds.add(producer.id);
          await this.transport
            .request('media.pauseProducer', { producerId: producer.id })
            .catch(() => undefined);
        } else if (this.isAudioOnly()) {
          await this.silenceVideoProducer(producer);
        }
      }

      if (savedTracks.screenAudio) {
        const producer = await sendTransport.produce({
          track: savedTracks.screenAudio,
          codecOptions: this.audioCodecOptions,
          stopTracks: false,
          appData: { source: 'screen-audio' satisfies MediaSource },
        });
        this.registerLocalProducer('screen-audio', producer, savedTracks.screenAudio);
        if (isHeld) {
          producer.pause();
          this.heldProducerIds.add(producer.id);
          await this.transport
            .request('media.pauseProducer', { producerId: producer.id })
            .catch(() => undefined);
        }
      }
    }

    this.emitClientEvent('media.workerFailover', payload);
  }

  // --- Signaling Transport Reconnect & Session Resume ---

  private async handleTransportStateChange(
    nextState: SignalingConnectionState,
    closeInfo?: SignalingCloseInfo,
  ): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const connState = this.store.getSnapshot().connectionState;

    // The same participant joined from another device: end here instead of waiting forever
    if (
      nextState === 'closed' &&
      closeInfo?.code === SESSION_REPLACED_CLOSE_CODE &&
      connState !== 'ended' &&
      connState !== 'idle' &&
      connState !== 'prejoin'
    ) {
      await this.leave(SESSION_REPLACED_REASON);
      return;
    }

    if (nextState === 'reconnecting') {
      if (connState === 'connected' || connState === 'lobby' || connState === 'held') {
        this.stateBeforeReconnect = connState;
        this.store.setState({ connectionState: 'reconnecting' });
      }
      return;
    }

    if (nextState === 'connected' && connState === 'reconnecting') {
      await this.resumeSessionAfterReconnect();
      return;
    }

    if (nextState === 'disconnected' && connState === 'reconnecting') {
      this.stopHeartbeat();
      this.detachNetworkObserver();
      this.networkAdaptation.reset(false);
      this.clearAllTypingPeers();
      this.teardownMedia(true);
      this.store.setState({
        connectionState: 'ended',
        typingPeers: {},
        error: {
          code: 'RECONNECT_EXHAUSTED',
          message: 'Lost connection to meeting server and reconnect window elapsed',
        },
        endedReason: 'reconnect_exhausted',
      });
    }
  }

  private async resumeSessionAfterReconnect(): Promise<void> {
    if (this.resuming || !this.activeRoomId || !this.activeSessionId || !this.activeToken) {
      return;
    }
    this.resuming = true;
    // Taken before anything new arrives. An earlier catch-up that failed keeps its older start.
    this.chatMissedSince ??= this.newestChatTime();

    try {
      const ecdh =
        this.enableEncryption && hasEnvelopeCrypto() ? await generateEcdhKeyPair() : null;

      const snapshot = await this.transport.request<RoomStateSnapshot>('session.resume', {
        roomId: this.activeRoomId,
        sessionId: this.activeSessionId,
        token: this.activeToken,
        ...(ecdh ? { clientPublicKey: ecdh.publicKeyRaw } : {}),
      });

      await this.setupSessionCrypto(ecdh?.privateKey ?? null, snapshot);
      this.applyRoomSnapshot(snapshot);

      if (snapshot.status === 'lobby') {
        this.store.setState({ connectionState: 'lobby', error: null });
        return;
      }

      // Update ICE servers on existing transports & trigger ICE restart if needed
      const iceServers = this.iceServers.map((s) => ({ ...s })) as RTCIceServer[];
      if (this.sendTransport && !this.sendTransport.closed) {
        await this.sendTransport.updateIceServers?.({ iceServers }).catch(() => undefined);
        if (
          this.sendTransport.connectionState === 'disconnected' ||
          this.sendTransport.connectionState === 'failed'
        ) {
          await this.restartTransportIce(this.sendTransport).catch(() => undefined);
        }
      }
      if (this.recvTransport && !this.recvTransport.closed) {
        await this.recvTransport.updateIceServers?.({ iceServers }).catch(() => undefined);
        if (
          this.recvTransport.connectionState === 'disconnected' ||
          this.recvTransport.connectionState === 'failed'
        ) {
          await this.restartTransportIce(this.recvTransport).catch(() => undefined);
        }
      }

      // If we were in lobby before disconnect and got admitted while offline, initialize media now
      if (!this.sendTransport || !this.recvTransport) {
        await this.initializeMedia(snapshot.producers);
        this.attachNetworkObserver();
      } else if (this.autoConsume) {
        // Reconcile remote producers: remove gone ones, consume newly arrived ones
        const activeProducerIds = new Set(snapshot.producers.map((p) => p.producerId));
        for (const [consumerId, tracked] of [...this.consumersById.entries()]) {
          if (!activeProducerIds.has(tracked.producerId)) {
            this.removeConsumerState(consumerId);
          }
        }
        const myPeerId = snapshot.me.peerId;
        await Promise.all(
          snapshot.producers
            .filter((p) => p.peerId !== myPeerId && !this.consumerIdByProducerId.has(p.producerId))
            .map((p) => this.consumeProducer(p).catch(() => undefined)),
        );
      }

      const restoredState: MeetingConnectionState =
        this.stateBeforeReconnect === 'held' ? 'held' : 'connected';
      this.store.setState({ connectionState: restoredState, error: null });
      this.networkAdaptation.start();
      void this.catchUpOnChat();
      await this.syncVideoAfterReconnect();
    } catch (err) {
      if (this.store.getSnapshot().connectionState === 'ended') {
        // Already ended (left or replaced) while the resume was in flight: keep that reason
        return;
      }
      if (err instanceof MeetProtocolError && err.details?.reason === 'session_replaced') {
        await this.leave(SESSION_REPLACED_REASON);
        return;
      }
      const errorState = this.normalizeError(err);
      this.stopHeartbeat();
      this.detachNetworkObserver();
      this.networkAdaptation.reset(false);
      this.clearAllTypingPeers();
      this.teardownMedia(true);
      this.store.setState({
        connectionState: 'ended',
        typingPeers: {},
        error: errorState,
        endedReason: errorState.code,
      });
    } finally {
      this.resuming = false;
    }
  }

  /** Server time from which this client can have missed messages if its line drops now. */
  private newestChatTime(): number | null {
    const { messages, me } = this.store.getSnapshot();
    const newest = messages[messages.length - 1]?.createdAt ?? 0;
    // Without `me` nobody was let in yet, so there was no chat to miss
    return me ? Math.max(newest, me.joinedAt) : null;
  }

  /** Adds the messages sent while the line was down, and announces them like any other message. */
  private async catchUpOnChat(): Promise<void> {
    const since = this.chatMissedSince;
    if (since === null) return;
    try {
      const missed = await this.chatClient.loadMissedMessages(since);
      if (this.chatMissedSince === since) this.chatMissedSince = null;
      for (const message of missed) this.emitClientEvent('chat.message', message);
    } catch {
      // No history available, or the line dropped again: the next reconnect asks from the same time
    }
  }

  // --- Server Event Dispatch ---

  private async handleServerEvent(event: ServerEventName, data: unknown): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const payload = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;

    switch (event) {
      case 'room.state': {
        const snapshot = data as RoomStateSnapshot;
        if (snapshot && snapshot.roomId && snapshot.me) {
          const prevConnState = this.store.getSnapshot().connectionState;
          this.applyRoomSnapshot(snapshot);
          const iceServers = this.iceServers.map((s) => ({ ...s })) as RTCIceServer[];
          if (
            snapshot.status === 'joined' &&
            (!this.sendTransport || !this.recvTransport || this.mediaInitPromise !== null)
          ) {
            // Admitted from lobby or fresh state sync -> single-flight initialize media & consume existing producers (H2 / MS-07)
            await this.initializeMedia(snapshot.producers ?? []);
            if (
              this.destroyed ||
              !this.sendTransport ||
              !this.recvTransport ||
              this.store.getSnapshot().connectionState === 'ended'
            ) {
              return;
            }
            this.attachNetworkObserver();
            this.networkAdaptation.start();
            if (prevConnState === 'lobby' || this.store.getSnapshot().connectionState === 'lobby') {
              this.store.setState({ connectionState: 'connected' });
            }
          } else {
            await Promise.all([
              this.sendTransport?.updateIceServers?.({ iceServers }).catch(() => undefined),
              this.recvTransport?.updateIceServers?.({ iceServers }).catch(() => undefined),
            ]);
            if (this.autoConsume && snapshot.status === 'joined') {
              const myPeerId = snapshot.me.peerId;
              await Promise.all(
                (snapshot.producers ?? [])
                  .filter(
                    (p) => p.peerId !== myPeerId && !this.consumerIdByProducerId.has(p.producerId),
                  )
                  .map((p) => this.consumeProducer(p).catch(() => undefined)),
              );
            }
          }
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'peer.joined': {
        const peer = this.named(
          (payload.peer ?? payload.participant ?? payload) as ParticipantSnapshot,
        );
        if (peer?.peerId) {
          this.store.setState((prev) => {
            const { [peer.peerId]: _removedLobby, ...lobbyPeers } = prev.lobbyPeers;
            return {
              ...prev,
              participants: { ...prev.participants, [peer.peerId]: peer },
              lobbyPeers,
            };
          });
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'peer.left': {
        const peerId = String(payload.peerId ?? '');
        if (peerId) {
          for (const [producerId, pending] of this.pendingInitProducers.entries()) {
            if (pending.peerId === peerId) {
              this.pendingInitProducers.delete(producerId);
            }
          }
          for (const [producerId, pendingPeerId] of this.pendingConsumePeerByProducerId.entries()) {
            if (pendingPeerId === peerId) {
              this.abortedConsumeProducers.add(producerId);
            }
          }
          for (const [consumerId, tracked] of [...this.consumersById.entries()]) {
            if (tracked.peerId === peerId) {
              this.removeConsumerState(consumerId);
            }
          }
          this.clearTypingPeerTimer(peerId);
          this.store.setState((prev) => {
            const { [peerId]: _removedP, ...participants } = prev.participants;
            const { [peerId]: _removedL, ...lobbyPeers } = prev.lobbyPeers;
            let audioLevels = prev.audioLevels;
            if (Object.prototype.hasOwnProperty.call(prev.audioLevels, peerId)) {
              const { [peerId]: _removedAudio, ...restLevels } = prev.audioLevels;
              audioLevels = restLevels;
            }
            let typingPeers = prev.typingPeers;
            if (Object.prototype.hasOwnProperty.call(prev.typingPeers, peerId)) {
              const { [peerId]: _removedTyping, ...restTyping } = prev.typingPeers;
              typingPeers = restTyping;
            }
            return {
              ...prev,
              participants,
              lobbyPeers,
              activeSpeakerPeerId:
                prev.activeSpeakerPeerId === peerId ? null : prev.activeSpeakerPeerId,
              audioLevels,
              typingPeers,
            };
          });
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'peer.updated': {
        const peer = this.named(
          (payload.peer ?? payload.participant ?? payload) as ParticipantSnapshot,
        );
        if (peer?.peerId) {
          this.store.setState((prev) => ({
            ...prev,
            me: prev.me?.peerId === peer.peerId ? peer : prev.me,
            participants: { ...prev.participants, [peer.peerId]: peer },
          }));
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'lobby.peerWaiting': {
        const peer = this.named(
          (payload.peer ?? payload.participant ?? payload) as ParticipantSnapshot,
        );
        if (peer?.peerId) {
          this.store.setState((prev) => ({
            ...prev,
            lobbyPeers: { ...prev.lobbyPeers, [peer.peerId]: peer },
          }));
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'lobby.peerAdmitted': {
        const myPeerId = this.store.getSnapshot().me?.peerId;
        const admittedPeerId =
          (payload.peerId as string | undefined) ??
          (payload.snapshot as RoomStateSnapshot | undefined)?.peerId;
        if (
          this.store.getSnapshot().connectionState === 'lobby' &&
          (!admittedPeerId || admittedPeerId === myPeerId)
        ) {
          const snapshot = (payload.snapshot ??
            (payload.roomId ? payload : null)) as RoomStateSnapshot | null;
          if (snapshot?.roomId && snapshot.me) {
            this.applyRoomSnapshot(snapshot);
            await this.initializeMedia(snapshot.producers ?? []);
          } else {
            await this.initializeMedia([]);
          }
          if (
            this.destroyed ||
            !this.sendTransport ||
            !this.recvTransport ||
            this.store.getSnapshot().connectionState === 'ended'
          ) {
            return;
          }
          this.attachNetworkObserver();
          this.networkAdaptation.start();
          if (this.store.getSnapshot().connectionState === 'lobby') {
            this.store.setState({ connectionState: 'connected' });
          }
        } else if (admittedPeerId) {
          const admitted = payload.participant as ParticipantSnapshot | undefined;
          const participant = admitted && this.named(admitted);
          this.store.setState((prev) => {
            const { [admittedPeerId]: _removed, ...lobbyPeers } = prev.lobbyPeers;
            return {
              ...prev,
              lobbyPeers,
              ...(participant
                ? { participants: { ...prev.participants, [participant.peerId]: participant } }
                : {}),
            };
          });
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'lobby.peerLeft': {
        const leftPeerId = String(payload.peerId ?? '');
        this.store.setState((prev) => {
          if (!(leftPeerId in prev.lobbyPeers)) return prev;
          const { [leftPeerId]: _left, ...lobbyPeers } = prev.lobbyPeers;
          return { ...prev, lobbyPeers };
        });
        this.emitClientEvent(event, data);
        return;
      }

      case 'lobby.peerRejected': {
        const myPeerId = this.store.getSnapshot().me?.peerId;
        const rejectedPeerId = payload.peerId as string | undefined;
        if (
          this.store.getSnapshot().connectionState === 'lobby' &&
          (!rejectedPeerId || rejectedPeerId === myPeerId)
        ) {
          await this.leave(String(payload.reason ?? 'lobby_rejected'));
        } else if (rejectedPeerId) {
          this.store.setState((prev) => {
            const { [rejectedPeerId]: _removed, ...lobbyPeers } = prev.lobbyPeers;
            return { ...prev, lobbyPeers };
          });
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'room.lockChanged': {
        this.store.setState({ locked: Boolean(payload.locked) });
        this.emitClientEvent(event, data);
        return;
      }

      case 'room.closed': {
        this.emitClientEvent(event, data);
        await this.leave(String(payload.reason ?? 'room_closed'));
        return;
      }

      case 'media.newProducer': {
        const summary = payload as unknown as ProducerSummary;
        const myPeerId = this.store.getSnapshot().me?.peerId;
        if (this.autoConsume && summary?.producerId && summary.peerId !== myPeerId) {
          if (
            this.mediaInitPromise !== null ||
            !this.recvTransport ||
            this.recvTransport.closed ||
            !this.device
          ) {
            this.pendingInitProducers.set(summary.producerId, summary);
            if (this.mediaInitPromise) {
              await this.mediaInitPromise.catch(() => undefined);
              await this.flushPendingProducers();
            }
          } else {
            await this.consumeProducer(summary).catch(() => undefined);
          }
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.producerClosed': {
        const producerId = String(payload.producerId ?? '');
        if (producerId) {
          this.pendingInitProducers.delete(producerId);
        }
        if (producerId && this.pendingConsumeByProducerId.has(producerId)) {
          this.abortedConsumeProducers.add(producerId);
        }
        const consumerId = this.consumerIdByProducerId.get(producerId);
        if (consumerId) {
          this.removeConsumerState(consumerId);
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.producerPaused': {
        const producerId = String(payload.producerId ?? '');
        const pending = this.pendingInitProducers.get(producerId);
        if (pending) {
          this.pendingInitProducers.set(producerId, { ...pending, paused: true });
        }
        const consumerId = this.consumerIdByProducerId.get(producerId);
        if (consumerId) {
          this.patchRemoteStream(consumerId, { producerPaused: true });
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.producerResumed': {
        const producerId = String(payload.producerId ?? '');
        const pending = this.pendingInitProducers.get(producerId);
        if (pending) {
          this.pendingInitProducers.set(producerId, { ...pending, paused: false });
        }
        const consumerId = this.consumerIdByProducerId.get(producerId);
        if (consumerId) {
          this.patchRemoteStream(consumerId, { producerPaused: false });
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.producerScore': {
        const numericScore = extractProducerNumericScore(payload);
        if (numericScore !== null) {
          this.networkAdaptation.recordProducerScore(numericScore);
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.consumerClosed': {
        const consumerId = String(payload.consumerId ?? '');
        if (consumerId) {
          this.removeConsumerState(consumerId);
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.consumerPaused': {
        const consumerId = String(payload.consumerId ?? '');
        const tracked = this.consumersById.get(consumerId);
        if (tracked && !tracked.consumer.closed) {
          tracked.consumer.pause();
          this.patchRemoteStream(consumerId, { paused: true });
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.consumerResumed': {
        const consumerId = String(payload.consumerId ?? '');
        const tracked = this.consumersById.get(consumerId);
        if (tracked && !tracked.consumer.closed) {
          tracked.consumer.resume();
          this.patchRemoteStream(consumerId, { paused: false });
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.consumerLayersChanged': {
        const consumerId = String(payload.consumerId ?? '');
        if (consumerId && typeof payload.spatialLayer === 'number') {
          this.patchRemoteStream(consumerId, {
            currentLayers: {
              spatialLayer: payload.spatialLayer,
              ...(typeof payload.temporalLayer === 'number'
                ? { temporalLayer: payload.temporalLayer }
                : {}),
            },
          });
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.consumerScore': {
        const consumerId = String(payload.consumerId ?? '');
        if (consumerId) {
          const tracked = this.consumersById.get(consumerId);
          const scoreObj =
            payload.score && typeof payload.score === 'object'
              ? (payload.score as Record<string, unknown>)
              : payload;
          const numericScore =
            typeof scoreObj.score === 'number'
              ? scoreObj.score
              : typeof payload.score === 'number'
                ? payload.score
                : 0;
          const nextPeerId = tracked?.peerId ?? (payload.peerId as string | undefined);
          const nextProducerScore =
            typeof scoreObj.producerScore === 'number' ? scoreObj.producerScore : undefined;
          const nextProducerScores = Array.isArray(scoreObj.producerScores)
            ? (scoreObj.producerScores as number[])
            : undefined;

          this.store.setState((prev) => {
            const existing = prev.consumerScores[consumerId];
            if (
              existing &&
              existing.score === numericScore &&
              existing.peerId === nextPeerId &&
              existing.producerScore === nextProducerScore &&
              existing.producerScores === undefined &&
              nextProducerScores === undefined
            ) {
              return prev;
            }
            return {
              ...prev,
              consumerScores: {
                ...prev.consumerScores,
                [consumerId]: {
                  consumerId,
                  peerId: nextPeerId,
                  score: numericScore,
                  ...(nextProducerScore !== undefined ? { producerScore: nextProducerScore } : {}),
                  ...(nextProducerScores !== undefined
                    ? { producerScores: nextProducerScores }
                    : {}),
                },
              },
            };
          });
          this.networkAdaptation.recordConsumerScore(consumerId, numericScore);
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.activeSpeaker': {
        const peerId = (payload.peerId as string | null | undefined) ?? null;
        const hasLevelsField =
          'levels' in payload &&
          payload.levels !== null &&
          typeof payload.levels === 'object' &&
          !Array.isArray(payload.levels);

        this.store.setState((prev) => {
          let nextLevels = prev.audioLevels;
          if (hasLevelsField) {
            const rawLevels = payload.levels as Record<string, unknown>;
            const parsedLevels: Record<string, number> = {};
            for (const key in rawLevels) {
              if (Object.prototype.hasOwnProperty.call(rawLevels, key)) {
                const val = rawLevels[key];
                if (typeof val === 'number' && Number.isFinite(val)) {
                  parsedLevels[key] = Math.max(0, Math.min(1, val));
                }
              }
            }
            nextLevels = areAudioLevelsEqual(prev.audioLevels, parsedLevels)
              ? prev.audioLevels
              : parsedLevels;
          } else if (peerId === null && Object.keys(prev.audioLevels).length > 0) {
            nextLevels = {};
          }

          if (prev.activeSpeakerPeerId === peerId && nextLevels === prev.audioLevels) {
            return prev;
          }

          return {
            ...prev,
            activeSpeakerPeerId: peerId,
            audioLevels: nextLevels,
          };
        });
        this.emitClientEvent(event, data);
        return;
      }

      case 'media.workerFailover': {
        await this.handleWorkerFailover(payload);
        return;
      }

      case 'moderator.muted': {
        const producer = this.producersBySource.get('mic');
        if (producer && !producer.closed) {
          producer.pause();
          if (producer.track) {
            producer.track.enabled = false;
          }
        }
        this.store.setState({ micMuted: true });
        this.emitClientEvent(event, data);
        return;
      }

      case 'moderator.videoStopped': {
        await this.disableCam();
        this.emitClientEvent(event, data);
        return;
      }

      case 'moderator.kicked': {
        this.emitClientEvent(event, data);
        await this.leave(String(payload.reason ?? 'kicked'));
        return;
      }

      case 'chat.message': {
        try {
          const decoded = await this.chatClient.handleIncomingEvent(data);
          if (decoded) {
            this.clearTypingPeer(decoded.senderPeerId);
            this.emitClientEvent(event, decoded);
          }
        } catch (err) {
          this.store.setState({ error: this.normalizeError(err, 'DECRYPTION_FAILED') });
        }
        return;
      }

      case 'chat.typing': {
        const peerId = typeof payload.peerId === 'string' ? payload.peerId : '';
        const isTyping = Boolean(payload.isTyping);
        const myPeerId = this.store.getSnapshot().me?.peerId;
        if (peerId && peerId !== myPeerId) {
          if (isTyping) {
            const displayName =
              this.store.getSnapshot().participants[peerId]?.displayName ??
              (typeof payload.displayName === 'string' && payload.displayName
                ? payload.displayName
                : peerId);
            const updatedAt =
              typeof payload.timestamp === 'number' && Number.isFinite(payload.timestamp)
                ? payload.timestamp
                : Date.now();
            this.setTypingPeer(peerId, displayName, updatedAt);
          } else {
            this.clearTypingPeer(peerId);
          }
        }
        this.emitClientEvent(event, data);
        return;
      }

      case 'plugin.message': {
        try {
          await this.handleIncomingPluginMessage(payload);
        } catch (err) {
          this.store.setState({ error: this.normalizeError(err, 'DECRYPTION_FAILED') });
        }
        return;
      }

      case 'recording.consentRequired': {
        const consent = payload.consent as RecordingConsentState | undefined;
        const recordingId = (payload.recordingId as string | undefined) ?? consent?.recordingId;
        this.store.setState((prev) => ({
          ...prev,
          recording: {
            ...prev.recording,
            status: 'consent_pending',
            recordingId: recordingId ?? prev.recording.recordingId,
            consent: consent ?? prev.recording.consent,
          },
        }));
        this.emitClientEvent(event, data);
        return;
      }

      case 'recording.statusChanged': {
        const consent = payload.consent as RecordingConsentState | undefined;
        this.store.setState((prev) => ({
          ...prev,
          recording: {
            // Another person's answer, while this one was asked too and hasn't answered
            status:
              payload.status === 'recording' &&
              prev.recording.status === 'consent_pending' &&
              consent?.required &&
              consent.recordingId === prev.recording.recordingId &&
              !consent.responses[prev.me?.peerId ?? '']
                ? 'consent_pending'
                : ((payload.status as RecordingStatus | undefined) ?? prev.recording.status),
            recordingId: (payload.recordingId as string | undefined) ?? prev.recording.recordingId,
            consent:
              'consent' in payload
                ? (payload.consent as RecordingConsentState | undefined)
                : prev.recording.consent,
            stopReason: payload.stopReason as RecordingStopReason | undefined,
            failReason: (payload.failReason ?? payload.error) as string | undefined,
            // Once the server records a room it keeps doing so, whatever happens to one recording
            ...(payload.automatic === true || prev.recording.automatic ? { automatic: true } : {}),
          },
        }));
        this.emitClientEvent(event, data);
        return;
      }

      case 'transcription.ready': {
        this.emitClientEvent(event, data);
        return;
      }
    }
  }

  private async handleIncomingPluginMessage(raw: Record<string, unknown>): Promise<void> {
    let pluginId = typeof raw.pluginId === 'string' ? raw.pluginId : '';
    let topic = typeof raw.topic === 'string' ? raw.topic : '';
    let payload: unknown = raw.payload;
    let encrypted = false;

    if ('envelope' in raw && raw.envelope !== undefined) {
      const parsedEnv = EncryptedEnvelopeSchema.safeParse(raw.envelope);
      if (!parsedEnv.success) {
        return;
      }
      const cryptoCtx = this.getCryptoContext();
      if (!cryptoCtx) {
        throw new MeetClientError(
          'ENCRYPTION_KEY_MISSING',
          'Received encrypted plugin message without an active session key',
        );
      }
      const envelope: EncryptedEnvelope = parsedEnv.data;
      const decrypted = await decryptEnvelope<unknown>({
        key: cryptoCtx.key,
        envelope,
        expectedAad: envelope.aad !== undefined ? (this.activeRoomId ?? cryptoCtx.roomId) : undefined,
      });
      encrypted = true;

      if (!pluginId && decrypted && typeof decrypted === 'object') {
        const obj = decrypted as Record<string, unknown>;
        pluginId = typeof obj.pluginId === 'string' ? obj.pluginId : pluginId;
        topic = typeof obj.topic === 'string' ? obj.topic : topic;
        payload = 'payload' in obj ? obj.payload : decrypted;
      } else if (
        decrypted &&
        typeof decrypted === 'object' &&
        'pluginId' in decrypted &&
        'topic' in decrypted &&
        'payload' in decrypted &&
        (decrypted as Record<string, unknown>).pluginId === pluginId &&
        (decrypted as Record<string, unknown>).topic === topic
      ) {
        payload = (decrypted as Record<string, unknown>).payload;
      } else {
        payload = decrypted;
      }
    }

    if (!pluginId || !topic) {
      return;
    }

    const eventObj: PluginMessageEvent = {
      pluginId,
      topic,
      payload,
      senderPeerId: String(raw.senderPeerId ?? ''),
      senderParticipantId:
        typeof raw.senderParticipantId === 'string' ? raw.senderParticipantId : undefined,
      senderDisplayName:
        typeof raw.senderDisplayName === 'string' ? raw.senderDisplayName : undefined,
      sentAt: typeof raw.sentAt === 'number' ? raw.sentAt : Date.now(),
      encrypted,
    };

    for (const sub of [...this.pluginSubscriptions]) {
      if (sub.pluginId === pluginId && (sub.topic === topic || sub.topic === '*')) {
        try {
          sub.handler(eventObj);
        } catch {
          // Isolate plugin message handler errors
        }
      }
    }
    this.emitClientEvent('plugin.message', eventObj);
  }

  private computeEffectiveLayersForConsumer(
    consumerId: string,
    desiredSpatialLayer: number,
  ): { spatialLayer: number; temporalLayer?: number } {
    const tracked = this.consumersById.get(consumerId);
    if (tracked && tracked.source === 'screen') {
      return { spatialLayer: desiredSpatialLayer };
    }
    const cap = getDownlinkLayerCap(this.networkAdaptation.getSnapshot().level);
    const spatialLayer = Math.min(desiredSpatialLayer, cap.maxSpatialLayer);
    return {
      spatialLayer,
      ...(cap.maxTemporalLayer !== undefined ? { temporalLayer: cap.maxTemporalLayer } : {}),
    };
  }

  private sendPreferredLayersIfChanged(
    consumerId: string,
    spatialLayer: number,
    temporalLayer?: number,
    force = false,
  ): void {
    const prev = this.lastSentPreferredLayers.get(consumerId);
    if (
      !force &&
      prev &&
      prev.spatialLayer === spatialLayer &&
      prev.temporalLayer === temporalLayer
    ) {
      return;
    }
    this.lastSentPreferredLayers.set(consumerId, {
      spatialLayer,
      ...(temporalLayer !== undefined ? { temporalLayer } : {}),
    });
    void this.transport
      .request('media.setConsumerPreferredLayers', {
        consumerId,
        spatialLayer,
        ...(temporalLayer !== undefined ? { temporalLayer } : {}),
      })
      .catch(() => {
        this.lastSentPreferredLayers.delete(consumerId);
      });
  }

  private applyDownlinkAdaptationLayers(_level: NetworkQualityLevel): void {
    if (this.destroyed || this.transport.state !== 'connected') {
      return;
    }
    if (this.store.getSnapshot().connectionState === 'held') {
      return;
    }

    for (const tracked of this.consumersById.values()) {
      if (
        tracked.kind !== 'video' ||
        tracked.source === 'screen' ||
        tracked.consumer.closed ||
        this.viewportPausedConsumers.has(tracked.consumer.id) ||
        this.lowDataPausedConsumers.has(tracked.consumer.id)
      ) {
        continue;
      }
      const desired = this.desiredViewportSpatialLayer.get(tracked.consumer.id) ?? 2;
      const effective = this.computeEffectiveLayersForConsumer(tracked.consumer.id, desired);
      this.sendPreferredLayersIfChanged(
        tracked.consumer.id,
        effective.spatialLayer,
        effective.temporalLayer,
      );
    }
  }

  private setTypingPeer(peerId: string, displayName: string, updatedAt: number): void {
    this.clearTypingPeerTimer(peerId);

    const timer = setTimeout(() => {
      this.typingExpiryTimers.delete(peerId);
      this.clearTypingPeer(peerId);
    }, this.typingPeerExpiryMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref?: () => void }).unref!();
    }
    this.typingExpiryTimers.set(peerId, timer);

    this.store.setState((prev) => {
      const existing = prev.typingPeers[peerId];
      if (existing && existing.displayName === displayName && existing.updatedAt === updatedAt) {
        return prev;
      }
      return {
        ...prev,
        typingPeers: {
          ...prev.typingPeers,
          [peerId]: { peerId, displayName, updatedAt },
        },
      };
    });
  }

  private clearTypingPeerTimer(peerId: string): void {
    const existing = this.typingExpiryTimers.get(peerId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.typingExpiryTimers.delete(peerId);
    }
  }

  private clearTypingPeer(peerId: string): void {
    this.clearTypingPeerTimer(peerId);
    this.store.setState((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev.typingPeers, peerId)) {
        return prev;
      }
      const { [peerId]: _removed, ...rest } = prev.typingPeers;
      return {
        ...prev,
        typingPeers: rest,
      };
    });
  }

  private clearAllTypingPeers(): void {
    for (const timer of this.typingExpiryTimers.values()) {
      clearTimeout(timer);
    }
    this.typingExpiryTimers.clear();
  }

  private attachNetworkObserver(): void {
    this.detachNetworkObserver();
    if (!this.mediaAdapter.observeNetworkChange) {
      return;
    }
    this.unsubNetworkChange = this.mediaAdapter.observeNetworkChange(() => {
      const state = this.store.getSnapshot().connectionState;
      if (state === 'connected' || state === 'held') {
        void this.restartIce('both').catch(() => undefined);
      }
    });
  }

  private detachNetworkObserver(): void {
    this.unsubNetworkChange?.();
    this.unsubNetworkChange = null;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      const state = this.store.getSnapshot().connectionState;
      if (
        this.transport.state === 'connected' &&
        (state === 'connected' || state === 'lobby' || state === 'held')
      ) {
        void this.transport.request('session.heartbeat', {}, 5_000).catch(() => undefined);
      }
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private normalizeError(
    err: unknown,
    fallbackCode = 'INTERNAL_ERROR',
  ): { code: string; message: string; details?: Record<string, unknown> } {
    if (err instanceof MeetProtocolError) {
      return {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      };
    }
    if (err instanceof Error) {
      const maybeCode = (err as { code?: unknown }).code;
      return {
        code: typeof maybeCode === 'string' ? maybeCode : fallbackCode,
        message: err.message,
      };
    }
    return { code: fallbackCode, message: String(err) };
  }
}
