import {
  createDefaultMediaEngineAdapter,
  type BuiltinHandlerName,
  type DeviceOptions,
  type MediaDeviceInfoLike,
  type MediaDeviceLike,
  type MediaEngineAdapter,
  type MediaStreamLike,
  type MediaTrackLike,
} from '@scriptechn/meet-client-core';
import { loadOptionalModule } from '../rn-primitives.js';
import {
  DEFAULT_CAPTURE_TIMEOUT_MS,
  createNetInfoObserver,
  createPortableMediaStream,
  withCaptureWatchdog,
  type MediaDevicesLike,
  type NetInfoLike,
} from './shared.js';

/**
 * Structural contract for community `react-native-webrtc` module.
 */
export interface RNWebRTCModuleLike {
  registerGlobals?(): void;
  readonly mediaDevices?: MediaDevicesLike;
  readonly MediaStream?: new (tracks?: MediaTrackLike[]) => MediaStreamLike;
}

export interface FallbackRNWebRTCAdapterOptions {
  /**
   * mediasoup-client handler name for `react-native-webrtc`. Defaults to `'ReactNative106'`.
   */
  readonly handlerName?: BuiltinHandlerName;
  /** Additional default options merged into `mediasoup-client` `Device` creation. */
  readonly deviceOptions?: DeviceOptions;
  /** Injectable Device factory (defaults to real `mediasoup-client` `Device`). */
  readonly createDevice?: (
    options: DeviceOptions,
  ) => MediaDeviceLike | Promise<MediaDeviceLike>;
  /** Injectable `react-native-webrtc` module. */
  readonly rnWebRTC?: RNWebRTCModuleLike;
  /** Direct `registerGlobals` override. */
  readonly registerGlobals?: () => void;
  /** Injectable `mediaDevices` override. */
  readonly mediaDevices?: MediaDevicesLike;
  /** Injectable `MediaStream` constructor override. */
  readonly MediaStream?: new (tracks?: MediaTrackLike[]) => MediaStreamLike;
  /** Injectable `@react-native-community/netinfo` instance for proactive Wi-Fi <-> 5G ICE restarts. */
  readonly netInfo?: NetInfoLike;
  /** Debounce window (ms) for coalescing OS interface flaps (default: 150ms). */
  readonly networkChangeDebounceMs?: number;
  /** Custom network change observer (takes precedence over `netInfo`). */
  readonly observeNetworkChange?: (onChange: () => void) => () => void;
  /** Watchdog timeout in ms for `getUserMedia` / `getDisplayMedia` (default: 10_000ms). */
  readonly captureTimeoutMs?: number;
  /** Optional custom noise suppression callback (fallback adapter otherwise safely no-ops). */
  readonly onNoiseSuppressionChange?: (enabled: boolean) => void | Promise<void>;
}

export interface FallbackRNWebRTCMediaAdapter extends MediaEngineAdapter {
  readonly engine: 'react-native-webrtc';
  readonly handlerName: BuiltinHandlerName;
  readonly captureTimeoutMs: number;
  isGlobalsRegistered(): boolean;
}

let sharedRNWebRTCGlobalsRegistered = false;

/**
 * Escape-hatch `MediaEngineAdapter` powered by community `react-native-webrtc`
 * (`handlerName: 'ReactNative106'`).
 *
 * Lets any host app blocked on SwiftPM / CocoaPods adopt `@scriptechn/meet-react-native`
 * on day 1 and migrate to `createNitroWebRTCMediaAdapter()` later with a single line change.
 */
export function createFallbackRNWebRTCMediaAdapter(
  options: FallbackRNWebRTCAdapterOptions = {},
): FallbackRNWebRTCMediaAdapter {
  const handlerName: BuiltinHandlerName = options.handlerName ?? 'ReactNative106';
  const captureTimeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  const networkChangeDebounceMs = options.networkChangeDebounceMs ?? 150;

  let adapterGlobalsRegistered = false;

  const ensureGlobalsRegistered = (): void => {
    if (adapterGlobalsRegistered) {
      return;
    }

    if (options.registerGlobals) {
      options.registerGlobals();
      adapterGlobalsRegistered = true;
      return;
    }

    if (options.rnWebRTC?.registerGlobals) {
      options.rnWebRTC.registerGlobals();
      adapterGlobalsRegistered = true;
      return;
    }

    if (sharedRNWebRTCGlobalsRegistered) {
      adapterGlobalsRegistered = true;
      return;
    }

    const peerModule = loadOptionalModule<RNWebRTCModuleLike>('react-native-webrtc');
    if (peerModule?.registerGlobals) {
      peerModule.registerGlobals();
      sharedRNWebRTCGlobalsRegistered = true;
      adapterGlobalsRegistered = true;
    }
  };

  const resolveMediaDevices = (): MediaDevicesLike => {
    ensureGlobalsRegistered();

    if (options.mediaDevices) {
      return options.mediaDevices;
    }
    if (options.rnWebRTC?.mediaDevices) {
      return options.rnWebRTC.mediaDevices;
    }

    const peerModule = loadOptionalModule<RNWebRTCModuleLike>('react-native-webrtc');
    if (peerModule?.mediaDevices) {
      return peerModule.mediaDevices;
    }

    const globalMediaDevices = (
      globalThis as unknown as { navigator?: { mediaDevices?: MediaDevicesLike } }
    ).navigator?.mediaDevices;
    if (globalMediaDevices?.getUserMedia) {
      return globalMediaDevices;
    }

    throw new Error(
      'react-native-webrtc mediaDevices is unavailable. Ensure react-native-webrtc is installed or inject `mediaDevices`.',
    );
  };

  const resolveStreamCtor = (): (new (tracks?: MediaTrackLike[]) => MediaStreamLike) | undefined => {
    if (options.MediaStream) {
      return options.MediaStream;
    }
    if (options.rnWebRTC?.MediaStream) {
      return options.rnWebRTC.MediaStream;
    }
    const peerModule = loadOptionalModule<RNWebRTCModuleLike>('react-native-webrtc');
    return peerModule?.MediaStream;
  };

  const observeNetworkChange = (onChange: () => void): (() => void) => {
    if (options.observeNetworkChange) {
      return options.observeNetworkChange(onChange);
    }

    const netInfo =
      options.netInfo ??
      loadOptionalModule<NetInfoLike | { default?: NetInfoLike }>(
        '@react-native-community/netinfo',
      );
    const resolvedNetInfo =
      netInfo && 'addEventListener' in netInfo
        ? netInfo
        : netInfo && 'default' in netInfo && netInfo.default?.addEventListener
          ? netInfo.default
          : null;

    if (!resolvedNetInfo) {
      return () => {};
    }
    return createNetInfoObserver(resolvedNetInfo, onChange, networkChangeDebounceMs);
  };

  return {
    engine: 'react-native-webrtc',
    handlerName,
    captureTimeoutMs,

    isGlobalsRegistered(): boolean {
      return adapterGlobalsRegistered;
    },

    createDevice(overrideOptions?: DeviceOptions): ReturnType<MediaEngineAdapter['createDevice']> {
      ensureGlobalsRegistered();
      const mergedOptions: DeviceOptions = {
        ...options.deviceOptions,
        ...overrideOptions,
        handlerName: overrideOptions?.handlerName ?? handlerName,
      };
      if (options.createDevice) {
        return options.createDevice(mergedOptions);
      }
      return createDefaultMediaEngineAdapter(mergedOptions).createDevice(mergedOptions);
    },

    async getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStreamLike> {
      const mediaDevices = resolveMediaDevices();
      return withCaptureWatchdog(
        'getUserMedia',
        mediaDevices.getUserMedia(constraints),
        captureTimeoutMs,
      );
    },

    async getDisplayMedia(
      constraints?: MediaStreamConstraints | Record<string, unknown>,
    ): Promise<MediaStreamLike> {
      const mediaDevices = resolveMediaDevices();
      if (!mediaDevices.getDisplayMedia) {
        throw new Error('getDisplayMedia is not supported by react-native-webrtc.');
      }
      return withCaptureWatchdog(
        'getDisplayMedia',
        mediaDevices.getDisplayMedia(constraints),
        captureTimeoutMs,
      );
    },

    async enumerateDevices(): Promise<MediaDeviceInfoLike[]> {
      const mediaDevices = resolveMediaDevices();
      if (!mediaDevices.enumerateDevices) {
        return [];
      }
      return mediaDevices.enumerateDevices();
    },

    createMediaStream(tracks: MediaTrackLike[]): MediaStreamLike {
      ensureGlobalsRegistered();
      return createPortableMediaStream(tracks, resolveStreamCtor());
    },

    observeNetworkChange,

    async setNoiseSuppression(enabled: boolean): Promise<void> {
      await options.onNoiseSuppressionChange?.(enabled);
    },
  };
}
