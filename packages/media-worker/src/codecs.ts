import type { types as mediasoupTypes } from 'mediasoup';

/**
 * 3GPP video-orientation RTP header extension URI.
 *
 * CRITICAL INVARIANT:
 * NEVER strip `urn:3gpp:video-orientation` from router RTP capabilities or codecs.
 * `scriptechn/mediasoup-recorder` depends on this header extension to correctly
 * orient portrait mobile camera streams during recording and composition.
 */
export const VIDEO_ORIENTATION_HEADER_EXTENSION_URI = 'urn:3gpp:video-orientation';

/**
 * Default production router media codecs (100% compatible with `scriptechn/mediasoup-recorder:1`):
 * - Opus (48kHz mono voice with in-band FEC + DTX + 36kbps cap for speech clarity under packet loss)
 * - H264 Constrained Baseline (`42e01f`) FIRST: hardware-accelerated on Android, iOS, Safari & desktop
 *   with rock-solid 3-layer `r0/r1/r2` simulcast and ~35% better compression than VP8
 * - VP8 SECOND: universal WebRTC 3-layer simulcast fallback
 * - H264 High (`640032`) THIRD
 * - VP9 (profile 0 8-bit 4:2:0 & profile 2 10-bit) AFTER H264/VP8 so explicit SVC clients can select
 *   VP9 without breaking default 3-rid simulcast on Android/iOS libwebrtc `SimulcastEncoderAdapter`
 *
 * All video codecs use a conservative 600 kbps start bitrate to prevent initial bufferbloat
 * on constrained 300-600 kbps cellular/Wi-Fi links.
 */
export const DEFAULT_MEDIA_CODECS: readonly mediasoupTypes.RouterRtpCodecCapability[] = [
  {
    kind: 'audio',
    mimeType: 'audio/opus',
    clockRate: 48000,
    channels: 2,
    parameters: {
      useinbandfec: 1,
      usedtx: 1,
      stereo: 0,
      'sprop-stereo': 0,
      maxaveragebitrate: 36000,
      minptime: 10,
      ptime: 20,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/H264',
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '42e01f',
      'level-asymmetry-allowed': 1,
      'x-google-start-bitrate': 600,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/VP8',
    clockRate: 90000,
    parameters: {
      'x-google-start-bitrate': 600,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/H264',
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '640032',
      'level-asymmetry-allowed': 1,
      'x-google-start-bitrate': 600,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/VP9',
    clockRate: 90000,
    parameters: {
      'profile-id': 0,
      'x-google-start-bitrate': 600,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/VP9',
    clockRate: 90000,
    parameters: {
      'profile-id': 2,
      'x-google-start-bitrate': 600,
    },
  },
];

export type VideoCodecName = 'h264' | 'vp8' | 'vp9';

export const SUPPORTED_VIDEO_CODECS: readonly VideoCodecName[] = ['h264', 'vp8', 'vp9'];

const SUPPORTED_VIDEO_CODEC_SET: ReadonlySet<string> = new Set<string>(SUPPORTED_VIDEO_CODECS);

const VIDEO_CODEC_MIME_BY_NAME: Readonly<Record<VideoCodecName, string>> = {
  h264: 'video/h264',
  vp8: 'video/vp8',
  vp9: 'video/vp9',
};

function cloneCodec(
  codec: mediasoupTypes.RouterRtpCodecCapability,
): mediasoupTypes.RouterRtpCodecCapability {
  return {
    ...codec,
    ...(codec.parameters ? { parameters: { ...codec.parameters } } : {}),
  };
}

export function cloneDefaultMediaCodecs(): mediasoupTypes.RouterRtpCodecCapability[] {
  return DEFAULT_MEDIA_CODECS.map(cloneCodec);
}

/**
 * Parses and validates a list of video codec family names (`h264`, `vp8`, `vp9`),
 * preserving caller-specified preference order and deduplicating case-insensitively.
 * Throws a clear error on empty or unknown codec names.
 */
export function parseVideoCodecNames(raw: string | readonly string[]): VideoCodecName[] {
  const tokens =
    typeof raw === 'string' ? raw.split(',').map((t) => t.trim()) : raw.map((t) => String(t).trim());

  const nonEmpty = tokens.filter((t) => t.length > 0);
  if (nonEmpty.length === 0) {
    throw new Error(
      `MEDIA_VIDEO_CODECS must specify at least one supported video codec (${SUPPORTED_VIDEO_CODECS.join(', ')})`,
    );
  }

  const seen = new Set<VideoCodecName>();
  const resolved: VideoCodecName[] = [];

  for (const token of nonEmpty) {
    const normalized = token.toLowerCase();
    if (!SUPPORTED_VIDEO_CODEC_SET.has(normalized)) {
      throw new Error(
        `Unsupported video codec "${token}". Supported video codecs: ${SUPPORTED_VIDEO_CODECS.join(', ')}`,
      );
    }
    const codecName = normalized as VideoCodecName;
    if (!seen.has(codecName)) {
      seen.add(codecName);
      resolved.push(codecName);
    }
  }

  return resolved;
}

/**
 * Resolves router media codecs from an optional video codec allowlist/preference list
 * (e.g. `MEDIA_VIDEO_CODECS="vp8,h264"` or `['vp8']`).
 *
 * Guarantees:
 * - Always preserves `audio/opus` first.
 * - Never strips `urn:3gpp:video-orientation` (header extensions are preserved on router creation).
 * - Returns `cloneDefaultMediaCodecs()` when `videoCodecNames` is `undefined`.
 * - Rejects empty or unknown codec names cleanly.
 */
export function resolveMediaCodecs(
  videoCodecNames?: string | readonly string[],
): mediasoupTypes.RouterRtpCodecCapability[] {
  if (videoCodecNames === undefined) {
    return cloneDefaultMediaCodecs();
  }

  const parsedNames = parseVideoCodecNames(videoCodecNames);
  const audioCodecs = DEFAULT_MEDIA_CODECS.filter((c) => c.kind === 'audio').map(cloneCodec);
  const videoCodecs: mediasoupTypes.RouterRtpCodecCapability[] = [];

  for (const name of parsedNames) {
    const targetMime = VIDEO_CODEC_MIME_BY_NAME[name];
    for (const codec of DEFAULT_MEDIA_CODECS) {
      if (codec.kind === 'video' && codec.mimeType.toLowerCase() === targetMime) {
        videoCodecs.push(cloneCodec(codec));
      }
    }
  }

  return [...audioCodecs, ...videoCodecs];
}
