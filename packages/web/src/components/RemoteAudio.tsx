import { useEffect, useRef, type ReactNode } from 'react';
import type { MediaStreamLike } from '@scriptechn/meet-client-core';

/** Plays one remote audio stream, optionally through a chosen speaker. */
export function RemoteAudio({
  stream,
  speakerId,
}: {
  readonly stream: MediaStreamLike;
  readonly speakerId: string;
}): ReactNode {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.srcObject = stream as unknown as MediaStream;
    if (typeof el.play === 'function') {
      void el.play().catch(() => {
        // Browser may defer autoplay until user interaction
      });
    }
    return () => {
      el.srcObject = null;
    };
  }, [stream]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || typeof el.setSinkId !== 'function') return;
    void el.setSinkId(speakerId).catch(() => {
      // Speaker was unplugged: the browser keeps using the previous output
    });
  }, [speakerId]);

  return <audio ref={audioRef} autoPlay playsInline />;
}
