import { useEffect, useState } from 'react';

export type PreviewStatus = 'off' | 'starting' | 'live' | 'blocked' | 'missing';

export interface MediaPreview {
  readonly status: PreviewStatus;
  readonly stream: MediaStream | null;
}

const OFF: MediaPreview = { status: 'off', stream: null };

function classifyError(err: unknown): PreviewStatus {
  const name = (err as { name?: string } | null)?.name;
  return name === 'NotAllowedError' || name === 'SecurityError' ? 'blocked' : 'missing';
}

/**
 * Captures one local device for the pre-join preview. Camera and microphone use separate
 * instances so turning one off releases that device without interrupting the other.
 */
export function useMediaPreview(
  kind: 'audio' | 'video',
  enabled: boolean,
  deviceId: string,
  /** Change it to request the device again after a failure. */
  attempt: number,
): MediaPreview {
  const [preview, setPreview] = useState<MediaPreview>(OFF);

  useEffect(() => {
    if (!enabled) {
      setPreview(OFF);
      return;
    }

    let active = true;
    let stream: MediaStream | null = null;
    setPreview({ status: 'starting', stream: null });

    const start = async () => {
      try {
        const getUserMedia = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
        if (!getUserMedia) throw new Error('getUserMedia unavailable');
        const constraints: MediaTrackConstraints = {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          ...(kind === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 } } : {}),
        };
        const captured = await getUserMedia({ [kind]: constraints });
        if (!active) {
          for (const track of captured.getTracks()) track.stop();
          return;
        }
        stream = captured;
        setPreview({ status: 'live', stream });
      } catch (err) {
        if (active) setPreview({ status: classifyError(err), stream: null });
      }
    };
    // Deferred so an effect that is cleaned up straight away (React StrictMode) never opens the
    // device, which would otherwise request the camera and microphone twice in a row
    const timer = setTimeout(() => void start(), 0);

    return () => {
      active = false;
      clearTimeout(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
    };
  }, [kind, enabled, deviceId, attempt]);

  return preview;
}
