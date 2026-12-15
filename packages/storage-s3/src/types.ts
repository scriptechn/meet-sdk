import type { S3Client } from '@aws-sdk/client-s3';
import type { StorageAdapter } from '@scriptechn/meet-protocol';

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface S3PresignOptions {
  expiresIn?: number;
  unhoistableHeaders?: Set<string>;
  signableHeaders?: Set<string>;
  unsignableHeaders?: Set<string>;
}

export type S3Presigner = (
  client: S3Client,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  command: any,
  options?: S3PresignOptions,
) => Promise<string>;

export interface S3StorageConfig {
  /** S3 bucket name */
  bucket: string;
  /** AWS region (use 'auto' for Cloudflare R2, 'garage' for Garage, or e.g. 'us-east-1') */
  region?: string;
  /** Custom S3-compatible endpoint URL (Garage, MinIO, Cloudflare R2, LocalStack, etc.) */
  endpoint?: string;
  /** Explicit credentials; when omitted, AWS SDK default credential provider chain is used */
  credentials?: S3Credentials;
  /** Required for MinIO / Garage / path-style S3 endpoints */
  forcePathStyle?: boolean;
  /** Optional key prefix applied to all objects managed by this adapter */
  keyPrefix?: string;
  /** Optional AWS KMS key ID or ARN; enables SSE-KMS (`aws:kms`) on all uploads */
  kmsKeyId?: string;
  /** Optional pre-constructed S3Client (useful for tests or shared client pools) */
  client?: S3Client;
  /** Optional custom presigner implementation (defaults to `@aws-sdk/s3-request-presigner`) */
  presigner?: S3Presigner;
}

export interface UploadValidationRequest {
  roomId: string;
  fileName: string;
  mimeType: string;
  size: number;
  fileId?: string;
  /** Scoped key prefix (defaults to 'meet'; pass '' for no prefix) */
  prefix?: string;
}

export interface ValidatedUpload {
  fileId: string;
  safeName: string;
  mimeType: string;
  size: number;
  storageKey: string;
}

export interface MemoryStorageOptions {
  /** Optional key prefix applied to all objects */
  keyPrefix?: string;
  /** Base URL used for synthetic presigned URLs (defaults to 'memory://meet-storage') */
  baseUrl?: string;
}

export interface MemoryStorageAdapter extends StorageAdapter {
  /** Lists all stored object keys (optionally filtered by prefix) */
  listKeys(prefix?: string): string[];
  /** Returns the total number of stored objects */
  size(): number;
  /** Removes all stored objects */
  clear(): void;
}
