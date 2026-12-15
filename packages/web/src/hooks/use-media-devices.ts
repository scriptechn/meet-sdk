import { useEffect, useState } from 'react';

export interface MediaDeviceLists {
  readonly loading: boolean;
  readonly microphones: readonly MediaDeviceInfo[];
  readonly cameras: readonly MediaDeviceInfo[];
  readonly speakers: readonly MediaDeviceInfo[];
}

const EMPTY: MediaDeviceLists = { loading: true, microphones: [], cameras: [], speakers: [] };

function canChooseSpeaker(): boolean {
  return typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
}

/**
 * Live device lists. Pass a `refreshKey` that changes once permission is granted, because
 * browsers hide device labels until then.
 */
export function useMediaDevices(refreshKey?: unknown): MediaDeviceLists {
  const [lists, setLists] = useState<MediaDeviceLists>(EMPTY);

  useEffect(() => {
    let active = true;
    const mediaDevices = navigator.mediaDevices as MediaDevices | undefined;

    const load = async () => {
      const devices = (await mediaDevices?.enumerateDevices?.().catch(() => [])) ?? [];
      if (!active) return;
      // Entries without an id are placeholders browsers return before permission is granted
      const known = devices.filter((d) => d.deviceId !== '');
      setLists({
        loading: false,
        microphones: known.filter((d) => d.kind === 'audioinput'),
        cameras: known.filter((d) => d.kind === 'videoinput'),
        speakers: canChooseSpeaker() ? known.filter((d) => d.kind === 'audiooutput') : [],
      });
    };

    void load();
    mediaDevices?.addEventListener?.('devicechange', load);
    return () => {
      active = false;
      mediaDevices?.removeEventListener?.('devicechange', load);
    };
  }, [refreshKey]);

  return lists;
}
