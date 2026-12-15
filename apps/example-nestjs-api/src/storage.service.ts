import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { HeadObjectResult, StorageAdapter } from '@scriptechn/meet-protocol';
import {
  buildAttachmentContentDisposition,
  createMemoryStorageAdapter,
  createS3StorageAdapter,
  type MemoryStorageAdapter,
} from '@scriptechn/meet-storage-s3';

/**
 * Storage service that seamlessly switches between:
 * - Production S3 / SeaweedFS / Garage / MinIO / R2 (`createS3StorageAdapter`) when `S3_BUCKET` is set.
 *   Optionally supports `S3_PUBLIC_ENDPOINT` so server-side S3 calls can use an internal endpoint
 *   (e.g. `http://seaweedfs:8333`) while browser/mobile presigned URLs are signed for the public HTTPS
 *   hostname (e.g. `https://s3.example.com`).
 * - Local in-memory storage (`createMemoryStorageAdapter`) backed by local HTTP PUT/GET dev routes
 *   so browser file uploads work out of the box with zero AWS credentials!
 */
@Injectable()
export class LocalStorageService {
  readonly mode: 's3' | 'memory';
  private readonly secret: string;
  private readonly memoryAdapter: MemoryStorageAdapter | null;
  private readonly adapter: StorageAdapter;
  private baseUrl: string;

  constructor() {
    const envSecret = process.env.STORAGE_SIGNING_SECRET?.trim();
    if (!envSecret && process.env.NODE_ENV === 'production') {
      throw new Error('STORAGE_SIGNING_SECRET must be set in production');
    }
    this.secret = envSecret || crypto.randomBytes(32).toString('hex');
    const port = process.env.PORT || '3001';
    this.baseUrl = (process.env.PUBLIC_API_URL ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');

    const bucket = process.env.S3_BUCKET?.trim();
    if (bucket) {
      this.mode = 's3';
      this.memoryAdapter = null;

      const credentials =
        process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY
          ? {
              accessKeyId: process.env.S3_ACCESS_KEY_ID,
              secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
            }
          : undefined;

      const commonConfig = {
        bucket,
        region: process.env.S3_REGION ?? 'us-east-1',
        forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
        keyPrefix: process.env.S3_KEY_PREFIX || undefined,
        kmsKeyId: process.env.S3_KMS_KEY_ID || undefined,
        ...(credentials ? { credentials } : {}),
      };

      const internalEndpoint = process.env.S3_ENDPOINT?.trim() || undefined;
      const publicEndpoint = process.env.S3_PUBLIC_ENDPOINT?.trim() || undefined;

      const dataAdapter = createS3StorageAdapter({
        ...commonConfig,
        endpoint: internalEndpoint,
      });

      if (publicEndpoint && publicEndpoint !== internalEndpoint) {
        const presignAdapter = createS3StorageAdapter({
          ...commonConfig,
          endpoint: publicEndpoint,
        });
        this.adapter = {
          createPresignedUpload: (params) => presignAdapter.createPresignedUpload(params),
          createPresignedDownload: (params) => presignAdapter.createPresignedDownload(params),
          headObject: (key) => dataAdapter.headObject(key),
          putObject: (params) => dataAdapter.putObject(params),
          getObject: (key) => dataAdapter.getObject(key),
          deleteObject: (key) => dataAdapter.deleteObject(key),
        };
      } else {
        this.adapter = dataAdapter;
      }
    } else {
      this.mode = 'memory';
      const mem = createMemoryStorageAdapter();
      this.memoryAdapter = mem;
      this.adapter = this.wrapMemoryAdapterWithHttpPresign(mem);
    }
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url.replace(/\/+$/, '');
  }

  getAdapter(): StorageAdapter {
    return this.adapter;
  }

  getMemoryAdapter(): MemoryStorageAdapter | null {
    return this.memoryAdapter;
  }

  verifySignedQuery(params: {
    op: 'put' | 'get';
    key: string;
    expires: string;
    token: string;
  }): boolean {
    const expiresMs = Number(params.expires);
    if (!Number.isFinite(expiresMs) || expiresMs < Date.now()) {
      return false;
    }
    const expected = this.signObjectUrl(params.op, params.key, expiresMs);
    const a = Buffer.from(params.token, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private signObjectUrl(op: 'put' | 'get', key: string, expiresAt: number): string {
    return crypto
      .createHmac('sha256', this.secret)
      .update(`${op}:${key}:${expiresAt}`)
      .digest('base64url');
  }

  private wrapMemoryAdapterWithHttpPresign(mem: MemoryStorageAdapter): StorageAdapter {
    return {
      createPresignedUpload: async (params) => {
        const expiresAt = Date.now() + params.expiresInSeconds * 1000;
        const token = this.signObjectUrl('put', params.key, expiresAt);
        const query = new URLSearchParams({
          key: params.key,
          op: 'put',
          expires: String(expiresAt),
          token,
        });

        return {
          uploadUrl: `${this.baseUrl}/api/storage/object?${query.toString()}`,
          headers: {
            'Content-Type': params.contentType,
          },
          expiresAt,
        };
      },

      headObject: (key: string): Promise<HeadObjectResult> => mem.headObject(key),

      createPresignedDownload: async (params) => {
        const expiresAt = Date.now() + params.expiresInSeconds * 1000;
        const token = this.signObjectUrl('get', params.key, expiresAt);
        const disposition = buildAttachmentContentDisposition(params.fileName);
        const query = new URLSearchParams({
          key: params.key,
          op: 'get',
          expires: String(expiresAt),
          token,
          disposition,
        });

        return {
          downloadUrl: `${this.baseUrl}/api/storage/object?${query.toString()}`,
          expiresAt,
        };
      },

      putObject: (params) => mem.putObject(params),
      getObject: (key) => mem.getObject(key),
      deleteObject: (key) => mem.deleteObject(key),
    };
  }
}
