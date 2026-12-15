import { describe, expect, test } from 'bun:test';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { DEFAULT_UPLOAD_POLICY, MeetProtocolError } from '@scriptechn/meet-protocol';
import {
  buildAttachmentContentDisposition,
  createMemoryStorageAdapter,
  createS3StorageAdapter,
  resolveStorageKey,
  validateUploadRequest,
} from '../src/index.js';

describe('Key prefixing & validation helpers', () => {
  test('resolves key prefixes cleanly and avoids double prefixing', () => {
    expect(resolveStorageKey('room-1/files/f1/report.pdf', 'meet')).toBe(
      'meet/room-1/files/f1/report.pdf',
    );
    expect(resolveStorageKey('/room-1/files/f1/report.pdf', '/meet/')).toBe(
      'meet/room-1/files/f1/report.pdf',
    );
    expect(resolveStorageKey('meet/room-1/files/f1/report.pdf', 'meet')).toBe(
      'meet/room-1/files/f1/report.pdf',
    );
    expect(resolveStorageKey('room-1/files/f1/report.pdf', '')).toBe(
      'room-1/files/f1/report.pdf',
    );
  });

  test('rejects path traversal and control characters in storage keys', () => {
    expect(() => resolveStorageKey('../secret/key.txt', 'meet')).toThrow(MeetProtocolError);
    expect(() => resolveStorageKey('room-1/../../etc/passwd', 'meet')).toThrow(MeetProtocolError);
    expect(() => resolveStorageKey('room-1/bad\r\nkey.txt', 'meet')).toThrow(MeetProtocolError);
    expect(() => resolveStorageKey('room-1\\file.txt', 'meet')).toThrow(MeetProtocolError);
  });

  test('validateUploadRequest enforces size, MIME allow-list, XSS sanitization, and scoped keys', () => {
    const valid = validateUploadRequest({
      roomId: 'consult-42',
      fileId: 'file-abc',
      fileName: '../../evil<script>alert(1)lab.pdf',
      mimeType: 'application/pdf; charset=binary',
      size: 1024 * 500,
      prefix: 'clinic-a',
    });

    expect(valid.fileId).toBe('file-abc');
    expect(valid.mimeType).toBe('application/pdf');
    expect(valid.safeName).toBe('evil_script_alert(1)lab.pdf');
    expect(valid.storageKey).toBe(
      'clinic-a/consult-42/files/file-abc/evil_script_alert(1)lab.pdf',
    );

    const closingTag = validateUploadRequest({
      roomId: 'consult-42',
      fileId: 'file-def',
      fileName: 'evil<script>alert(1)</script>lab.pdf',
      mimeType: 'application/pdf',
      size: 512,
      prefix: 'clinic-a',
    });
    expect(closingTag.safeName).toBe('script_lab.pdf');
    expect(closingTag.storageKey).not.toContain('<');
    expect(closingTag.storageKey).not.toContain('>');

    // Oversized file rejected
    expect(() =>
      validateUploadRequest({
        roomId: 'consult-42',
        fileName: 'huge.pdf',
        mimeType: 'application/pdf',
        size: DEFAULT_UPLOAD_POLICY.maxFileSizeBytes + 1,
      }),
    ).toThrow(MeetProtocolError);

    // Zero or negative size rejected
    expect(() =>
      validateUploadRequest({
        roomId: 'consult-42',
        fileName: 'empty.pdf',
        mimeType: 'application/pdf',
        size: 0,
      }),
    ).toThrow(MeetProtocolError);

    // XSS-prone active MIME types rejected by default policy
    for (const dangerousMime of ['text/html', 'image/svg+xml', 'application/javascript']) {
      expect(() =>
        validateUploadRequest({
          roomId: 'consult-42',
          fileName: 'payload.svg',
          mimeType: dangerousMime,
          size: 128,
        }),
      ).toThrow(MeetProtocolError);
    }

    // Room ID traversal rejected
    expect(() =>
      validateUploadRequest({
        roomId: '../admin',
        fileName: 'ok.pdf',
        mimeType: 'application/pdf',
        size: 128,
      }),
    ).toThrow(MeetProtocolError);
  });

  test('buildAttachmentContentDisposition prevents CRLF and quote header injection', () => {
    const header = buildAttachmentContentDisposition('evil"\r\nContent-Type: text/html;x=.html');
    expect(header.startsWith('attachment; filename="')).toBe(true);
    expect(header).not.toContain('\r');
    expect(header).not.toContain('\n');
    expect(header).not.toContain('filename="evil"');

    expect(buildAttachmentContentDisposition()).toBe('attachment');
  });
});

describe('MemoryStorageAdapter', () => {
  test('full object lifecycle with prefixing and presigned URLs', async () => {
    const storage = createMemoryStorageAdapter({ keyPrefix: 'dev-tenant' });
    const key = 'room-1/files/f1/scan.png';

    expect(await storage.headObject(key)).toEqual({ exists: false });

    const upload = await storage.createPresignedUpload({
      key,
      contentType: 'image/png',
      contentLength: 5,
      expiresInSeconds: 60,
      metadata: { uploadedBy: 'doc-1' },
    });
    expect(upload.uploadUrl).toContain('dev-tenant/room-1/files/f1/scan.png');
    expect(upload.headers['Content-Type']).toBe('image/png');
    expect(upload.headers['Content-Length']).toBe('5');
    expect(upload.headers['x-amz-meta-uploadedby']).toBe('doc-1');
    expect(upload.expiresAt).toBeGreaterThan(Date.now());

    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    await storage.putObject({ key, body: payload, contentType: 'image/png' });

    // Mutating original buffer must not corrupt stored bytes
    payload[0] = 99;

    const head = await storage.headObject(key);
    expect(head.exists).toBe(true);
    expect(head.size).toBe(5);
    expect(head.contentType).toBe('image/png');
    expect(head.etag).toBeDefined();

    const fetched = await storage.getObject(key);
    expect(Array.from(fetched)).toEqual([1, 2, 3, 4, 5]);

    const dl = await storage.createPresignedDownload({
      key,
      fileName: 'xray "final".png',
      expiresInSeconds: 120,
    });
    const parsedUrl = new URL(dl.downloadUrl);
    const disp = parsedUrl.searchParams.get('response-content-disposition') ?? '';
    expect(disp).toContain('attachment;');
    expect(disp).not.toContain('\r');
    expect(dl.expiresAt).toBeGreaterThan(Date.now());

    expect(storage.listKeys('room-1')).toEqual(['dev-tenant/room-1/files/f1/scan.png']);
    expect(storage.size()).toBe(1);

    await storage.deleteObject(key);
    expect(await storage.headObject(key)).toEqual({ exists: false });
    await expect(storage.getObject(key)).rejects.toThrow(MeetProtocolError);
  });
});

describe('S3StorageAdapter', () => {
  test('generates real SigV4 presigned upload & download URLs with KMS and attachment disposition', async () => {
    const adapter = createS3StorageAdapter({
      bucket: 'meet-media-bucket',
      region: 'us-east-1',
      endpoint: 'https://s3.garage.internal',
      forcePathStyle: true,
      keyPrefix: 'prod',
      kmsKeyId: 'arn:aws:kms:us-east-1:111122223333:key/test-kms-key',
      credentials: {
        accessKeyId: 'TESTKEYEXAMPLE123456',
        secretAccessKey: 'test-secret-example-value-1234567890',
      },
    });

    const upload = await adapter.createPresignedUpload({
      key: 'room-99/files/f-1/labs.pdf',
      contentType: 'application/pdf',
      contentLength: 4096,
      expiresInSeconds: 90,
      metadata: { roomId: 'room-99' },
    });

    const uploadUrl = new URL(upload.uploadUrl);
    expect(uploadUrl.origin).toBe('https://s3.garage.internal');
    expect(uploadUrl.pathname).toBe('/meet-media-bucket/prod/room-99/files/f-1/labs.pdf');
    expect(uploadUrl.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(uploadUrl.searchParams.get('X-Amz-Signature')).toBeTruthy();
    expect(uploadUrl.searchParams.get('X-Amz-Expires')).toBe('90');
    expect(upload.headers['Content-Type']).toBe('application/pdf');
    expect(upload.headers['Content-Length']).toBeUndefined();
    expect(upload.headers['x-amz-server-side-encryption']).toBe('aws:kms');
    expect(upload.headers['x-amz-server-side-encryption-aws-kms-key-id']).toBe(
      'arn:aws:kms:us-east-1:111122223333:key/test-kms-key',
    );
    expect(uploadUrl.searchParams.get('x-amz-meta-roomid')).toBe('room-99');
    expect(upload.headers['x-amz-meta-roomid']).toBeUndefined();

    const download = await adapter.createPresignedDownload({
      key: 'room-99/files/f-1/labs.pdf',
      fileName: 'report<script>\r\n.pdf',
      expiresInSeconds: 300,
    });

    const dlUrl = new URL(download.downloadUrl);
    expect(dlUrl.pathname).toBe('/meet-media-bucket/prod/room-99/files/f-1/labs.pdf');
    expect(dlUrl.searchParams.get('X-Amz-Signature')).toBeTruthy();
    const disp = dlUrl.searchParams.get('response-content-disposition') ?? '';
    expect(disp.startsWith('attachment; filename="')).toBe(true);
    expect(disp).not.toContain('<script>');
    expect(disp).not.toContain('\r');
    expect(disp).not.toContain('\n');
  });

  test('executes putObject, headObject (including clean 404/NoSuchKey), getObject, and deleteObject', async () => {
    const sentCommands: unknown[] = [];
    const store = new Map<string, { body: Uint8Array; contentType: string; kms?: string }>();

    const mockClient = {
      async send(command: unknown) {
        sentCommands.push(command);
        if (command instanceof PutObjectCommand) {
          const key = command.input.Key!;
          const body = command.input.Body as Uint8Array;
          store.set(key, {
            body,
            contentType: command.input.ContentType ?? 'application/octet-stream',
            kms: command.input.SSEKMSKeyId,
          });
          return { ETag: '"mock-etag"' };
        }
        if (command instanceof HeadObjectCommand) {
          const entry = store.get(command.input.Key!);
          if (!entry) {
            const err = Object.assign(new Error('Not Found'), {
              name: 'NotFound',
              $metadata: { httpStatusCode: 404 },
            });
            throw err;
          }
          return {
            ContentLength: entry.body.byteLength,
            ContentType: entry.contentType,
            ETag: '"mock-etag"',
          };
        }
        if (command instanceof GetObjectCommand) {
          const entry = store.get(command.input.Key!);
          if (!entry) {
            const err = Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
            throw err;
          }
          return {
            Body: {
              async transformToByteArray() {
                return entry.body;
              },
            },
          };
        }
        if (command instanceof DeleteObjectCommand) {
          store.delete(command.input.Key!);
          return {};
        }
        throw new Error('Unexpected command');
      },
    } as unknown as S3Client;

    const adapter = createS3StorageAdapter({
      bucket: 'clinic-bucket',
      keyPrefix: 'tenant-1',
      kmsKeyId: 'kms-key-123',
      client: mockClient,
    });

    // Missing object returns { exists: false }
    expect(await adapter.headObject('recordings/r1/manifest.json')).toEqual({ exists: false });

    // Put object enforces prefix & SSE-KMS
    await adapter.putObject({
      key: 'recordings/r1/manifest.json',
      body: '{"ok":true}',
      contentType: 'application/json',
    });

    const stored = store.get('tenant-1/recordings/r1/manifest.json');
    expect(stored).toBeDefined();
    expect(stored?.kms).toBe('kms-key-123');

    // Head existing object
    const head = await adapter.headObject('recordings/r1/manifest.json');
    expect(head).toEqual({
      exists: true,
      size: 11,
      contentType: 'application/json',
      etag: '"mock-etag"',
    });

    // Get object
    const bytes = await adapter.getObject('recordings/r1/manifest.json');
    expect(new TextDecoder().decode(bytes)).toBe('{"ok":true}');

    // Delete object
    await adapter.deleteObject('recordings/r1/manifest.json');
    expect(await adapter.headObject('recordings/r1/manifest.json')).toEqual({ exists: false });

    // Getting missing object throws MeetProtocolError('FILE_NOT_FOUND')
    try {
      await adapter.getObject('recordings/r1/manifest.json');
      expect.unreachable('should have thrown FILE_NOT_FOUND');
    } catch (err) {
      expect(err).toBeInstanceOf(MeetProtocolError);
      expect((err as MeetProtocolError).code).toBe('FILE_NOT_FOUND');
    }

    expect(sentCommands.length).toBeGreaterThanOrEqual(6);
  });
});
