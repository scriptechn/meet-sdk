import { randomUUID } from 'node:crypto';
import {
  DEFAULT_UPLOAD_POLICY,
  MeetProtocolError,
  sanitizeFileName,
  type UploadPolicy,
} from '@scriptechn/meet-protocol';
import type { UploadValidationRequest, ValidatedUpload } from './types.js';

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Normalizes an S3 key prefix by trimming leading/trailing slashes and validating segments.
 */
export function normalizeKeyPrefix(prefix?: string): string {
  if (!prefix) return '';
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || CONTROL_CHARS_RE.test(seg) || seg.includes('\\')) {
      throw new MeetProtocolError('FILE_POLICY_VIOLATION', 'Invalid storage key prefix');
    }
  }
  return segments.join('/');
}

/**
 * Resolves a storage key with an optional prefix while rejecting path traversal or control chars.
 * Idempotent when `key` is already prefixed with `prefix/`.
 */
export function resolveStorageKey(key: string, keyPrefix?: string): string {
  if (!key || CONTROL_CHARS_RE.test(key) || key.includes('\\')) {
    throw new MeetProtocolError('FILE_POLICY_VIOLATION', 'Invalid storage key');
  }
  const cleanKey = key.replace(/^\/+/, '');
  if (!cleanKey) {
    throw new MeetProtocolError('FILE_POLICY_VIOLATION', 'Storage key cannot be empty');
  }
  const segments = cleanKey.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new MeetProtocolError('FILE_POLICY_VIOLATION', 'Storage key contains forbidden path segment');
    }
  }
  const normalizedKey = segments.join('/');
  const normalizedPrefix = normalizeKeyPrefix(keyPrefix);
  if (!normalizedPrefix) {
    return normalizedKey;
  }
  if (normalizedKey === normalizedPrefix || normalizedKey.startsWith(`${normalizedPrefix}/`)) {
    return normalizedKey;
  }
  return `${normalizedPrefix}/${normalizedKey}`;
}

/**
 * Produces a strictly sanitized filename safe for both storage keys and HTTP headers.
 */
export function sanitizeStorageFileName(raw: string): string {
  const base = sanitizeFileName(raw);
  const hardened = base
    .replace(/[';\\`]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return hardened || 'file';
}

/**
 * RFC 5987 encoding for UTF-8 Content-Disposition `filename*`.
 */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Builds a hardened `Content-Disposition: attachment` header value that prevents
 * CRLF header injection and inline browser rendering / XSS.
 */
export function buildAttachmentContentDisposition(fileName?: string): string {
  if (!fileName) {
    return 'attachment';
  }
  const safe = sanitizeStorageFileName(fileName);
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || 'file';
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

/**
 * Normalizes a MIME type string (strips parameters like `; charset=utf-8` and lowercases).
 */
export function normalizeMimeType(raw: string): string {
  if (!raw || CONTROL_CHARS_RE.test(raw)) {
    throw new MeetProtocolError('FILE_POLICY_VIOLATION', 'Invalid MIME type');
  }
  const essence = (raw.split(';')[0] ?? '').trim().toLowerCase();
  if (!essence || !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(essence)) {
    throw new MeetProtocolError('FILE_POLICY_VIOLATION', `Malformed MIME type: ${essence || 'empty'}`);
  }
  return essence;
}

function validateIdSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed === '.' ||
    trimmed === '..' ||
    !SAFE_SEGMENT_RE.test(trimmed)
  ) {
    throw new MeetProtocolError('FILE_POLICY_VIOLATION', `Invalid ${label}`);
  }
  return trimmed;
}

/**
 * Validates an upload request against the configured `UploadPolicy`, enforces size and MIME
 * allow-list restrictions, sanitizes the filename, and builds a clean scoped storage key:
 * `{prefix}/{roomId}/files/{fileId}/{safeName}` (or `{roomId}/files/{fileId}/{safeName}` if prefix is '').
 */
export function validateUploadRequest(
  req: UploadValidationRequest,
  policy: UploadPolicy = DEFAULT_UPLOAD_POLICY,
): ValidatedUpload {
  if (!Number.isInteger(req.size) || req.size <= 0) {
    throw new MeetProtocolError('FILE_POLICY_VIOLATION', 'File size must be a positive integer');
  }
  if (req.size > policy.maxFileSizeBytes) {
    throw new MeetProtocolError(
      'FILE_POLICY_VIOLATION',
      `File size ${req.size} exceeds maximum allowed size of ${policy.maxFileSizeBytes} bytes`,
      { maxFileSizeBytes: policy.maxFileSizeBytes, actualBytes: req.size },
    );
  }

  const normalizedMime = normalizeMimeType(req.mimeType);
  const allowedSet = new Set(policy.allowedMimeTypes.map((m) => m.trim().toLowerCase()));
  if (!allowedSet.has(normalizedMime)) {
    throw new MeetProtocolError(
      'FILE_POLICY_VIOLATION',
      `MIME type "${normalizedMime}" is not permitted by upload policy`,
      { mimeType: normalizedMime },
    );
  }

  const roomId = validateIdSegment(req.roomId, 'roomId');
  const fileId = req.fileId ? validateIdSegment(req.fileId, 'fileId') : randomUUID();
  const safeName = sanitizeStorageFileName(req.fileName);
  const prefix = normalizeKeyPrefix(req.prefix === undefined ? 'meet' : req.prefix);

  const relativeKey = `${roomId}/files/${fileId}/${safeName}`;
  const storageKey = prefix ? `${prefix}/${relativeKey}` : relativeKey;

  return {
    fileId,
    safeName,
    mimeType: normalizedMime,
    size: req.size,
    storageKey,
  };
}
