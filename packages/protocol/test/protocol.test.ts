import { describe, expect, test } from 'bun:test';
import {
  ACTION_POLICY,
  ActiveSpeakerEventSchema,
  ChatMessageSchema,
  ChatPlaintextPayloadSchema,
  ChatReplyPreviewSchema,
  ChatSendPayloadSchema,
  ChatTypingEventSchema,
  ChatTypingPayloadSchema,
  ClientActionSchema,
  DEFAULT_UPLOAD_POLICY,
  ServerEventNameSchema,
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  isActionAuthorized,
  sanitizeFileName,
} from '../src/index.js';

describe('Default-deny authorization policy', () => {
  test('every ClientAction has an explicit policy entry', () => {
    for (const action of ClientActionSchema.options) {
      expect(ACTION_POLICY[action]).toBeDefined();
    }
  });

  test('denies moderation & recording to participants without permissions', () => {
    const patientPerms = ['media:audio', 'media:video', 'chat:send'] as const;
    for (const action of [
      'moderator.kickPeer',
      'moderator.closeRoom',
      'moderator.mutePeer',
      'room.lock',
      'room.unlock',
      'recording.start',
      'recording.stop',
      'lobby.admit',
      'chat.requestUpload',
      'plugin.send',
    ] as const) {
      const res = isActionAuthorized({ action, state: 'joined', permissions: patientPerms });
      expect(res.allowed).toBe(false);
    }
  });

  test('denies lobby peers from media/chat/moderation actions', () => {
    const res = isActionAuthorized({
      action: 'media.createTransport',
      state: 'lobby',
      permissions: ['media:audio', 'media:video'],
    });
    expect(res.allowed).toBe(false);
  });

  test('pre_join rejects already-joined or lobby connections (C2)', () => {
    expect(isActionAuthorized({ action: 'session.join', state: 'unauthenticated', permissions: [] }).allowed).toBe(true);
    expect(isActionAuthorized({ action: 'session.join', state: 'joined', permissions: [] }).allowed).toBe(false);
    expect(isActionAuthorized({ action: 'session.resume', state: 'lobby', permissions: [] }).allowed).toBe(false);
  });

  test('checks media.produce dynamically by source', () => {
    const ok = isActionAuthorized({
      action: 'media.produce',
      state: 'joined',
      permissions: ['media:audio'],
      mediaSource: 'mic',
    });
    expect(ok.allowed).toBe(true);

    const denied = isActionAuthorized({
      action: 'media.produce',
      state: 'joined',
      permissions: ['media:audio'],
      mediaSource: 'screen',
    });
    expect(denied.allowed).toBe(false);
  });
});

describe('Client <-> Server ECDH + AES-256-GCM envelope encryption', () => {
  test('round-trips payload and detects AAD or ciphertext tampering', async () => {
    const clientPair = await generateEcdhKeyPair();
    const serverPair = await generateEcdhKeyPair();
    const salt = 'room-42:sess-1';

    const clientKey = await deriveSessionAesKey({
      privateKey: clientPair.privateKey,
      peerPublicKeyRaw: serverPair.publicKeyRaw,
      salt,
    });
    const serverKey = await deriveSessionAesKey({
      privateKey: serverPair.privateKey,
      peerPublicKeyRaw: clientPair.publicKeyRaw,
      salt,
    });

    const envelope = await encryptEnvelope({
      key: clientKey,
      kid: 'sess-1',
      payload: { text: 'Take 500mg amoxicillin twice daily', attachments: [] },
      aad: 'room-42',
    });

    const decrypted = await decryptEnvelope<{ text: string }>({
      key: serverKey,
      envelope,
      expectedAad: 'room-42',
    });
    expect(decrypted.text).toBe('Take 500mg amoxicillin twice daily');

    // AAD mismatch must fail
    await expect(
      decryptEnvelope({ key: serverKey, envelope, expectedAad: 'room-999' }),
    ).rejects.toThrow();

    // Tampered ciphertext must fail GCM authentication
    const tampered = { ...envelope, ct: envelope.ct.slice(0, -2) + 'AA' };
    await expect(
      decryptEnvelope({ key: serverKey, envelope: tampered, expectedAad: 'room-42' }),
    ).rejects.toThrow();
  });
});

describe('Storage helpers', () => {
  test('sanitizes path traversal and disallowed filename characters', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('lab<script>report.pdf')).toBe('lab_script_report.pdf');
    expect(sanitizeFileName('...hidden.png')).toBe('hidden.png');
    expect(DEFAULT_UPLOAD_POLICY.allowedMimeTypes).not.toContain('text/html');
    expect(DEFAULT_UPLOAD_POLICY.allowedMimeTypes).not.toContain('image/svg+xml');
  });
});

describe('ActiveSpeakerEventSchema', () => {
  test('supports legacy { peerId } and extended { peerId, volume, levels } payloads', () => {
    expect(ActiveSpeakerEventSchema.parse({ peerId: 'peer-1' })).toEqual({ peerId: 'peer-1' });
    expect(ActiveSpeakerEventSchema.parse({ peerId: null })).toEqual({ peerId: null });
    expect(
      ActiveSpeakerEventSchema.parse({
        peerId: 'peer-1',
        volume: -20,
        levels: { 'peer-1': 0.78, 'peer-2': 0.25 },
      }),
    ).toEqual({
      peerId: 'peer-1',
      volume: -20,
      levels: { 'peer-1': 0.78, 'peer-2': 0.25 },
    });
    expect(
      ActiveSpeakerEventSchema.safeParse({
        peerId: 'peer-1',
        levels: { 'peer-1': 1.5 },
      }).success,
    ).toBe(false);
  });
});

describe('Rich chat wire protocol (replyTo + chat.typing)', () => {
  test('chat.typing requires chat:send permission and joined state', () => {
    expect(ClientActionSchema.options).toContain('chat.typing');
    expect(ServerEventNameSchema.options).toContain('chat.typing');
    expect(ServerEventNameSchema.options).toContain('media.producerScore');
    expect(ACTION_POLICY['chat.typing']).toEqual({ kind: 'permission', permission: 'chat:send' });

    expect(
      isActionAuthorized({
        action: 'chat.typing',
        state: 'joined',
        permissions: ['chat:send'],
      }).allowed,
    ).toBe(true);

    expect(
      isActionAuthorized({
        action: 'chat.typing',
        state: 'joined',
        permissions: ['media:audio'],
      }).allowed,
    ).toBe(false);

    expect(
      isActionAuthorized({
        action: 'chat.typing',
        state: 'lobby',
        permissions: ['chat:send'],
      }).allowed,
    ).toBe(false);
  });

  test('validates ChatReplyPreview, optional replyTo on messages/payloads, and ChatTyping schemas', () => {
    const replyPreview = ChatReplyPreviewSchema.parse({
      messageId: 'msg-100',
      senderDisplayName: 'Dr. Ada',
      textPreview: 'Please take 500mg twice daily',
      attachmentCount: 1,
    });
    expect(replyPreview.messageId).toBe('msg-100');

    // Backwards-compatible message without replyTo
    const legacyMsg = ChatMessageSchema.parse({
      messageId: 'msg-1',
      roomId: 'room-1',
      senderPeerId: 'peer-1',
      senderParticipantId: 'user-1',
      senderDisplayName: 'Dr. Ada',
      text: 'Hello',
      createdAt: 1700000000000,
    });
    expect(legacyMsg.replyTo).toBeUndefined();

    // Rich message with replyTo
    const replyMsg = ChatMessageSchema.parse({
      messageId: 'msg-2',
      roomId: 'room-1',
      senderPeerId: 'peer-2',
      senderParticipantId: 'user-2',
      senderDisplayName: 'Patient Sam',
      text: 'Got it, thanks!',
      replyTo: replyPreview,
      createdAt: 1700000001000,
    });
    expect(replyMsg.replyTo).toEqual(replyPreview);

    expect(
      ChatSendPayloadSchema.parse({ text: 'Reply', replyTo: replyPreview }).replyTo,
    ).toEqual(replyPreview);
    expect(
      ChatPlaintextPayloadSchema.parse({ text: 'Reply', replyTo: replyPreview }).replyTo,
    ).toEqual(replyPreview);

    // Rejects overly long textPreview (> 240 chars)
    expect(
      ChatReplyPreviewSchema.safeParse({
        messageId: 'msg-1',
        senderDisplayName: 'Dr. Ada',
        textPreview: 'a'.repeat(241),
      }).success,
    ).toBe(false);

    expect(ChatTypingPayloadSchema.parse({ isTyping: true })).toEqual({ isTyping: true });
    expect(ChatTypingPayloadSchema.safeParse({ isTyping: 'yes' }).success).toBe(false);

    const typingEvt = ChatTypingEventSchema.parse({
      peerId: 'peer-2',
      participantId: 'user-2',
      displayName: 'Patient Sam',
      isTyping: true,
      timestamp: 1700000002000,
    });
    expect(typingEvt.isTyping).toBe(true);
  });
});
