import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type PutObjectCommandInput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  MeetProtocolError,
  type HeadObjectResult,
  type StorageAdapter,
} from '@scriptechn/meet-protocol';
import type { S3Presigner, S3StorageConfig } from './types.js';
import {
  buildAttachmentContentDisposition,
  normalizeKeyPrefix,
  resolveStorageKey,
} from './validation.js';

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  if (candidate.$metadata?.httpStatusCode === 404) return true;
  const code = candidate.name ?? candidate.Code ?? candidate.code;
  return code === 'NotFound' || code === 'NoSuchKey' || code === '404';
}

async function bodyToUint8Array(body: unknown): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (typeof (body as { transformToByteArray?: unknown }).transformToByteArray === 'function') {
    return (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray();
  }
  if (Symbol.asyncIterator in (body as object)) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
      chunks.push(bytes);
      total += bytes.byteLength;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  throw new MeetProtocolError('INTERNAL_ERROR', 'Unsupported S3 response body type');
}

/**
 * Creates a production S3-compatible `StorageAdapter` supporting AWS S3, Garage,
 * MinIO, and Cloudflare R2, with SSE-KMS encryption, strict presigned upload constraints,
 * and XSS-safe `Content-Disposition: attachment` downloads.
 *
 * Security invariant: never logs AWS credentials or presigned URLs.
 */
export function createS3StorageAdapter(config: S3StorageConfig): StorageAdapter {
  if (!config.bucket?.trim()) {
    throw new MeetProtocolError('STORAGE_NOT_CONFIGURED', 'S3 bucket name is required');
  }

  const bucket = config.bucket.trim();
  const keyPrefix = normalizeKeyPrefix(config.keyPrefix);
  const kmsKeyId = config.kmsKeyId?.trim() || undefined;
  const presigner: S3Presigner = config.presigner ?? getSignedUrl;

  const client =
    config.client ??
    new S3Client({
      region: config.region ?? 'us-east-1',
      // Disable AWS SDK v3.729+ automatic CRC32 query checksums on presigned PUTs so
      // browsers, mobile clients, SeaweedFS, R2, Garage, and MinIO verify cleanly.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      ...(config.forcePathStyle !== undefined ? { forcePathStyle: config.forcePathStyle } : {}),
      ...(config.credentials
        ? {
            credentials: {
              accessKeyId: config.credentials.accessKeyId,
              secretAccessKey: config.credentials.secretAccessKey,
              ...(config.credentials.sessionToken
                ? { sessionToken: config.credentials.sessionToken }
                : {}),
            },
          }
        : {}),
    });

  return {
    async createPresignedUpload(params) {
      const resolvedKey = resolveStorageKey(params.key, keyPrefix);
      if (!Number.isInteger(params.contentLength) || params.contentLength < 0) {
        throw new MeetProtocolError('FILE_POLICY_VIOLATION', 'contentLength must be a non-negative integer');
      }
      if (!Number.isFinite(params.expiresInSeconds) || params.expiresInSeconds <= 0) {
        throw new MeetProtocolError('INVALID_PAYLOAD', 'expiresInSeconds must be positive');
      }

      const input: PutObjectCommandInput = {
        Bucket: bucket,
        Key: resolvedKey,
        ContentType: params.contentType,
        ContentLength: params.contentLength,
        ...(params.metadata ? { Metadata: { ...params.metadata } } : {}),
        ...(kmsKeyId
          ? {
              ServerSideEncryption: 'aws:kms',
              SSEKMSKeyId: kmsKeyId,
            }
          : {}),
      };

      const command = new PutObjectCommand(input);
      const uploadUrl = await presigner(client, command, {
        expiresIn: params.expiresInSeconds,
        // Never sign `content-length` in presigned browser/mobile PUTs (browsers forbid
        // setting Content-Length manually on XHR/fetch; MeetingServer verifies exact size via HEAD).
        unsignableHeaders: new Set(['content-length']),
      });

      const headers: Record<string, string> = {
        'Content-Type': params.contentType,
      };

      // `@aws-sdk/s3-request-presigner` hoists `x-amz-meta-*` and `x-amz-server-side-encryption*`
      // into query parameters by default. Only send them as HTTP headers if a custom presigner
      // did NOT hoist them into the URL query string (sending duplicate unsigned `x-amz-*`
      // headers causes strict S3-compatible servers like SeaweedFS to return 403 SignatureDoesNotMatch).
      let hoistedParams: URLSearchParams | null = null;
      try {
        hoistedParams = new URL(uploadUrl).searchParams;
      } catch {
        hoistedParams = null;
      }

      if (kmsKeyId) {
        if (!hoistedParams?.has('x-amz-server-side-encryption')) {
          headers['x-amz-server-side-encryption'] = 'aws:kms';
        }
        if (!hoistedParams?.has('x-amz-server-side-encryption-aws-kms-key-id')) {
          headers['x-amz-server-side-encryption-aws-kms-key-id'] = kmsKeyId;
        }
      }

      if (params.metadata) {
        for (const [k, v] of Object.entries(params.metadata)) {
          const headerName = `x-amz-meta-${k.toLowerCase()}`;
          if (!hoistedParams?.has(headerName)) {
            headers[headerName] = v;
          }
        }
      }

      return {
        uploadUrl,
        headers,
        expiresAt: Date.now() + params.expiresInSeconds * 1000,
      };
    },

    async headObject(key): Promise<HeadObjectResult> {
      const resolvedKey = resolveStorageKey(key, keyPrefix);
      try {
        const res = await client.send(
          new HeadObjectCommand({
            Bucket: bucket,
            Key: resolvedKey,
          }),
        );
        return {
          exists: true,
          ...(res.ContentLength !== undefined ? { size: res.ContentLength } : {}),
          ...(res.ContentType !== undefined ? { contentType: res.ContentType } : {}),
          ...(res.ETag !== undefined ? { etag: res.ETag } : {}),
        };
      } catch (err) {
        if (isNotFoundError(err)) {
          return { exists: false };
        }
        throw err;
      }
    },

    async createPresignedDownload(params) {
      const resolvedKey = resolveStorageKey(params.key, keyPrefix);
      if (!Number.isFinite(params.expiresInSeconds) || params.expiresInSeconds <= 0) {
        throw new MeetProtocolError('INVALID_PAYLOAD', 'expiresInSeconds must be positive');
      }

      const disposition = buildAttachmentContentDisposition(params.fileName);
      const command = new GetObjectCommand({
        Bucket: bucket,
        Key: resolvedKey,
        ResponseContentDisposition: disposition,
      });

      const downloadUrl = await presigner(client, command, {
        expiresIn: params.expiresInSeconds,
      });

      return {
        downloadUrl,
        expiresAt: Date.now() + params.expiresInSeconds * 1000,
      };
    },

    async putObject(params) {
      const resolvedKey = resolveStorageKey(params.key, keyPrefix);
      const body =
        typeof params.body === 'string' ? new TextEncoder().encode(params.body) : params.body;

      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: resolvedKey,
          Body: body,
          ContentType: params.contentType,
          ContentLength: body.byteLength,
          ...(kmsKeyId
            ? {
                ServerSideEncryption: 'aws:kms',
                SSEKMSKeyId: kmsKeyId,
              }
            : {}),
        }),
      );
    },

    async getObject(key) {
      const resolvedKey = resolveStorageKey(key, keyPrefix);
      try {
        const res = await client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: resolvedKey,
          }),
        );
        return await bodyToUint8Array(res.Body);
      } catch (err) {
        if (isNotFoundError(err)) {
          throw new MeetProtocolError('FILE_NOT_FOUND', `Object not found: ${resolvedKey}`);
        }
        throw err;
      }
    },

    async deleteObject(key) {
      const resolvedKey = resolveStorageKey(key, keyPrefix);
      await client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: resolvedKey,
        }),
      );
    },
  };
}
