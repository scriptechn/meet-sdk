import { z } from 'zod';

/**
 * Granular permissions returned by the host app's `authorizeJoin` callback.
 * The SDK never assumes roles like "doctor" or "patient" — the host maps its domain roles
 * to these capabilities, and the SDK enforces them strictly (default-deny).
 */
export const PermissionSchema = z.enum([
  'media:audio',
  'media:video',
  'media:screen',
  'chat:send',
  'chat:file',
  'plugin:message',
  'recording:control',
  'room:lock',
  'room:lobby',
  'room:moderate',
  'room:close',
]);

export type Permission = z.infer<typeof PermissionSchema>;

export const ALL_PERMISSIONS: readonly Permission[] = PermissionSchema.options;

/**
 * Every valid client -> server RPC action name.
 * Unknown actions are ALWAYS rejected before reaching handlers (default-deny).
 */
export const ClientActionSchema = z.enum([
  // Session & room lifecycle
  'session.join',
  'session.resume',
  'session.leave',
  'session.heartbeat',

  // Media / mediasoup signaling
  'media.getRouterRtpCapabilities',
  'media.setRtpCapabilities',
  'media.createTransport',
  'media.connectTransport',
  'media.restartIce',
  'media.produce',
  'media.closeProducer',
  'media.pauseProducer',
  'media.resumeProducer',
  'media.consume',
  'media.resumeConsumer',
  'media.pauseConsumer',
  'media.setConsumerPreferredLayers',
  'media.setConsumerPriority',
  'media.requestConsumerKeyFrame',
  'media.setAudioOnly',
  'media.getProducerLoss',

  // Chat, encryption, and S3 file attachments
  'chat.keyExchange',
  'chat.requestUpload',
  'chat.send',
  'chat.typing',
  'chat.getHistory',
  'chat.requestDownload',

  // Namespaced host plugin messaging
  'plugin.send',

  // Recording & server-enforced consent
  'recording.start',
  'recording.stop',
  'recording.respondConsent',

  // Moderation & lobby
  'room.lock',
  'room.unlock',
  'lobby.admit',
  'lobby.reject',
  'moderator.mutePeer',
  'moderator.stopPeerVideo',
  'moderator.kickPeer',
  'moderator.closeRoom',
]);

export type ClientAction = z.infer<typeof ClientActionSchema>;

export type ActionPolicyRule =
  | { kind: 'pre_join' } // Allowed before joined (must still pass auth)
  | { kind: 'member' } // Any joined participant (not in lobby)
  | { kind: 'lobby_or_member' } // Allowed in lobby or joined
  | { kind: 'permission'; permission: Permission } // Requires explicit permission
  | { kind: 'media_source' }; // Checked dynamically by produce source (audio/video/screen)

/**
 * Single authoritative default-deny policy table.
 * Every ClientAction MUST have an entry here; TypeScript enforces exhaustiveness.
 */
export const ACTION_POLICY: Record<ClientAction, ActionPolicyRule> = {
  'session.join': { kind: 'pre_join' },
  'session.resume': { kind: 'pre_join' },
  'session.leave': { kind: 'lobby_or_member' },
  'session.heartbeat': { kind: 'lobby_or_member' },

  'media.getRouterRtpCapabilities': { kind: 'member' },
  'media.setRtpCapabilities': { kind: 'member' },
  'media.createTransport': { kind: 'member' },
  'media.connectTransport': { kind: 'member' },
  'media.restartIce': { kind: 'member' },
  'media.produce': { kind: 'media_source' },
  'media.closeProducer': { kind: 'member' },
  'media.pauseProducer': { kind: 'member' },
  'media.resumeProducer': { kind: 'member' },
  'media.consume': { kind: 'member' },
  'media.resumeConsumer': { kind: 'member' },
  'media.pauseConsumer': { kind: 'member' },
  'media.setConsumerPreferredLayers': { kind: 'member' },
  'media.setConsumerPriority': { kind: 'member' },
  'media.requestConsumerKeyFrame': { kind: 'member' },
  'media.setAudioOnly': { kind: 'member' },
  'media.getProducerLoss': { kind: 'member' },

  'chat.keyExchange': { kind: 'member' },
  'chat.requestUpload': { kind: 'permission', permission: 'chat:file' },
  'chat.send': { kind: 'permission', permission: 'chat:send' },
  'chat.typing': { kind: 'permission', permission: 'chat:send' },
  'chat.getHistory': { kind: 'member' },
  'chat.requestDownload': { kind: 'member' },

  'plugin.send': { kind: 'permission', permission: 'plugin:message' },

  'recording.start': { kind: 'permission', permission: 'recording:control' },
  'recording.stop': { kind: 'permission', permission: 'recording:control' },
  'recording.respondConsent': { kind: 'member' },

  'room.lock': { kind: 'permission', permission: 'room:lock' },
  'room.unlock': { kind: 'permission', permission: 'room:lock' },
  'lobby.admit': { kind: 'permission', permission: 'room:lobby' },
  'lobby.reject': { kind: 'permission', permission: 'room:lobby' },
  'moderator.mutePeer': { kind: 'permission', permission: 'room:moderate' },
  'moderator.stopPeerVideo': { kind: 'permission', permission: 'room:moderate' },
  'moderator.kickPeer': { kind: 'permission', permission: 'room:moderate' },
  'moderator.closeRoom': { kind: 'permission', permission: 'room:close' },
};

export function requiredPermissionForSource(source: 'mic' | 'webcam' | 'screen' | 'screen-audio'): Permission {
  switch (source) {
    case 'mic':
      return 'media:audio';
    case 'webcam':
      return 'media:video';
    case 'screen':
    case 'screen-audio':
      return 'media:screen';
  }
}

export function isActionAuthorized(params: {
  action: ClientAction;
  state: 'unauthenticated' | 'lobby' | 'joined';
  permissions: readonly Permission[];
  mediaSource?: 'mic' | 'webcam' | 'screen' | 'screen-audio';
}): { allowed: true } | { allowed: false; reason: string } {
  const rule = ACTION_POLICY[params.action];
  if (!rule) {
    return { allowed: false, reason: 'UNKNOWN_ACTION' };
  }

  switch (rule.kind) {
    case 'pre_join':
      return params.state === 'unauthenticated'
        ? { allowed: true }
        : { allowed: false, reason: 'ALREADY_AUTHENTICATED' };
    case 'lobby_or_member':
      return params.state === 'lobby' || params.state === 'joined'
        ? { allowed: true }
        : { allowed: false, reason: 'NOT_JOINED' };
    case 'member':
      return params.state === 'joined'
        ? { allowed: true }
        : { allowed: false, reason: 'NOT_JOINED' };
    case 'permission':
      if (params.state !== 'joined') {
        return { allowed: false, reason: 'NOT_JOINED' };
      }
      return params.permissions.includes(rule.permission)
        ? { allowed: true }
        : { allowed: false, reason: `MISSING_PERMISSION:${rule.permission}` };
    case 'media_source': {
      if (params.state !== 'joined') {
        return { allowed: false, reason: 'NOT_JOINED' };
      }
      if (!params.mediaSource) {
        return { allowed: false, reason: 'MISSING_MEDIA_SOURCE' };
      }
      const req = requiredPermissionForSource(params.mediaSource);
      return params.permissions.includes(req)
        ? { allowed: true }
        : { allowed: false, reason: `MISSING_PERMISSION:${req}` };
    }
  }
}
