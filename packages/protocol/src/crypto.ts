import { z } from 'zod';

/**
 * Client <-> Server app-layer envelope encryption using ECDH (P-256) + HKDF-SHA256 + AES-256-GCM.
 * Works identically on Node 22+, Bun, modern browsers, and React Native, which has no WebCrypto of its
 * own: there `@scriptechn/meet-react-native/encryption` supplies one through `setEnvelopeCrypto`.
 *
 * This protects chat & plugin message payloads inside WebSocket frames so reverse proxies and WAF logs
 * never see plaintext PHI, while allowing the host's backend callbacks to receive decrypted messages.
 * Combine with `redisEncryptionKey` on `@scriptechn/meet-server` to also encrypt Redis history and Pub/Sub.
 */
export const EncryptedEnvelopeSchema = z.object({
  v: z.literal(1),
  alg: z.literal('AES-256-GCM'),
  kid: z.string().min(1).max(128),
  iv: z.string().min(1), // base64url (12 bytes)
  ct: z.string().min(1), // base64url (ciphertext + 16-byte GCM tag)
  aad: z.string().optional(), // optional authenticated context (e.g. roomId)
});

export type EncryptedEnvelope = z.infer<typeof EncryptedEnvelopeSchema>;

const HKDF_INFO = new TextEncoder().encode('scriptechn-meet-sdk-envelope-v1');

/** The part of WebCrypto that envelopes need. */
export interface EnvelopeCrypto {
  readonly subtle: Pick<
    SubtleCrypto,
    'generateKey' | 'exportKey' | 'importKey' | 'deriveBits' | 'deriveKey' | 'encrypt' | 'decrypt'
  >;
  getRandomValues(array: Uint8Array): Uint8Array;
}

let suppliedCrypto: EnvelopeCrypto | null = null;

/** Supplies WebCrypto on a runtime without it. `null` goes back to `globalThis.crypto`. */
export function setEnvelopeCrypto(crypto: EnvelopeCrypto | null): void {
  suppliedCrypto = crypto;
}

/** Whether envelopes can be encrypted on this runtime. */
export function hasEnvelopeCrypto(): boolean {
  return Boolean(suppliedCrypto ?? globalThis.crypto?.subtle);
}

function getCrypto(): EnvelopeCrypto {
  if (suppliedCrypto) return suppliedCrypto;
  if (!globalThis.crypto?.subtle) {
    throw new Error('WebCrypto subtle API is required for envelope encryption');
  }
  return globalThis.crypto as EnvelopeCrypto;
}

function getSubtle(): EnvelopeCrypto['subtle'] {
  return getCrypto().subtle;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export interface EcdhKeyPairBundle {
  privateKey: CryptoKey;
  publicKeyRaw: string; // base64url raw uncompressed P-256 point (65 bytes)
}

export async function generateEcdhKeyPair(): Promise<EcdhKeyPairBundle> {
  const subtle = getSubtle();
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  return {
    privateKey: pair.privateKey,
    publicKeyRaw: toBase64Url(raw),
  };
}

export async function deriveSessionAesKey(params: {
  privateKey: CryptoKey;
  peerPublicKeyRaw: string;
  salt: string; // e.g. `${roomId}:${sessionId}`
}): Promise<CryptoKey> {
  const subtle = getSubtle();
  const peerRaw = fromBase64Url(params.peerPublicKeyRaw);
  const peerPub = await subtle.importKey(
    'raw',
    peerRaw.buffer as ArrayBuffer,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  const sharedBits = await subtle.deriveBits(
    { name: 'ECDH', public: peerPub },
    params.privateKey,
    256,
  );

  const hkdfBase = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  const saltBytes = new TextEncoder().encode(params.salt);

  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes,
      info: HKDF_INFO,
    },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptEnvelope<T>(params: {
  key: CryptoKey;
  kid: string;
  payload: T;
  aad?: string;
}): Promise<EncryptedEnvelope> {
  const subtle = getSubtle();
  const iv = new Uint8Array(12);
  getCrypto().getRandomValues(iv);

  const plaintext = new TextEncoder().encode(JSON.stringify(params.payload));
  const aadBytes = params.aad ? new TextEncoder().encode(params.aad) : undefined;

  const encrypted = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      ...(aadBytes ? { additionalData: aadBytes } : {}),
    },
    params.key,
    plaintext,
  );

  return {
    v: 1,
    alg: 'AES-256-GCM',
    kid: params.kid,
    iv: toBase64Url(iv),
    ct: toBase64Url(new Uint8Array(encrypted)),
    ...(params.aad ? { aad: params.aad } : {}),
  };
}

export async function importAesGcmKey(rawKey32Bytes: Uint8Array): Promise<CryptoKey> {
  if (rawKey32Bytes.byteLength !== 32) {
    throw new Error('AES-256-GCM key must be exactly 32 bytes');
  }
  const subtle = getSubtle();
  return subtle.importKey(
    'raw',
    rawKey32Bytes.buffer.slice(rawKey32Bytes.byteOffset, rawKey32Bytes.byteOffset + 32) as ArrayBuffer,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function decryptEnvelope<T = unknown>(params: {
  key: CryptoKey;
  envelope: EncryptedEnvelope;
  expectedAad?: string;
}): Promise<T> {
  const subtle = getSubtle();
  if (params.expectedAad && params.envelope.aad !== params.expectedAad) {
    throw new Error('Envelope AAD mismatch');
  }

  const iv = fromBase64Url(params.envelope.iv);
  const ct = fromBase64Url(params.envelope.ct);
  const aadBytes = params.envelope.aad ? new TextEncoder().encode(params.envelope.aad) : undefined;

  const decrypted = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: iv.buffer as ArrayBuffer,
      ...(aadBytes ? { additionalData: aadBytes } : {}),
    },
    params.key,
    ct.buffer as ArrayBuffer,
  );

  return JSON.parse(new TextDecoder().decode(decrypted)) as T;
}
