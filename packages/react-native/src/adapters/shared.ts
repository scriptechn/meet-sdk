import type {
  MediaDeviceInfoLike,
  MediaStreamLike,
  MediaTrackLike,
} from '@scriptechn/meet-client-core';

export const DEFAULT_CAPTURE_TIMEOUT_MS = 10_000;

export class MediaCaptureTimeoutError extends Error {
  readonly code = 'MEDIA_CAPTURE_TIMEOUT';
  readonly timeoutMs: number;
  readonly operation: 'getUserMedia' | 'getDisplayMedia';

  constructor(operation: 'getUserMedia' | 'getDisplayMedia', timeoutMs: number) {
    super(
      `${operation} timed out after ${timeoutMs}ms. Verify OS camera/microphone permissions or restart capture.`,
    );
    this.name = 'MediaCaptureTimeoutError';
    this.timeoutMs = timeoutMs;
    this.operation = operation;
  }
}

/**
 * Races a native media capture promise against a watchdog timer (default 10s).
 * If the native capture resolves AFTER the watchdog has already fired, every
 * returned track is stopped immediately so camera/mic hardware is never leaked.
 */
export function withCaptureWatchdog(
  operation: 'getUserMedia' | 'getDisplayMedia',
  capturePromise: Promise<MediaStreamLike>,
  timeoutMs = DEFAULT_CAPTURE_TIMEOUT_MS,
): Promise<MediaStreamLike> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return capturePromise;
  }

  return new Promise<MediaStreamLike>((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new MediaCaptureTimeoutError(operation, timeoutMs));
    }, timeoutMs);

    capturePromise.then(
      (stream) => {
        clearTimeout(timer);
        if (settled) {
          // Stop leaked late-arriving hardware tracks immediately
          try {
            for (const track of stream.getTracks()) {
              try {
                track.stop();
              } catch {
                // Ignore track stop errors
              }
            }
          } catch {
            // Ignore stream inspection errors
          }
          return;
        }
        settled = true;
        resolve(stream);
      },
      (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

export interface NetInfoDetailsLike {
  readonly ipAddress?: string | null;
  readonly cellularGeneration?: string | null;
  readonly ssid?: string | null;
  readonly isConnectionExpensive?: boolean | null;
}

/**
 * Structural match for `@react-native-community/netinfo` `NetInfoState`.
 */
export interface NetInfoStateLike {
  readonly type: string;
  readonly isConnected: boolean | null;
  readonly isInternetReachable?: boolean | null;
  readonly details?: NetInfoDetailsLike | null;
}

/**
 * Structural match for `@react-native-community/netinfo` default export.
 */
export interface NetInfoLike {
  addEventListener(listener: (state: NetInfoStateLike) => void): () => void;
}

function buildNetworkSignature(state: NetInfoStateLike): string {
  const details = state.details ?? undefined;
  return [
    state.type ?? 'unknown',
    String(state.isConnected ?? 'null'),
    String(details?.cellularGeneration ?? ''),
    String(details?.ipAddress ?? ''),
  ].join('|');
}

/**
 * Converts a `@react-native-community/netinfo` subscriber into a `MediaEngineAdapter`
 * `observeNetworkChange` callback for proactive Wi-Fi <-> 5G ICE restarts.
 *
 * - Ignores the initial state emitted immediately on subscribe.
 * - Triggers only when transitioning onto a connected interface with a changed signature.
 * - Coalesces rapid OS interface flaps using an optional debounce window.
 */
export function createNetInfoObserver(
  netInfo: NetInfoLike,
  onChange: () => void,
  debounceMs = 150,
): () => void {
  let lastSignature: string | null = null;
  let lastConnected: boolean | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribed = false;

  const trigger = () => {
    if (unsubscribed) return;
    if (debounceMs <= 0) {
      onChange();
      return;
    }
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      if (!unsubscribed) {
        onChange();
      }
    }, debounceMs);
  };

  const unsubscribeNetInfo = netInfo.addEventListener((state) => {
    if (unsubscribed) return;
    const signature = buildNetworkSignature(state);
    const connected = state.isConnected !== false && state.type !== 'none';

    if (lastSignature === null) {
      lastSignature = signature;
      lastConnected = connected;
      return;
    }

    const changed = signature !== lastSignature || (lastConnected === false && connected);
    lastSignature = signature;
    lastConnected = connected;

    if (changed && connected) {
      trigger();
    }
  });

  return () => {
    unsubscribed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      unsubscribeNetInfo();
    } catch {
      // Ignore cleanup errors
    }
  };
}

export interface MediaDevicesLike {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStreamLike>;
  getDisplayMedia?(
    constraints?: MediaStreamConstraints | Record<string, unknown>,
  ): Promise<MediaStreamLike>;
  enumerateDevices?(): Promise<MediaDeviceInfoLike[]>;
}

/**
 * Creates a MediaStream using a platform constructor when present, or a portable
 * MediaStreamLike wrapper in non-DOM/test environments.
 */
export function createPortableMediaStream(
  tracks: MediaTrackLike[],
  StreamCtor?: new (tracks?: MediaTrackLike[]) => MediaStreamLike,
): MediaStreamLike {
  const Ctor =
    StreamCtor ??
    (globalThis as unknown as {
      MediaStream?: new (tracks?: MediaTrackLike[]) => MediaStreamLike;
    }).MediaStream;

  if (typeof Ctor === 'function') {
    return new Ctor(tracks);
  }

  const list = [...tracks];
  return {
    id: `rn_stream_${Math.random().toString(36).slice(2, 10)}`,
    getTracks: () => [...list],
    getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => list.filter((t) => t.kind === 'video'),
    addTrack: (track: MediaTrackLike) => {
      list.push(track);
    },
    removeTrack: (track: MediaTrackLike) => {
      const idx = list.indexOf(track);
      if (idx >= 0) {
        list.splice(idx, 1);
      }
    },
  };
}
