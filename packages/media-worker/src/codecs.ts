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
 * Default production router media codecs:
 * - Opus (48kHz stereo/mono, in-band FEC + DTX enabled)
 * - VP8
 * - VP9 (profile 2)
 * - H264 (Constrained Baseline + High profile with packetization-mode=1, level-asymmetry-allowed=1)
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
      stereo: 1,
      'sprop-stereo': 1,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/VP8',
    clockRate: 90000,
    parameters: {
      'x-google-start-bitrate': 1000,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/VP9',
    clockRate: 90000,
    parameters: {
      'profile-id': 2,
      'x-google-start-bitrate': 1000,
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
      'x-google-start-bitrate': 1000,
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
      'x-google-start-bitrate': 1000,
    },
  },
];

export function cloneDefaultMediaCodecs(): mediasoupTypes.RouterRtpCodecCapability[] {
  return DEFAULT_MEDIA_CODECS.map((codec) => ({
    ...codec,
    ...(codec.parameters ? { parameters: { ...codec.parameters } } : {}),
  }));
}
