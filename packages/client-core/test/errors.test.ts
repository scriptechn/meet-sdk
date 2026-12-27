import { afterEach, describe, expect, test } from 'bun:test';
import { MeetProtocolError } from '@scriptechn/meet-protocol';
import {
  MeetClient,
  UploadCancelledError,
  UploadRejectedError,
  defaultFileUploader,
  isHostWorded,
  isMeetSdkError,
  type SignalingTransport,
} from '../src/index.js';

const originalFetch = globalThis.fetch;
const globals = globalThis as { XMLHttpRequest?: unknown };
const originalXhr = globals.XMLHttpRequest;

afterEach(() => {
  globalThis.fetch = originalFetch;
  globals.XMLHttpRequest = originalXhr;
});

function upload(): Promise<void> {
  return defaultFileUploader({
    url: 'https://files.example/upload',
    method: 'PUT',
    headers: {},
    body: new Uint8Array([1, 2, 3]),
    totalBytes: 3,
    onProgress: () => {},
    signal: new AbortController().signal,
  } as unknown as Parameters<typeof defaultFileUploader>[0]);
}

const REFUSAL = JSON.stringify({ code: 'file_type_not_allowed', message: 'نوع الملف غير مسموح' });

function expectRefusal(err: unknown): void {
  expect(err).toBeInstanceOf(UploadRejectedError);
  const refusal = err as UploadRejectedError;
  expect(refusal.status).toBe(415);
  expect(refusal.body).toBe(REFUSAL);
  expect(refusal.data).toEqual(JSON.parse(REFUSAL));
}

describe('MS-11: a refused upload carries the answer', () => {
  test('with fetch', async () => {
    globals.XMLHttpRequest = undefined;
    globalThis.fetch = (async () => new Response(REFUSAL, { status: 415 })) as unknown as typeof fetch;
    expectRefusal(await upload().catch((e: unknown) => e));
  });

  test('with XMLHttpRequest', async () => {
    globals.XMLHttpRequest = class {
      upload = { onprogress: null };
      status = 415;
      responseText = REFUSAL;
      onload: (() => void) | null = null;
      open(): void {}
      setRequestHeader(): void {}
      abort(): void {}
      send(): void {
        queueMicrotask(() => this.onload?.());
      }
    };
    expectRefusal(await upload().catch((e: unknown) => e));
  });

  test('a body that is not JSON has no data', () => {
    expect(new UploadRejectedError(413, '<html>').data).toBeUndefined();
  });
});

describe("MS-13: telling the SDK's errors from the host's", () => {
  test('by name and code, never by code alone', () => {
    expect(isMeetSdkError(new MeetProtocolError('ROOM_FULL', 'Room is full'))).toBe(true);
    expect(isMeetSdkError(new UploadRejectedError(500, ''))).toBe(true);
    expect(isMeetSdkError(new UploadCancelledError())).toBe(true);
    expect(isMeetSdkError(new Error('الموعد لم يبدأ بعد'))).toBe(false);
    expect(isMeetSdkError(Object.assign(new Error('host'), { code: 'VISIT_CLOSED' }))).toBe(false);
    expect(isMeetSdkError('text')).toBe(false);
  });

  test("a join refused in the host's words stays the host's", () => {
    const denied = new MeetProtocolError('UNAUTHORIZED', 'انتهت الزيارة', { fromHost: true });
    expect(isHostWorded(denied)).toBe(true);
    expect(isMeetSdkError(denied)).toBe(false);
  });

  test('a browser error that came through the client is an SDK failure, the same class elsewhere is not', async () => {
    const denied = () => new DOMException('Permission denied', 'NotAllowedError');
    const transport = {
      state: 'disconnected',
      connect: async () => {
        throw surfaced;
      },
      onEvent: () => () => {},
      onStateChange: () => () => {},
      request: async () => ({}),
      close: () => {},
    } as unknown as SignalingTransport;
    const surfaced = denied();
    const client = new MeetClient({ transport, heartbeatIntervalMs: 0, enableEncryption: false });
    const err = await client.join({ roomId: 'r', token: 't' }).catch((e: unknown) => e);
    expect(isMeetSdkError(err)).toBe(true);
    expect(isMeetSdkError(denied())).toBe(false);
    await client.destroy();
  });
});
