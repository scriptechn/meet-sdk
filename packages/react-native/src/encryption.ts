import { gcm } from '@noble/ciphers/aes.js';
import { ecdh, weierstrass } from '@noble/curves/abstract/weierstrass.js';
import { p256 } from '@noble/curves/nist.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { setEnvelopeCrypto, type EnvelopeCrypto } from '@scriptechn/meet-protocol';

export interface MeetEncryptionOptions {
  /**
   * The phone's secure random generator, e.g. `getRandomValues` from `expo-crypto`. Optional when
   * the app already has a global `crypto.getRandomValues`.
   */
  readonly getRandomValues?: (array: Uint8Array) => Uint8Array;
}

/** Stands in for `CryptoKey`: raw bytes that only this module reads. */
interface RawKey {
  readonly raw: Uint8Array;
}

const rawOf = (key: unknown): Uint8Array => (key as RawKey).raw;

function toBytes(source: unknown): Uint8Array {
  if (source instanceof Uint8Array) return source;
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  return new Uint8Array(source as ArrayBuffer);
}

const toBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer as ArrayBuffer;

interface GcmParams {
  readonly iv: unknown;
  readonly additionalData?: unknown;
}

function cipherFor(params: GcmParams, key: unknown) {
  const { iv, additionalData } = params;
  return gcm(rawOf(key), toBytes(iv), additionalData ? toBytes(additionalData) : undefined);
}

/** Only what message envelopes use: ECDH on P-256, HKDF-SHA256 and AES-256-GCM. */
function createEnvelopeCrypto(random: (array: Uint8Array) => Uint8Array): EnvelopeCrypto {
  // noble's own p256 looks for a global `crypto` to blind secret keys with, and goes without if there
  // is none. This one always has the phone's generator.
  const randomBytes = (length = 32) => random(new Uint8Array(length));
  const curve = ecdh(weierstrass(p256.Point.CURVE(), { randomBytes }), { randomBytes });
  const subtle = {
    async generateKey() {
      const secretKey = curve.utils.randomSecretKey();
      return {
        privateKey: { raw: secretKey },
        publicKey: { raw: curve.getPublicKey(secretKey, false) },
      };
    },
    async exportKey(_format: string, key: unknown) {
      return toBuffer(rawOf(key));
    },
    async importKey(_format: string, data: unknown) {
      return { raw: toBytes(data).slice() };
    },
    async deriveBits(params: { readonly public: unknown }, privateKey: unknown) {
      // WebCrypto's result is the x coordinate, without the point's one-byte prefix
      return toBuffer(curve.getSharedSecret(rawOf(privateKey), rawOf(params.public)).slice(1, 33));
    },
    async deriveKey(params: { readonly salt: unknown; readonly info: unknown }, base: unknown) {
      return { raw: hkdf(sha256, rawOf(base), toBytes(params.salt), toBytes(params.info), 32) };
    },
    async encrypt(params: GcmParams, key: unknown, data: unknown) {
      return toBuffer(cipherFor(params, key).encrypt(toBytes(data)));
    },
    async decrypt(params: GcmParams, key: unknown, data: unknown) {
      return toBuffer(cipherFor(params, key).decrypt(toBytes(data)));
    },
  };
  return {
    subtle: subtle as unknown as EnvelopeCrypto['subtle'],
    getRandomValues: random,
  };
}

/**
 * Turns on chat encryption in a React Native app, whose JavaScript engine has no WebCrypto. Call it
 * once when the app starts, before the first `join`:
 *
 * ```ts
 * import { getRandomValues } from 'expo-crypto';
 * import { setupMeetEncryption } from '@scriptechn/meet-react-native/encryption';
 *
 * setupMeetEncryption({ getRandomValues });
 * ```
 *
 * Does nothing where WebCrypto already exists, for example through `react-native-quick-crypto`.
 */
export function setupMeetEncryption(options: MeetEncryptionOptions = {}): void {
  if (globalThis.crypto?.subtle) return;
  const globalCrypto = globalThis.crypto as Crypto | undefined;
  const random =
    options.getRandomValues ??
    (globalCrypto?.getRandomValues
      ? (array: Uint8Array) => globalCrypto.getRandomValues(array as Uint8Array<ArrayBuffer>)
      : null);
  if (!random) {
    throw new Error(
      'setupMeetEncryption needs a secure random generator: pass getRandomValues from expo-crypto.',
    );
  }
  setEnvelopeCrypto(createEnvelopeCrypto(random));
}
