import { createHash, randomUUID } from 'node:crypto';
import { MeetProtocolError, type HeadObjectResult } from '@scriptechn/meet-protocol';
import type { MemoryStorageAdapter, MemoryStorageOptions } from './types.js';
import {
  buildAttachmentContentDisposition,
  normalizeKeyPrefix,
  resolveStorageKey,
} from './validation.js';

interface StoredEntry {
  body: Uint8Array;
  contentType: string;
  etag: string;
}

/**
 * In-memory `StorageAdapter` for local development, unit tests, and example apps
 * without requiring S3/MinIO/Garage infrastructure.
 */
export function createMemoryStorageAdapter(
  options: MemoryStorageOptions = {},
): MemoryStorageAdapter {
  const keyPrefix = normalizeKeyPrefix(options.keyPrefix);
  const baseUrl = (options.baseUrl ?? 'memory://meet-storage').replace(/\/+$/, '');
  const store = new Map<string, StoredEntry>();

  return {
    async createPresignedUpload(params) {
      const resolvedKey = resolveStorageKey(params.key, keyPrefix);
      if (!Number.isInteger(params.contentLength) || params.contentLength < 0) {
        throw new MeetProtocolError('FILE_POLICY_VIOLATION', 'contentLength must be a non-negative integer');
      }
      if (!Number.isFinite(params.expiresInSeconds) || params.expiresInSeconds <= 0) {
        throw new MeetProtocolError('INVALID_PAYLOAD', 'expiresInSeconds must be positive');
      }

      const expiresAt = Date.now() + params.expiresInSeconds * 1000;
      const token = randomUUID();
      const uploadUrl = `${baseUrl}/${encodeURI(resolvedKey)}?op=put&token=${token}&expires=${expiresAt}`;
      const headers: Record<string, string> = {
        'Content-Type': params.contentType,
        'Content-Length': String(params.contentLength),
      };
      if (params.metadata) {
        for (const [k, v] of Object.entries(params.metadata)) {
          headers[`x-amz-meta-${k.toLowerCase()}`] = v;
        }
      }
      return { uploadUrl, headers, expiresAt };
    },

    async headObject(key): Promise<HeadObjectResult> {
      const resolvedKey = resolveStorageKey(key, keyPrefix);
      const entry = store.get(resolvedKey);
      if (!entry) {
        return { exists: false };
      }
      return {
        exists: true,
        size: entry.body.byteLength,
        contentType: entry.contentType,
        etag: entry.etag,
      };
    },

    async createPresignedDownload(params) {
      const resolvedKey = resolveStorageKey(params.key, keyPrefix);
      if (!Number.isFinite(params.expiresInSeconds) || params.expiresInSeconds <= 0) {
        throw new MeetProtocolError('INVALID_PAYLOAD', 'expiresInSeconds must be positive');
      }
      const expiresAt = Date.now() + params.expiresInSeconds * 1000;
      const disposition = buildAttachmentContentDisposition(params.fileName);
      const token = randomUUID();
      const query = new URLSearchParams({
        op: 'get',
        token,
        expires: String(expiresAt),
        'response-content-disposition': disposition,
      });
      return {
        downloadUrl: `${baseUrl}/${encodeURI(resolvedKey)}?${query.toString()}`,
        expiresAt,
      };
    },

    async putObject(params) {
      const resolvedKey = resolveStorageKey(params.key, keyPrefix);
      const raw =
        typeof params.body === 'string' ? new TextEncoder().encode(params.body) : params.body;
      const copy = new Uint8Array(raw.byteLength);
      copy.set(raw);
      const etag = `"${createHash('sha256').update(copy).digest('hex').slice(0, 32)}"`;
      store.set(resolvedKey, {
        body: copy,
        contentType: params.contentType,
        etag,
      });
    },

    async getObject(key) {
      const resolvedKey = resolveStorageKey(key, keyPrefix);
      const entry = store.get(resolvedKey);
      if (!entry) {
        throw new MeetProtocolError('FILE_NOT_FOUND', `Object not found: ${resolvedKey}`);
      }
      const copy = new Uint8Array(entry.body.byteLength);
      copy.set(entry.body);
      return copy;
    },

    async deleteObject(key) {
      const resolvedKey = resolveStorageKey(key, keyPrefix);
      store.delete(resolvedKey);
    },

    listKeys(prefix?: string) {
      const filterPrefix = prefix ? resolveStorageKey(prefix, keyPrefix) : keyPrefix;
      const keys = Array.from(store.keys());
      if (!filterPrefix) return keys.sort();
      return keys.filter((k) => k === filterPrefix || k.startsWith(`${filterPrefix}/`)).sort();
    },

    size() {
      return store.size;
    },

    clear() {
      store.clear();
    },
  };
}
