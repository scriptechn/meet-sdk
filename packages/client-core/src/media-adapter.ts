import {
  Device,
  type types as MediasoupTypes,
} from 'mediasoup-client';
import { MeetClientError } from './errors.js';

export type BuiltinHandlerName = MediasoupTypes.BuiltinHandlerName;
export type DeviceOptions = MediasoupTypes.DeviceOptions;
export type RtpCapabilities = MediasoupTypes.RtpCapabilities;
export type RtpParameters = MediasoupTypes.RtpParameters;
export type RtpEncodingParameters = MediasoupTypes.RtpEncodingParameters;
export type DtlsParameters = MediasoupTypes.DtlsParameters;
export type IceParameters = MediasoupTypes.IceParameters;
export type IceCandidate = MediasoupTypes.IceCandidate;
export type TransportConnectionState = MediasoupTypes.ConnectionState;
export type TransportOptions = MediasoupTypes.TransportOptions;
export type ProducerOptions = MediasoupTypes.ProducerOptions;
export type ProducerCodecOptions = MediasoupTypes.ProducerCodecOptions;
export type ConsumerOptions = MediasoupTypes.ConsumerOptions;

/**
 * Portable MediaStreamTrack shape satisfied by Web DOM, react-native-webrtc,
 * @scriptechn/react-native-nitro-webrtc, and fake test tracks.
 */
export interface MediaTrackLike {
  readonly id: string;
  readonly kind: string;
  readonly label?: string;
  enabled: boolean;
  contentHint?: string;
  readonly readyState?: string;
  // `any`: each platform passes an event type of its own
  onended?: ((ev: any) => void) | null;
  stop(): void;
}

/**
 * Portable MediaStream shape satisfied by Web DOM, react-native-webrtc,
 * @scriptechn/react-native-nitro-webrtc, and mock test streams.
 */
export interface MediaStreamLike {
  readonly id: string;
  getTracks(): MediaTrackLike[];
  getAudioTracks(): MediaTrackLike[];
  getVideoTracks(): MediaTrackLike[];
  addTrack?(track: MediaTrackLike): void;
  removeTrack?(track: MediaTrackLike): void;
}

export interface MediaDeviceInfoLike {
  readonly deviceId: string;
  readonly kind: 'audioinput' | 'audiooutput' | 'videoinput' | string;
  readonly label: string;
  readonly groupId?: string;
}

export type RtcStatsReportLike =
  | RTCStatsReport
  | ReadonlyMap<string, Record<string, unknown>>
  | Iterable<readonly [string, Record<string, unknown>]>;

export interface RtpSenderEncodingLike {
  rid?: string;
  active?: boolean;
  maxBitrate?: number;
  maxFramerate?: number;
  scaleResolutionDownBy?: number;
  scalabilityMode?: string;
  networkPriority?: 'very-low' | 'low' | 'medium' | 'high';
  priority?: 'very-low' | 'low' | 'medium' | 'high';
  [key: string]: unknown;
}

export interface RtpSenderParametersLike {
  encodings?: RtpSenderEncodingLike[];
  degradationPreference?: 'maintain-framerate' | 'maintain-resolution' | 'balanced';
  [key: string]: unknown;
}

export interface RtpSenderLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getParameters?(): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setParameters?(params: any): Promise<void>;
}

export interface MediaProducerLike {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readonly closed: boolean;
  readonly paused: boolean;
  readonly track: MediaTrackLike | null;
  readonly rtpSender?: RtpSenderLike;
  readonly rtpParameters?: { readonly encodings?: ReadonlyArray<{ readonly ssrc?: number }> };
  readonly appData: Record<string, unknown>;
  pause(): void;
  resume(): void;
  close(): void;
  getStats?(): Promise<RtcStatsReportLike>;
  replaceTrack?(params: { track: MediaTrackLike | null }): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeAllListeners?(event?: string): unknown;
}

export interface MediaConsumerLike {
  readonly id: string;
  readonly producerId: string;
  readonly kind: 'audio' | 'video';
  readonly closed: boolean;
  readonly paused: boolean;
  readonly track: MediaTrackLike;
  readonly appData: Record<string, unknown>;
  readonly rtpParameters?: { readonly encodings?: ReadonlyArray<{ readonly ssrc?: number }> };
  pause(): void;
  resume(): void;
  close(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeAllListeners?(event?: string): unknown;
}

export interface MediaTransportLike {
  readonly id: string;
  readonly closed: boolean;
  readonly direction: 'send' | 'recv';
  readonly connectionState: TransportConnectionState;
  close(): void;
  getStats?(): Promise<RtcStatsReportLike>;
  restartIce(params: { iceParameters: IceParameters }): Promise<void>;
  updateIceServers?(params?: { iceServers?: RTCIceServer[] }): Promise<void>;
  produce(options?: Record<string, unknown>): Promise<MediaProducerLike>;
  consume(options: Record<string, unknown>): Promise<MediaConsumerLike>;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeAllListeners?(event?: string): unknown;
}

export interface MediaDeviceLike {
  readonly loaded: boolean;
  readonly handlerName: string;
  readonly rtpCapabilities: RtpCapabilities;
  load(params: { routerRtpCapabilities: RtpCapabilities; preferLocalCodecsOrder?: boolean }): Promise<void>;
  canProduce(kind: 'audio' | 'video'): boolean;
  createSendTransport(options: TransportOptions): MediaTransportLike;
  createRecvTransport(options: TransportOptions): MediaTransportLike;
}

/**
 * Platform media abstraction shared across Web and React Native
 * (supports both `@scriptechn/react-native-nitro-webrtc` with `handlerName: 'Chrome111'`
 * AND fallback `react-native-webrtc`).
 */
export interface MediaEngineAdapter {
  /** Creates a mediasoup-client Device (may pass custom `handlerName` e.g. `'Chrome111'`). */
  createDevice(options?: DeviceOptions): Device | MediaDeviceLike | Promise<Device | MediaDeviceLike>;

  /** Captures local microphone and/or camera tracks. */
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStreamLike>;

  /** Asks for permission to use the devices, without turning them on. */
  requestPermissions?(devices: { readonly audio?: boolean; readonly video?: boolean }): Promise<void>;

  /** Captures screen-share stream (optional on platforms without screen capture). */
  getDisplayMedia?(constraints?: MediaStreamConstraints | Record<string, unknown>): Promise<MediaStreamLike>;

  /** Lists available audio/video input & output devices. */
  enumerateDevices?(): Promise<MediaDeviceInfoLike[]>;

  /** Wraps one or more platform tracks in a MediaStream (cached once per track/peer). */
  createMediaStream(tracks: MediaTrackLike[]): MediaStreamLike;

  /**
   * Observes OS network interface transitions (e.g., Wi-Fi <-> 5G).
   * Returns an unsubscribe function.
   */
  observeNetworkChange?(onChange: () => void): () => void;

  /**
   * Enables or disables native noise suppression (e.g., DeepFilterNet3 on React Native).
   */
  setNoiseSuppression?(enabled: boolean): Promise<void>;

  /**
   * The call is over and its tracks are stopped: take the device out of call mode, so other apps
   * get their sound back. The next `getUserMedia` may enter it again.
   */
  releaseAudioSession?(): void | Promise<void>;
}

/**
 * Default lazy MediaEngineAdapter that resolves standard WebRTC globals (`navigator.mediaDevices`,
 * `MediaStream`) only at call time so importing `@scriptechn/meet-client-core` stays safe in
 * Node, Bun, React Native, and SSR environments.
 */
export function createDefaultMediaEngineAdapter(deviceOptions?: DeviceOptions): MediaEngineAdapter {
  return {
    createDevice(overrideOptions?: DeviceOptions): Device {
      const merged = overrideOptions ?? deviceOptions;
      return new Device(merged);
    },

    async getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStreamLike> {
      const mediaDevices = (globalThis as { navigator?: { mediaDevices?: MediaDevices } })
        .navigator?.mediaDevices;
      if (!mediaDevices?.getUserMedia) {
        throw new MeetClientError('MEDIA_UNAVAILABLE', 'getUserMedia is not available in this runtime. Provide a custom MediaEngineAdapter.');
      }
      return (await mediaDevices.getUserMedia(constraints)) as unknown as MediaStreamLike;
    },

    async getDisplayMedia(constraints?: MediaStreamConstraints | Record<string, unknown>): Promise<MediaStreamLike> {
      const mediaDevices = (globalThis as { navigator?: { mediaDevices?: MediaDevices } })
        .navigator?.mediaDevices;
      if (!mediaDevices?.getDisplayMedia) {
        throw new MeetClientError('SCREEN_SHARE_UNSUPPORTED', 'getDisplayMedia is not available in this runtime.');
      }
      return (await mediaDevices.getDisplayMedia(
        constraints as DisplayMediaStreamOptions | undefined,
      )) as unknown as MediaStreamLike;
    },

    async enumerateDevices(): Promise<MediaDeviceInfoLike[]> {
      const mediaDevices = (globalThis as { navigator?: { mediaDevices?: MediaDevices } })
        .navigator?.mediaDevices;
      if (!mediaDevices?.enumerateDevices) {
        return [];
      }
      return (await mediaDevices.enumerateDevices()) as unknown as MediaDeviceInfoLike[];
    },

    createMediaStream(tracks: MediaTrackLike[]): MediaStreamLike {
      const MediaStreamCtor = (globalThis as { MediaStream?: new (tracks?: MediaStreamTrack[]) => MediaStream })
        .MediaStream;
      if (MediaStreamCtor) {
        return new MediaStreamCtor(tracks as unknown as MediaStreamTrack[]) as unknown as MediaStreamLike;
      }
      // Portable fallback for non-DOM environments (Node/Bun tests without MediaStream global)
      const list = [...tracks];
      return {
        id: `stream_${Math.random().toString(36).slice(2, 10)}`,
        getTracks: () => [...list],
        getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
        getVideoTracks: () => list.filter((t) => t.kind === 'video'),
        addTrack: (t: MediaTrackLike) => {
          list.push(t);
        },
        removeTrack: (t: MediaTrackLike) => {
          const idx = list.indexOf(t);
          if (idx >= 0) list.splice(idx, 1);
        },
      };
    },
  };
}
