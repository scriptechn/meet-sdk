import { z } from 'zod';

export const AttachmentDescriptorSchema = z.object({
  fileId: z.string().min(1).max(128),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  size: z.number().int().nonnegative(),
  sha256: z.string().length(64).optional(),
  storageKey: z.string().min(1).max(1024),
  uploadedBy: z.string().min(1).max(128),
  uploadedAt: z.number().int().positive(),
});

export type AttachmentDescriptor = z.infer<typeof AttachmentDescriptorSchema>;

export interface PresignedUploadResult {
  fileId: string;
  storageKey: string;
  uploadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: number;
}

export interface PresignedDownloadResult {
  fileId: string;
  downloadUrl: string;
  expiresAt: number;
}

export interface HeadObjectResult {
  exists: boolean;
  size?: number;
  contentType?: string;
  etag?: string;
}

export interface UploadPolicy {
  maxFileSizeBytes: number;
  allowedMimeTypes: readonly string[];
  uploadUrlTtlSeconds: number;
  downloadUrlTtlSeconds: number;
}

export const DEFAULT_UPLOAD_POLICY: UploadPolicy = {
  maxFileSizeBytes: 25 * 1024 * 1024, // 25 MB
  allowedMimeTypes: [
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/heic',
    'application/pdf',
    'text/plain',
    'application/dicom',
    'audio/webm',
    'audio/mpeg',
    'audio/mp4',
    'audio/ogg',
    'audio/wav',
  ],
  uploadUrlTtlSeconds: 60,
  downloadUrlTtlSeconds: 300,
};

/**
 * Storage abstraction implemented by `@scriptechn/meet-storage-s3` (S3/Garage/MinIO/R2)
 * or by any custom host adapter (Azure Blob, GCS, etc.).
 * Shared by BOTH chat file attachments AND meeting recordings/transcripts.
 */
export interface StorageAdapter {
  createPresignedUpload(params: {
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds: number;
    metadata?: Record<string, string>;
  }): Promise<{ uploadUrl: string; headers: Record<string, string>; expiresAt: number }>;

  headObject(key: string): Promise<HeadObjectResult>;

  createPresignedDownload(params: {
    key: string;
    fileName?: string;
    expiresInSeconds: number;
  }): Promise<{ downloadUrl: string; expiresAt: number }>;

  putObject(params: {
    key: string;
    body: Uint8Array | string;
    contentType: string;
  }): Promise<void>;

  getObject(key: string): Promise<Uint8Array>;

  deleteObject(key: string): Promise<void>;
}

/**
 * Sanitizes user-supplied filenames to prevent path traversal, null bytes, or header injection.
 */
export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? 'file';
  const cleaned = base
    .replace(/[\x00-\x1f\x7f"<>|:*?\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned) return 'file';
  return cleaned.slice(0, 180);
}
