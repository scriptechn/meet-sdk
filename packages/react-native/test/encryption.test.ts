import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  hasEnvelopeCrypto,
  importAesGcmKey,
  setEnvelopeCrypto,
} from '@scriptechn/meet-protocol';
import { setupMeetEncryption } from '../src/encryption.js';

const webCrypto = globalThis.crypto;
const getRandomValues = (array: Uint8Array) =>
  webCrypto.getRandomValues(array as Uint8Array<ArrayBuffer>);

function setGlobalCrypto(value: unknown): void {
  Object.defineProperty(globalThis, 'crypto', { value, configurable: true, writable: true });
}

/** Runs one side as the phone (no WebCrypto, our replacement) or as the server (WebCrypto). */
async function on<T>(side: 'phone' | 'server', work: () => Promise<T>): Promise<T> {
  setGlobalCrypto(side === 'phone' ? undefined : webCrypto);
  setEnvelopeCrypto(null);
  if (side === 'phone') setupMeetEncryption({ getRandomValues });
  return work();
}

beforeEach(() => setEnvelopeCrypto(null));
afterEach(() => {
  setGlobalCrypto(webCrypto);
  setEnvelopeCrypto(null);
});

describe('setupMeetEncryption', () => {
  test('a phone without WebCrypto and a real server read each other', async () => {
    const salt = 'visit-101:sess-1';
    for (let round = 0; round < 10; round += 1) {
      const phonePair = await on('phone', generateEcdhKeyPair);
      const serverPair = await on('server', generateEcdhKeyPair);
      const phoneKey = await on('phone', () =>
        deriveSessionAesKey({
          privateKey: phonePair.privateKey,
          peerPublicKeyRaw: serverPair.publicKeyRaw,
          salt,
        }),
      );
      const serverKey = await on('server', () =>
        deriveSessionAesKey({
          privateKey: serverPair.privateKey,
          peerPublicKeyRaw: phonePair.publicKeyRaw,
          salt,
        }),
      );
      const payload = { text: `رسالة ${round} 🩺`, attachments: [] };
      for (const [from, to] of [
        ['phone', 'server'],
        ['server', 'phone'],
      ] as const) {
        const keyOf = (side: 'phone' | 'server') => (side === 'phone' ? phoneKey : serverKey);
        const envelope = await on(from, () =>
          encryptEnvelope({ key: keyOf(from), kid: 'sess-1', payload, aad: 'visit-101' }),
        );
        expect(
          await on(to, () =>
            decryptEnvelope<typeof payload>({
              key: keyOf(to),
              envelope,
              expectedAad: 'visit-101',
            }),
          ),
        ).toEqual(payload);
      }
    }
  });

  test('the phone refuses a message that was changed, or that belongs to another room', async () => {
    await on('phone', async () => {
      const key = await importAesGcmKey(getRandomValues(new Uint8Array(32)));
      const envelope = await encryptEnvelope({ key, kid: 'k', payload: 'hi', aad: 'room-1' });
      expect(await decryptEnvelope<string>({ key, envelope, expectedAad: 'room-1' })).toBe('hi');
      const first = envelope.ct[0] === 'A' ? 'B' : 'A';
      await expect(
        decryptEnvelope({ key, envelope: { ...envelope, ct: first + envelope.ct.slice(1) } }),
      ).rejects.toThrow();
      await expect(
        decryptEnvelope({ key, envelope: { ...envelope, aad: 'room-2' } }),
      ).rejects.toThrow();
      const again = await encryptEnvelope({ key, kid: 'k', payload: 'hi', aad: 'room-1' });
      expect(again.iv).not.toBe(envelope.iv);
    });
  });

  test('a public key that is not on the curve is refused', async () => {
    const pair = await on('phone', generateEcdhKeyPair);
    const forged = Buffer.alloc(65, 1);
    forged[0] = 4;
    await expect(
      on('phone', () =>
        deriveSessionAesKey({
          privateKey: pair.privateKey,
          peerPublicKeyRaw: forged.toString('base64url'),
          salt: 's',
        }),
      ),
    ).rejects.toThrow();
  });

  test('needs a secure random generator, and leaves an existing WebCrypto alone', () => {
    setGlobalCrypto(undefined);
    expect(hasEnvelopeCrypto()).toBe(false);
    expect(() => setupMeetEncryption()).toThrow('getRandomValues');
    expect(hasEnvelopeCrypto()).toBe(false);

    setGlobalCrypto({ getRandomValues });
    setupMeetEncryption();
    expect(hasEnvelopeCrypto()).toBe(true);

    setEnvelopeCrypto(null);
    setGlobalCrypto(webCrypto);
    let used = false;
    setupMeetEncryption({
      getRandomValues: (array) => {
        used = true;
        return array;
      },
    });
    return generateEcdhKeyPair().then(() => expect(used).toBe(false));
  });
});
