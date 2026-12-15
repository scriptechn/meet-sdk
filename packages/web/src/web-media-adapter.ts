import {
  createDefaultMediaEngineAdapter,
  type DeviceOptions,
  type MediaDeviceInfoLike,
  type MediaDeviceLike,
  type MediaEngineAdapter,
  type MediaStreamLike,
  type MediaTrackLike,
} from '@scriptechn/meet-client-core';
import {
  createRnnoiseAudioProcessor,
  type WebAudioProcessorFactory,
  type WebAudioProcessorHandle,
} from './web-noise-suppression.js';

export interface NetworkInformationLike {
  readonly effectiveType?: string;
  readonly type?: string;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

export interface WebNavigatorLike {
  readonly mediaDevices?: {
    getUserMedia?(constraints?: MediaStreamConstraints): Promise<MediaStream>;
    getDisplayMedia?(constraints?: DisplayMediaStreamOptions): Promise<MediaStream>;
    enumerateDevices?(): Promise<MediaDeviceInfo[]>;
  };
  readonly connection?: NetworkInformationLike;
  readonly mozConnection?: NetworkInformationLike;
  readonly webkitConnection?: NetworkInformationLike;
}

export interface WebWindowLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface WebMediaAdapterOptions {
  /** Optional mediasoup-client `Device` options (e.g. `handlerName`). */
  readonly deviceOptions?: DeviceOptions;
  /** Optional custom `createDevice` factory override (useful for testing or custom handlers). */
  readonly createDevice?: (
    options?: DeviceOptions,
  ) => MediaDeviceLike | Promise<MediaDeviceLike>;
  /** Optional navigator override (defaults to `globalThis.navigator`). */
  readonly navigator?: WebNavigatorLike;
  /** Optional window override (defaults to `globalThis.window`). */
  readonly window?: WebWindowLike;
  /** Minimum interval in ms between network-change ICE restart notifications (default: 0). */
  readonly networkChangeThrottleMs?: number;
  /**
   * Optional audio processor factory applied to captured microphone streams.
   * Defaults to the built-in RNNoise WASM `AudioWorklet` processor.
   * Pass a custom factory to swap in a third-party processor, or `false` to use browser constraints only.
   */
  readonly audioProcessor?: WebAudioProcessorFactory | false;
  /** Initial AI noise suppression state (default: `true`). */
  readonly initialNoiseSuppression?: boolean;
}

function getNetworkConnection(nav?: WebNavigatorLike): NetworkInformationLike | undefined {
  if (!nav) return undefined;
  return nav.connection ?? nav.mozConnection ?? nav.webkitConnection;
}

async function applyNativeNoiseSuppression(
  track: MediaTrackLike | null,
  enabled: boolean,
): Promise<void> {
  const apply = (
    track as (MediaTrackLike & { applyConstraints?(c?: MediaTrackConstraints): Promise<void> }) | null
  )?.applyConstraints;
  if (typeof apply !== 'function') return;
  try {
    await apply.call(track, { noiseSuppression: enabled });
  } catch {
    // Ignore unsupported constraint rejections
  }
}

/**
 * Browser `MediaEngineAdapter` powered by:
 * - `navigator.mediaDevices.getUserMedia` / `getDisplayMedia` / `enumerateDevices`
 * - Built-in RNNoise WASM `AudioWorklet` noise suppression (with native constraint fallback)
 * - `mediasoup-client` `Device`
 * - `navigator.connection` (`change`) + `window` (`online`) listeners for proactive ICE restarts
 */
export function createWebMediaAdapter(options: WebMediaAdapterOptions = {}): MediaEngineAdapter {
  const baseAdapter = createDefaultMediaEngineAdapter(options.deviceOptions);
  let noiseSuppressionEnabled = options.initialNoiseSuppression ?? true;
  let activeAudioProcessor: WebAudioProcessorHandle | null = null;
  let activeRawAudioTrack: MediaTrackLike | null = null;

  const resolveNavigator = (): WebNavigatorLike | undefined =>
    options.navigator ??
    (globalThis as unknown as { navigator?: WebNavigatorLike }).navigator;

  const resolveWindow = (): WebWindowLike | undefined =>
    options.window ?? (globalThis as unknown as { window?: WebWindowLike }).window;

  const disposeActiveAudioProcessor = async (): Promise<void> => {
    const prev = activeAudioProcessor;
    activeAudioProcessor = null;
    if (!prev) return;
    try {
      await prev.destroy();
    } catch {
      // Ignore teardown errors on stale processor
    }
  };

  return {
    createDevice(overrideOptions?: DeviceOptions) {
      if (options.createDevice) {
        return options.createDevice(overrideOptions ?? options.deviceOptions);
      }
      return baseAdapter.createDevice(overrideOptions ?? options.deviceOptions);
    },

    async getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStreamLike> {
      const mediaDevices = resolveNavigator()?.mediaDevices;
      if (!mediaDevices?.getUserMedia) {
        throw new Error(
          'Browser navigator.mediaDevices.getUserMedia is not available (requires HTTPS or localhost).',
        );
      }
      const rawStream = (await mediaDevices.getUserMedia(
        constraints,
      )) as unknown as MediaStreamLike;

      const rawAudioTracks = rawStream.getAudioTracks();
      if (!constraints.audio || rawAudioTracks.length === 0) {
        return rawStream;
      }

      await disposeActiveAudioProcessor();
      const rawAudioTrack = rawAudioTracks[0] ?? null;
      activeRawAudioTrack = rawAudioTrack;

      if (options.audioProcessor === false) {
        await applyNativeNoiseSuppression(rawAudioTrack, noiseSuppressionEnabled);
        return rawStream;
      }

      const processorFactory = options.audioProcessor ?? createRnnoiseAudioProcessor;
      try {
        const handle = await processorFactory(rawStream, { enabled: noiseSuppressionEnabled });
        activeAudioProcessor = handle;

        // If a custom processor returned audio-only while rawStream also included video, merge tracks
        const rawVideoTracks = rawStream.getVideoTracks();
        if (rawVideoTracks.length > 0 && handle.stream.getVideoTracks().length === 0) {
          return baseAdapter.createMediaStream([
            ...handle.stream.getAudioTracks(),
            ...rawVideoTracks,
          ]);
        }
        return handle.stream;
      } catch {
        await applyNativeNoiseSuppression(rawAudioTrack, noiseSuppressionEnabled);
        return rawStream;
      }
    },

    async getDisplayMedia(
      constraints?: MediaStreamConstraints | Record<string, unknown>,
    ): Promise<MediaStreamLike> {
      const mediaDevices = resolveNavigator()?.mediaDevices;
      if (!mediaDevices?.getDisplayMedia) {
        throw new Error(
          'Browser navigator.mediaDevices.getDisplayMedia is not available in this browser.',
        );
      }
      const stream = await mediaDevices.getDisplayMedia(
        constraints as DisplayMediaStreamOptions | undefined,
      );
      return stream as unknown as MediaStreamLike;
    },

    async enumerateDevices(): Promise<MediaDeviceInfoLike[]> {
      const mediaDevices = resolveNavigator()?.mediaDevices;
      if (!mediaDevices?.enumerateDevices) {
        return [];
      }
      const devices = await mediaDevices.enumerateDevices();
      return devices.map((d) => ({
        deviceId: d.deviceId,
        kind: d.kind,
        label: d.label,
        groupId: d.groupId,
      }));
    },

    createMediaStream(tracks: MediaTrackLike[]): MediaStreamLike {
      return baseAdapter.createMediaStream(tracks);
    },

    async setNoiseSuppression(enabled: boolean): Promise<void> {
      noiseSuppressionEnabled = enabled;
      if (activeAudioProcessor) {
        await activeAudioProcessor.setEnabled(enabled);
        return;
      }
      await applyNativeNoiseSuppression(activeRawAudioTrack, enabled);
    },

    observeNetworkChange(onChange: () => void): () => void {
      const throttleMs = Math.max(0, options.networkChangeThrottleMs ?? 0);
      let lastNotifiedAt = 0;

      const handleNetworkEvent = () => {
        const now = Date.now();
        if (throttleMs > 0 && now - lastNotifiedAt < throttleMs) {
          return;
        }
        lastNotifiedAt = now;
        try {
          onChange();
        } catch {
          // Never allow listener errors to break browser event dispatch
        }
      };

      const cleanups: Array<() => void> = [];
      const connection = getNetworkConnection(resolveNavigator());
      if (connection?.addEventListener && connection.removeEventListener) {
        connection.addEventListener('change', handleNetworkEvent);
        cleanups.push(() => {
          connection.removeEventListener?.('change', handleNetworkEvent);
        });
      }

      const win = resolveWindow();
      if (win?.addEventListener && win.removeEventListener) {
        win.addEventListener('online', handleNetworkEvent);
        cleanups.push(() => {
          win.removeEventListener('online', handleNetworkEvent);
        });
      }

      return () => {
        for (const cleanup of cleanups) {
          cleanup();
        }
      };
    },
  };
}
