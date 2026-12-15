import crypto from 'node:crypto';
import {
  MeetProtocolError,
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  type EncryptedEnvelope,
} from '@scriptechn/meet-protocol';
import type { EncryptionMode } from './types.js';

export interface ActiveCryptoSession {
  keyId: string;
  aesKey: CryptoKey;
  serverPublicKey: string;
  roomId: string;
  sessionId: string;
  createdAt: number;
}

/**
 * Manages per-connection ephemeral ECDH (P-256) + HKDF-SHA256 + AES-256-GCM envelope crypto.
 * Keys remain strictly in memory on the pod holding the WebSocket (never persisted in Redis
 * and never logged), providing forward secrecy across reconnects and pod restarts.
 */
export class CryptoSessionManager {
  readonly mode: EncryptionMode;

  constructor(mode: EncryptionMode = 'optional') {
    this.mode = mode;
  }

  async establishSession(params: {
    roomId: string;
    sessionId: string;
    clientPublicKey: string;
  }): Promise<ActiveCryptoSession> {
    if (this.mode === 'disabled') {
      throw new MeetProtocolError('FORBIDDEN', 'Envelope encryption is disabled on this server');
    }

    const serverKeyPair = await generateEcdhKeyPair();
    const salt = `${params.roomId}:${params.sessionId}`;

    let aesKey: CryptoKey;
    try {
      aesKey = await deriveSessionAesKey({
        privateKey: serverKeyPair.privateKey,
        peerPublicKeyRaw: params.clientPublicKey,
        salt,
      });
    } catch {
      throw new MeetProtocolError('INVALID_PAYLOAD', 'Invalid client ECDH public key');
    }

    const keyId = `k_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

    return {
      keyId,
      aesKey,
      serverPublicKey: serverKeyPair.publicKeyRaw,
      roomId: params.roomId,
      sessionId: params.sessionId,
      createdAt: Date.now(),
    };
  }

  async decrypt<T = unknown>(
    session: ActiveCryptoSession | undefined,
    envelope: EncryptedEnvelope,
    roomId: string,
  ): Promise<T> {
    if (this.mode === 'disabled') {
      throw new MeetProtocolError('DECRYPTION_FAILED', 'Envelope encryption is disabled');
    }
    if (!session) {
      throw new MeetProtocolError(
        'DECRYPTION_FAILED',
        'No active encryption session; perform key exchange first',
      );
    }
    if (envelope.kid !== session.keyId) {
      throw new MeetProtocolError('DECRYPTION_FAILED', 'Encryption key ID mismatch');
    }

    try {
      return await decryptEnvelope<T>({
        key: session.aesKey,
        envelope,
        expectedAad: roomId,
      });
    } catch {
      throw new MeetProtocolError('DECRYPTION_FAILED', 'Failed to decrypt envelope');
    }
  }

  async encrypt<T>(session: ActiveCryptoSession, payload: T): Promise<EncryptedEnvelope> {
    return encryptEnvelope<T>({
      key: session.aesKey,
      kid: session.keyId,
      payload,
      aad: session.roomId,
    });
  }
}
