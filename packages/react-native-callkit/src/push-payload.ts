import type { CallEndReason, CallMediaType } from './types.js';

/**
 * Backend helpers for the push schema the built-in native adapters understand
 * (`MeetCallKitDefaultAdapter` on iOS and Android). Pure — usable from a Node /
 * Bun server with no React Native present.
 */
export type CallKitPushType = 'incoming' | 'cancel' | 'answered-elsewhere';

export interface CallKitPushFields {
  type: CallKitPushType;
  callId: string;
  displayName?: string;
  handle?: string;
  mediaType?: CallMediaType;
  /** Opaque routing data handed back to the app's JS untouched (e.g. a visit token). */
  context?: string;
  /** For `cancel`: the end reason. Default `remote-ended`. */
  reason?: CallEndReason;
}

export interface CallKitPushPayload {
  meetCallKit: CallKitPushFields;
}

export function createCallKitPushPayload(fields: CallKitPushFields): CallKitPushPayload {
  if (!fields.callId?.trim()) throw new TypeError('callId is required');
  if (fields.type === 'incoming' && !fields.displayName?.trim()) {
    throw new TypeError('displayName is required for an incoming call push');
  }

  const clean = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined && value !== ''),
  ) as unknown as CallKitPushFields;
  return { meetCallKit: clean };
}

/**
 * APNs headers for a VoIP push. **Every** call message on iOS — the invite *and*
 * the cancellation — must be a VoIP push (`apns-push-type: voip`, topic
 * `<bundleId>.voip`): a killed or locked iPhone has no other code running to
 * stop the ring. `apns-expiration: 0` means "deliver now or never", so a stale
 * invite is never delivered minutes later.
 */
export function voipPushHeaders(bundleIdentifier: string): Record<string, string> {
  return {
    'apns-push-type': 'voip',
    'apns-topic': `${bundleIdentifier}.voip`,
    'apns-priority': '10',
    'apns-expiration': '0',
  };
}

/**
 * An FCM HTTP v1 `message` body (minus `token`/`topic`) for Android: a
 * data-only, high-priority message the host's `FirebaseMessagingService`
 * forwards to `MeetCallKitAndroid.handleRemoteMessage`. Data values must be
 * strings, so the fields travel as one JSON string.
 */
export function fcmCallMessage(fields: CallKitPushFields): {
  data: Record<string, string>;
  android: { priority: 'high'; ttl: string };
} {
  const payload = createCallKitPushPayload(fields);
  return {
    data: { meetCallKit: JSON.stringify(payload.meetCallKit) },
    android: { priority: 'high', ttl: fields.type === 'incoming' ? '30s' : '0s' },
  };
}
