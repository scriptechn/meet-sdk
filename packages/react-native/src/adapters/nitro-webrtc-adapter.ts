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
 * Structural contract for `@scriptechn/react-native-nitro-webrtc-web-compat`.
 */
export interface NitroWebCompatModuleLike {
  registerWebRTCGlobals(): void;
  readonly mediaDevices?: MediaDevicesLike;
  readonly MediaStream?: new (tracks?: MediaTrackLike[]) => MediaStreamLike;
}

/**
 * Structural contract for `@scriptechn/react-native-nitro-webrtc`.
 */
export interface NitroWebRTCModuleLike {
  readonly mediaDevices?: MediaDevicesLike;
  readonly MediaStream?: new (tracks?: MediaTrackLike[]) => MediaStreamLike;
}

/**
 * Structural contract for DeepFilterNet3 `NoiseSuppressor` from
 * `@scriptechn/react-native-nitro-webrtc-noise-suppression`.
 */
export interface DeepFilterNoiseSuppressorLike {
  attach(track: MediaTrackLike): void | Promise<void>;
  detach(): void | Promise<void>;
  setEnabled?(enabled: boolean): void | Promise<void>;
  dispose?(): void | Promise<void>;
  readonly isAttached?: boolean;
}

export interface NitroNoiseSuppressionModuleLike {
  readonly NoiseSuppressor?: new (
    config?: Record<string, unknown>,
  ) => DeepFilterNoiseSuppressorLike;
  createNoiseSuppressor?: (
    config?: Record<string, unknown>,
  ) => DeepFilterNoiseSuppressorLike;
}

export interface NitroWebRTCAdapterOptions {
  /**
   * mediasoup-client handler override. Defaults to `'Chrome111'`, which bypasses
   * mediasoup-client's legacy `ReactNative106` auto-detection and unlocks Unified Plan +
   * Dependency Descriptor / `L3T3` simulcast with `@scriptechn/react-native-nitro-webrtc`.
   */
  readonly handlerName?: BuiltinHandlerName;
  /** Additional default options merged into `mediasoup-client` `Device` creation. */
  readonly deviceOptions?: DeviceOptions;
  /** Injectable Device factory (defaults to real `mediasoup-client` `Device`). */
  readonly createDevice?: (
    options: DeviceOptions,
  ) => MediaDeviceLike | Promise<MediaDeviceLike>;
  /** Injectable `@scriptechn/react-native-nitro-webrtc-web-compat` module. */
  readonly webCompat?: NitroWebCompatModuleLike;
  /** Direct `registerWebRTCGlobals` hook override (useful for explicit wiring & tests). */
  readonly registerWebRTCGlobals?: () => void;
  /** Injectable `@scriptechn/react-native-nitro-webrtc` module. */
  readonly nitroWebRTC?: NitroWebRTCModuleLike;
  /** Injectable `mediaDevices` override (defaults to Nitro / global `navigator.mediaDevices`). */
  readonly mediaDevices?: MediaDevicesLike;
  /** Injectable `MediaStream` constructor override. */
  readonly MediaStream?: new (tracks?: MediaTrackLike[]) => MediaStreamLike;
  /** Injectable `@scriptechn/react-native-nitro-webrtc-noise-suppression` module. */
  readonly noiseSuppressionModule?: NitroNoiseSuppressionModuleLike;
  /** Pre-instantiated DeepFilterNet3 `NoiseSuppressor` instance. */
  readonly noiseSuppressor?: DeepFilterNoiseSuppressorLike;
  /** Custom factory for creating the DeepFilterNet3 `NoiseSuppressor`. */
  readonly createNoiseSuppressor?: () => DeepFilterNoiseSuppressorLike;
  /** Optional configuration passed to `new NoiseSuppressor(config)`. */
  readonly noiseSuppressionConfig?: Record<string, unknown>;
  /** Start with DeepFilterNet3 enabled so newly captured mic tracks attach automatically. */
  readonly initialNoiseSuppression?: boolean;
  /** Injectable `@react-native-community/netinfo` instance for proactive Wi-Fi <-> 5G ICE restarts. */
  readonly netInfo?: NetInfoLike;
  /** Debounce window (ms) for coalescing OS interface flaps (default: 150ms). */
  readonly networkChangeDebounceMs?: number;
  /** Custom network change observer (takes precedence over `netInfo`). */
  readonly observeNetworkChange?: (onChange: () => void) => () => void;
  /** Watchdog timeout in ms for `getUserMedia` / `getDisplayMedia` (default: 10_000ms). */
  readonly captureTimeoutMs?: number;
}

export interface NitroWebRTCMediaAdapter extends MediaEngineAdapter {
  readonly engine: 'nitro-webrtc';
  readonly handlerName: BuiltinHandlerName;
  readonly captureTimeoutMs: number;
  isGlobalsRegistered(): boolean;
  isNoiseSuppressionEnabled(): boolean;
  getActiveAudioTrack(): MediaTrackLike | null;
  dispose(): Promise<void>;
}

let sharedPeerGlobalsRegistered = false;

/**
 * Creates a React Native `MediaEngineAdapter` backed by:
 * - `@scriptechn/react-native-nitro-webrtc`
 * - `@scriptechn/react-native-nitro-webrtc-web-compat` (`registerWebRTCGlobals`)
 * - `@scriptechn/react-native-nitro-webrtc-noise-suppression` (DeepFilterNet3)
 *
 * Key guarantees:
 * 1. Calls `registerWebRTCGlobals()` at most once before initializing WebRTC/mediasoup.
 * 2. Forces `handlerName: 'Chrome111'` on `mediasoup-client` `Device` so Nitro WebRTC
 *    uses modern Unified Plan + Dependency Descriptor / `L3T3` simulcast instead of the
 *    legacy `ReactNative106` handler.
 * 3. Wires `setNoiseSuppression(enabled)` directly to DeepFilterNet3 `NoiseSuppressor`
 *    `attach()` / `detach()` — including deferred auto-attach if enabled before `enableMic()`.
 * 4. Wires `observeNetworkChange` to NetInfo for proactive Wi-Fi <-> 5G ICE restarts.
 * 5. Enforces a 10-second capture watchdog so wedged iOS/Android camera/mic permissions
 *    fail fast without leaking late-resolving native tracks.
 */
export function createNitroWebRTCMediaAdapter(
  options: NitroWebRTCAdapterOptions = {},
): NitroWebRTCMediaAdapter {
  const handlerName: BuiltinHandlerName = options.handlerName ?? 'Chrome111';
  const captureTimeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  const networkChangeDebounceMs = options.networkChangeDebounceMs ?? 150;

  let adapterGlobalsRegistered = false;
  let noiseSuppressionEnabled = Boolean(options.initialNoiseSuppression);
  let suppressor: DeepFilterNoiseSuppressorLike | null = options.noiseSuppressor ?? null;
  let attachedAudioTrack: MediaTrackLike | null = null;
  let activeAudioTrack: MediaTrackLike | null = null;

  const ensureGlobalsRegistered = (): void => {
    if (adapterGlobalsRegistered) {
      return;
    }

    if (options.registerWebRTCGlobals) {
      options.registerWebRTCGlobals();
      adapterGlobalsRegistered = true;
      return;
    }

    if (options.webCompat?.registerWebRTCGlobals) {
      options.webCompat.registerWebRTCGlobals();
      adapterGlobalsRegistered = true;
      return;
    }

    if (sharedPeerGlobalsRegistered) {
      adapterGlobalsRegistered = true;
      return;
    }

    const peerCompat = loadOptionalModule<NitroWebCompatModuleLike>(
      '@scriptechn/react-native-nitro-webrtc-web-compat',
    );
    if (peerCompat?.registerWebRTCGlobals) {
      peerCompat.registerWebRTCGlobals();
      sharedPeerGlobalsRegistered = true;
      adapterGlobalsRegistered = true;
    }
  };

  const resolveMediaDevices = (): MediaDevicesLike => {
    ensureGlobalsRegistered();

    if (options.mediaDevices) {
      return options.mediaDevices;
    }
    if (options.nitroWebRTC?.mediaDevices) {
      return options.nitroWebRTC.mediaDevices;
    }
    if (options.webCompat?.mediaDevices) {
      return options.webCompat.mediaDevices;
    }

    const peerNitro = loadOptionalModule<NitroWebRTCModuleLike>(
      '@scriptechn/react-native-nitro-webrtc',
    );
    if (peerNitro?.mediaDevices) {
      return peerNitro.mediaDevices;
    }

    const globalMediaDevices = (
      globalThis as unknown as { navigator?: { mediaDevices?: MediaDevicesLike } }
    ).navigator?.mediaDevices;
    if (globalMediaDevices?.getUserMedia) {
      return globalMediaDevices;
    }

    throw new Error(
      'Nitro WebRTC mediaDevices is unavailable. Ensure @scriptechn/react-native-nitro-webrtc and @scriptechn/react-native-nitro-webrtc-web-compat are installed or inject `mediaDevices`.',
    );
  };

  const resolveStreamCtor = (): (new (tracks?: MediaTrackLike[]) => MediaStreamLike) | undefined => {
    if (options.MediaStream) {
      return options.MediaStream;
    }
    if (options.nitroWebRTC?.MediaStream) {
      return options.nitroWebRTC.MediaStream;
    }
    if (options.webCompat?.MediaStream) {
      return options.webCompat.MediaStream;
    }
    const peerNitro = loadOptionalModule<NitroWebRTCModuleLike>(
      '@scriptechn/react-native-nitro-webrtc',
    );
    return peerNitro?.MediaStream;
  };

  const resolveNoiseSuppressor = (): DeepFilterNoiseSuppressorLike | null => {
    if (suppressor) {
      return suppressor;
    }
    if (options.createNoiseSuppressor) {
      suppressor = options.createNoiseSuppressor();
      return suppressor;
    }

    const mod =
      options.noiseSuppressionModule ??
      loadOptionalModule<NitroNoiseSuppressionModuleLike>(
        '@scriptechn/react-native-nitro-webrtc-noise-suppression',
      );
    if (!mod) {
      return null;
    }
    if (typeof mod.createNoiseSuppressor === 'function') {
      suppressor = mod.createNoiseSuppressor(options.noiseSuppressionConfig);
      return suppressor;
    }
    if (typeof mod.NoiseSuppressor === 'function') {
      suppressor = new mod.NoiseSuppressor(options.noiseSuppressionConfig);
      return suppressor;
    }
    return null;
  };

  const syncNoiseSuppression = async (
    targetEnabled: boolean,
    track: MediaTrackLike | null,
  ): Promise<void> => {
    if (targetEnabled) {
      if (!track) {
        return;
      }
      const instance = resolveNoiseSuppressor();
      if (!instance) {
        return;
      }
      if (attachedAudioTrack && attachedAudioTrack !== track) {
        await instance.detach();
        attachedAudioTrack = null;
      }
      if (attachedAudioTrack !== track) {
        await instance.attach(track);
        attachedAudioTrack = track;
      }
      if (instance.setEnabled) {
        await instance.setEnabled(true);
      }
      return;
    }

    // Disabling noise suppression
    if (suppressor) {
      if (suppressor.setEnabled) {
        await suppressor.setEnabled(false);
      }
      if (attachedAudioTrack !== null || suppressor.isAttached) {
        await suppressor.detach();
        attachedAudioTrack = null;
      }
    }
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
    engine: 'nitro-webrtc',
    handlerName,
    captureTimeoutMs,

    isGlobalsRegistered(): boolean {
      return adapterGlobalsRegistered;
    },

    isNoiseSuppressionEnabled(): boolean {
      return noiseSuppressionEnabled;
    },

    getActiveAudioTrack(): MediaTrackLike | null {
      return activeAudioTrack;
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
      const stream = await withCaptureWatchdog(
        'getUserMedia',
        mediaDevices.getUserMedia(constraints),
        captureTimeoutMs,
      );

      const capturedAudio = stream.getAudioTracks()[0] ?? null;
      if (capturedAudio) {
        activeAudioTrack = capturedAudio;
        if (noiseSuppressionEnabled) {
          await syncNoiseSuppression(true, capturedAudio);
        }
      }

      return stream;
    },

    async getDisplayMedia(
      constraints?: MediaStreamConstraints | Record<string, unknown>,
    ): Promise<MediaStreamLike> {
      const mediaDevices = resolveMediaDevices();
      if (!mediaDevices.getDisplayMedia) {
        throw new Error(
          'Screen capture (getDisplayMedia) is not available on this Nitro WebRTC build.',
        );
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
      noiseSuppressionEnabled = enabled;
      await syncNoiseSuppression(enabled, activeAudioTrack);
    },

    async dispose(): Promise<void> {
      noiseSuppressionEnabled = false;
      if (suppressor) {
        try {
          if (attachedAudioTrack !== null || suppressor.isAttached) {
            await suppressor.detach();
          }
          if (suppressor.dispose) {
            await suppressor.dispose();
          }
        } finally {
          attachedAudioTrack = null;
          activeAudioTrack = null;
        }
      } else {
        activeAudioTrack = null;
      }
    },
  };
}
