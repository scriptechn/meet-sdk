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
 * - VP9 (profile 0 8-bit 4:2:0 for superior low-bitrate compression on weak links)
 * - H264 (Constrained Baseline 42e01f + High 640032 for mobile hardware acceleration)
 * - VP8 (universal WebRTC fallback)
 * - VP9 (profile 2 10-bit for HDR-capable endpoints)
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
    mimeType: 'video/VP9',
    clockRate: 90000,
    parameters: {
      'profile-id': 0,
      'x-google-start-bitrate': 600,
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
    mimeType: 'video/VP8',
    clockRate: 90000,
    parameters: {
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

export function cloneDefaultMediaCodecs(): mediasoupTypes.RouterRtpCodecCapability[] {
  return DEFAULT_MEDIA_CODECS.map((codec) => ({
    ...codec,
    ...(codec.parameters ? { parameters: { ...codec.parameters } } : {}),
  }));
}
