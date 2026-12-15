export const MEDIA_NODE_KEY_PREFIX = 'meet:media-nodes:';
export const MEDIA_RPC_CHANNEL_PREFIX = 'meet:rpc:media:';
export const MEDIA_RPC_REPLY_PREFIX = 'meet:rpc:reply:';
export const MEDIA_AUDIO_LEVELS_CHANNEL = 'meet:media:audio-levels';

export const DEFAULT_HEARTBEAT_TTL_SECONDS = 10;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 3_000;
export const DEFAULT_RPC_TIMEOUT_MS = 8_000;

export function mediaNodeKey(nodeId: string): string {
  return `${MEDIA_NODE_KEY_PREFIX}${nodeId}`;
}

export function mediaRpcChannel(nodeId: string): string {
  return `${MEDIA_RPC_CHANNEL_PREFIX}${nodeId}`;
}

export function mediaRpcReplyChannel(replyTo: string): string {
  return `${MEDIA_RPC_REPLY_PREFIX}${replyTo}`;
}

export function mediaAudioLevelsChannel(keyPrefix?: string): string {
  if (!keyPrefix) return MEDIA_AUDIO_LEVELS_CHANNEL;
  const trimmed = keyPrefix.replace(/:+$/, '');
  return trimmed ? `${trimmed}:audio-levels` : MEDIA_AUDIO_LEVELS_CHANNEL;
}
