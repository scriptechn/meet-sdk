import { z } from 'zod';
import {
  ACTION_POLICY,
  ChatGetHistoryPayloadSchema,
  ChatKeyExchangePayloadSchema,
  ChatRequestDownloadPayloadSchema,
  ChatRequestUploadPayloadSchema,
  ChatSendPayloadSchema,
  ChatTypingPayloadSchema,
  ClientActionSchema,
  ConnectTransportPayloadSchema,
  ConsumePayloadSchema,
  ConsumerIdPayloadSchema,
  CreateTransportPayloadSchema,
  MeetProtocolError,
  PluginSendPayloadSchema,
  ProducePayloadSchema,
  ProducerIdPayloadSchema,
  RecordingConsentPayloadSchema,
  RecordingStartPayloadSchema,
  RestartIcePayloadSchema,
  SessionJoinPayloadSchema,
  SessionResumePayloadSchema,
  GetProducerLossPayloadSchema,
  SetAudioOnlyPayloadSchema,
  SetConsumerPreferredLayersPayloadSchema,
  SetConsumerPriorityPayloadSchema,
  SetRtpCapabilitiesPayloadSchema,
  TargetPeerPayloadSchema,
  WireRequestFrameSchema,
  isActionAuthorized,
  type ClientAction,
  type MediaSource,
  type Permission,
  type WireRequestFrame,
} from '@scriptechn/meet-protocol';
import type { RateLimitConfig } from './types.js';

const EmptyPayloadSchema = z.object({}).passthrough().optional().default({});
const RecordingStopPayloadSchema = z
  .object({
    recordingId: z.string().min(1).optional(),
  })
  .optional()
  .default({});

/**
 * Exhaustive payload validation map for every ClientAction.
 * TypeScript enforces that every action in ClientActionSchema is explicitly validated.
 */
export const ACTION_PAYLOAD_SCHEMAS: Record<ClientAction, z.ZodTypeAny> = {
  'session.join': SessionJoinPayloadSchema,
  'session.resume': SessionResumePayloadSchema,
  'session.leave': EmptyPayloadSchema,
  'session.heartbeat': EmptyPayloadSchema,

  'media.getRouterRtpCapabilities': EmptyPayloadSchema,
  'media.setRtpCapabilities': SetRtpCapabilitiesPayloadSchema,
  'media.createTransport': CreateTransportPayloadSchema,
  'media.connectTransport': ConnectTransportPayloadSchema,
  'media.restartIce': RestartIcePayloadSchema,
  'media.produce': ProducePayloadSchema,
  'media.closeProducer': ProducerIdPayloadSchema,
  'media.pauseProducer': ProducerIdPayloadSchema,
  'media.resumeProducer': ProducerIdPayloadSchema,
  'media.consume': ConsumePayloadSchema,
  'media.resumeConsumer': ConsumerIdPayloadSchema,
  'media.pauseConsumer': ConsumerIdPayloadSchema,
  'media.setConsumerPreferredLayers': SetConsumerPreferredLayersPayloadSchema,
  'media.setConsumerPriority': SetConsumerPriorityPayloadSchema,
  'media.requestConsumerKeyFrame': ConsumerIdPayloadSchema,
  'media.setAudioOnly': SetAudioOnlyPayloadSchema,
  'media.getProducerLoss': GetProducerLossPayloadSchema,

  'chat.keyExchange': ChatKeyExchangePayloadSchema,
  'chat.requestUpload': ChatRequestUploadPayloadSchema,
  'chat.send': ChatSendPayloadSchema,
  'chat.typing': ChatTypingPayloadSchema,
  'chat.getHistory': ChatGetHistoryPayloadSchema.optional().default({ limit: 100 }),
  'chat.requestDownload': ChatRequestDownloadPayloadSchema,

  'plugin.send': PluginSendPayloadSchema,

  'recording.start': RecordingStartPayloadSchema.optional().default({}),
  'recording.stop': RecordingStopPayloadSchema,
  'recording.respondConsent': RecordingConsentPayloadSchema,

  'room.lock': EmptyPayloadSchema,
  'room.unlock': EmptyPayloadSchema,
  'lobby.admit': TargetPeerPayloadSchema,
  'lobby.reject': TargetPeerPayloadSchema,
  'moderator.mutePeer': TargetPeerPayloadSchema,
  'moderator.stopPeerVideo': TargetPeerPayloadSchema,
  'moderator.kickPeer': TargetPeerPayloadSchema,
  'moderator.closeRoom': EmptyPayloadSchema,
};

const MESSAGE_RATE_LIMITED_ACTIONS = new Set<ClientAction>([
  'chat.send',
  'chat.requestUpload',
  'plugin.send',
]);

export class TokenBucket {
  private tokens: number;
  private lastRefillAt: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
  ) {
    this.tokens = capacity;
    this.lastRefillAt = Date.now();
  }

  consume(cost = 1): boolean {
    const now = Date.now();
    const elapsedSeconds = Math.max(0, (now - this.lastRefillAt) / 1000);
    if (elapsedSeconds > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.refillPerSecond);
      this.lastRefillAt = now;
    }
    if (this.tokens < cost) {
      return false;
    }
    this.tokens -= cost;
    return true;
  }
}

export class ConnectionRateLimiter {
  private readonly rpcBucket: TokenBucket;
  private readonly messageBucket: TokenBucket;

  constructor(config?: RateLimitConfig) {
    this.rpcBucket = new TokenBucket(
      config?.rpcCapacity ?? 60,
      config?.rpcRefillPerSecond ?? 20,
    );
    this.messageBucket = new TokenBucket(
      config?.messageCapacity ?? 15,
      config?.messageRefillPerSecond ?? 3,
    );
  }

  check(action: ClientAction): boolean {
    if (!this.rpcBucket.consume(1)) {
      return false;
    }
    if (MESSAGE_RATE_LIMITED_ACTIONS.has(action) && !this.messageBucket.consume(1)) {
      return false;
    }
    return true;
  }
}

export type ParseWireRequestResult =
  | { ok: true; frame: WireRequestFrame }
  | { ok: false; id?: string; error: MeetProtocolError };

export function parseWireRequest(rawText: string): ParseWireRequestResult {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      error: new MeetProtocolError('INVALID_PAYLOAD', 'Malformed JSON frame'),
    };
  }

  if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
    return {
      ok: false,
      error: new MeetProtocolError('INVALID_PAYLOAD', 'Wire frame must be a JSON object'),
    };
  }

  const obj = parsedJson as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.length > 0 && obj.id.length <= 128 ? obj.id : undefined;

  if (obj.type !== 'req' || !id) {
    return {
      ok: false,
      id,
      error: new MeetProtocolError('INVALID_PAYLOAD', 'Invalid request frame header'),
    };
  }

  const isCloseConsumer = obj.action === 'media.closeConsumer';
  const actionCheck = isCloseConsumer
    ? { success: true as const }
    : ClientActionSchema.safeParse(obj.action);
  if (!actionCheck.success) {
    return {
      ok: false,
      id,
      error: new MeetProtocolError('UNKNOWN_ACTION', `Unknown action`),
    };
  }

  if (isCloseConsumer) {
    return {
      ok: true,
      frame: {
        type: 'req',
        id,
        action: 'media.closeConsumer' as unknown as ClientAction,
        data: obj.data,
      },
    };
  }

  const frameCheck = WireRequestFrameSchema.safeParse(parsedJson);
  if (!frameCheck.success) {
    return {
      ok: false,
      id,
      error: new MeetProtocolError('INVALID_PAYLOAD', 'Request frame failed schema validation'),
    };
  }

  return { ok: true, frame: frameCheck.data };
}

export function authorizeAndValidateAction(params: {
  frame: WireRequestFrame;
  state: 'unauthenticated' | 'lobby' | 'joined';
  permissions: readonly Permission[];
  rateLimiter: ConnectionRateLimiter;
}): { payload: unknown } {
  const { frame, state, permissions, rateLimiter } = params;

  if (!rateLimiter.check(frame.action)) {
    throw new MeetProtocolError('RATE_LIMITED', 'Rate limit exceeded');
  }

  const actionName = frame.action as string;
  const isCloseConsumer = actionName === 'media.closeConsumer';
  const rule = isCloseConsumer ? ({ kind: 'member' } as const) : ACTION_POLICY[frame.action];
  if (!rule) {
    throw new MeetProtocolError('UNKNOWN_ACTION', 'Unknown action');
  }

  // Pre-check authentication & static permissions before validating payload details
  // so unauthenticated/lobby/unauthorized callers never probe payload schemas.
  if (isCloseConsumer) {
    if (state !== 'joined') {
      throw new MeetProtocolError(
        state === 'unauthenticated' ? 'UNAUTHORIZED' : 'FORBIDDEN',
        'NOT_JOINED',
      );
    }
  } else if (rule.kind !== 'media_source') {
    const auth = isActionAuthorized({
      action: frame.action,
      state,
      permissions,
    });
    if (!auth.allowed) {
      throw new MeetProtocolError(
        state === 'unauthenticated' ? 'UNAUTHORIZED' : 'FORBIDDEN',
        auth.reason,
      );
    }
  } else if (state !== 'joined') {
    throw new MeetProtocolError(
      state === 'unauthenticated' ? 'UNAUTHORIZED' : 'FORBIDDEN',
      'NOT_JOINED',
    );
  }

  // Strictly validate payload with the exact protocol Zod schema
  const schema = isCloseConsumer ? ConsumerIdPayloadSchema : ACTION_PAYLOAD_SCHEMAS[frame.action];
  const parsed = schema.safeParse(frame.data ?? {});
  if (!parsed.success) {
    throw new MeetProtocolError('INVALID_PAYLOAD', 'Invalid request payload', {
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    });
  }

  // Dynamic media source permission check (media:audio / media:video / media:screen)
  if (rule.kind === 'media_source') {
    const mediaSource = (parsed.data as { source?: MediaSource }).source;
    const auth = isActionAuthorized({
      action: frame.action,
      state,
      permissions,
      mediaSource,
    });
    if (!auth.allowed) {
      throw new MeetProtocolError('FORBIDDEN', auth.reason);
    }
  }

  return { payload: parsed.data };
}
