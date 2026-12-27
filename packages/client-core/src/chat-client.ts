import {
  ChatMessageSchema,
  EncryptedEnvelopeSchema,
  decryptEnvelope,
  encryptEnvelope,
  type ChatMessage,
  type ChatReplyPreview,
  type EncryptedEnvelope,
  type PresignedDownloadResult,
  type PresignedUploadResult,
} from '@scriptechn/meet-protocol';
import { MeetClientError, UploadRejectedError } from './errors.js';
import type { SignalingTransport } from './transport.js';
import type { FileUploadEntry, MeetStateStore } from './state.js';

export type UploadBinaryData = Blob | ArrayBuffer | Uint8Array;

export interface CustomUploadInput {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly data: UploadBinaryData;
  readonly sha256?: string;
}

/**
 * Accepts either a standard Web `File` (Blob with name/type/size) or a portable
 * descriptor usable in React Native, Bun, Node, and tests.
 */
export type UploadInput = CustomUploadInput | (Blob & { readonly name: string; readonly sha256?: string });

export interface FileUploadTransportParams {
  readonly url: string;
  readonly method: 'PUT';
  readonly headers: Record<string, string>;
  readonly body: UploadBinaryData;
  readonly signal: AbortSignal;
  readonly onProgress: (loadedBytes: number, totalBytes: number) => void;
}

export type FileUploader = (params: FileUploadTransportParams) => Promise<void>;

export interface UploadFileOptions {
  onProgress?: (progress: number, loadedBytes: number, totalBytes: number) => void;
}

export interface UploadedFileResult {
  readonly uploadId: string;
  readonly fileId: string;
  readonly storageKey: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly size: number;
  readonly cancel: () => void;
}

export interface UploadHandle extends PromiseLike<UploadedFileResult> {
  readonly uploadId: string;
  /** Populated once `chat.requestUpload` resolves with the server-issued `fileId`. */
  readonly fileId: string | undefined;
  readonly promise: Promise<UploadedFileResult>;
  cancel(): void;
}

export interface SendChatMessageOptions {
  text?: string;
  files?: readonly UploadInput[];
  attachmentIds?: readonly string[];
  replyTo?: ChatReplyPreview;
  clientMessageId?: string;
  onUploadProgress?: (fileIndex: number, progress: number) => void;
}

export interface ChatCryptoContext {
  readonly key: CryptoKey;
  readonly kid: string;
  readonly roomId: string;
}

export class UploadCancelledError extends Error {
  readonly code = 'UPLOAD_CANCELLED';

  constructor(message = 'File upload cancelled') {
    super(message);
    this.name = 'UploadCancelledError';
  }
}

interface XhrLike {
  upload?: {
    onprogress: ((ev: { lengthComputable?: boolean; loaded: number; total: number }) => void) | null;
  };
  status: number;
  responseText?: string;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  open(method: string, url: string, async?: boolean): void;
  setRequestHeader(name: string, value: string): void;
  send(body?: unknown): void;
  abort(): void;
}

function readResponseText(xhr: XhrLike): string {
  try {
    return xhr.responseText ?? '';
  } catch {
    // Some runtimes throw when the response isn't text
    return '';
  }
}

function normalizeUploadInput(input: UploadInput): CustomUploadInput {
  if ('data' in input) {
    return input;
  }
  return {
    name: input.name || 'attachment',
    type: input.type || 'application/octet-stream',
    size: input.size,
    data: input,
    sha256: input.sha256,
  };
}

function isAbortError(err: unknown): boolean {
  if (err instanceof UploadCancelledError) {
    return true;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return true;
  }
  return false;
}

/**
 * Default S3 presigned-PUT uploader. Uses XMLHttpRequest when available (for granular
 * upload progress in browsers and React Native) and falls back to `fetch` in Bun/Node.
 */
export const defaultFileUploader: FileUploader = async ({
  url,
  method,
  headers,
  body,
  signal,
  onProgress,
}) => {
  if (signal.aborted) {
    throw new UploadCancelledError();
  }

  const totalBytes =
    body instanceof Uint8Array
      ? body.byteLength
      : body instanceof ArrayBuffer
        ? body.byteLength
        : body.size;

  const XhrCtor = (globalThis as { XMLHttpRequest?: new () => XhrLike }).XMLHttpRequest;
  if (XhrCtor) {
    await new Promise<void>((resolve, reject) => {
      const xhr = new XhrCtor();
      let settled = false;

      const cleanup = () => {
        signal.removeEventListener('abort', handleAbort);
        xhr.onload = null;
        xhr.onerror = null;
        xhr.onabort = null;
        if (xhr.upload) {
          xhr.upload.onprogress = null;
        }
      };

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      const handleAbort = () => {
        try {
          xhr.abort();
        } catch {
          // Ignore abort errors
        }
        finish(new UploadCancelledError());
      };

      signal.addEventListener('abort', handleAbort, { once: true });

      xhr.open(method, url, true);
      for (const [k, v] of Object.entries(headers)) {
        // Browsers forbid setting Content-Length on XMLHttpRequest; skip to avoid console errors
        if (k.toLowerCase() === 'content-length') continue;
        xhr.setRequestHeader(k, v);
      }

      if (xhr.upload) {
        xhr.upload.onprogress = (ev) => {
          const total = ev.lengthComputable && ev.total > 0 ? ev.total : totalBytes;
          onProgress(ev.loaded, total);
        };
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(totalBytes, totalBytes);
          finish();
        } else {
          finish(new UploadRejectedError(xhr.status, readResponseText(xhr)));
        }
      };

      xhr.onerror = () => finish(new MeetClientError('UPLOAD_FAILED', 'File upload network error'));
      xhr.onabort = () => finish(new UploadCancelledError());

      xhr.send(body);
    });
    return;
  }

  // Fallback to standard fetch (Bun, Node 22+, Edge runtimes)
  onProgress(0, totalBytes);
  const fetchBody: BodyInit =
    body instanceof Uint8Array
      ? new Uint8Array(body)
      : body;
  const response = await fetch(url, {
    method,
    headers,
    body: fetchBody,
    signal,
  }).catch((err: unknown) => {
    if (signal.aborted) throw err;
    throw new MeetClientError('UPLOAD_FAILED', 'File upload network error');
  });

  if (!response.ok) {
    throw new UploadRejectedError(response.status, await response.text().catch(() => ''));
  }
  onProgress(totalBytes, totalBytes);
};

export const DEFAULT_MAX_CHAT_MESSAGES = 500;
/** The most the server gives in one page of history. */
const MISSED_PAGE_SIZE = 200;

export interface MeetChatClientDeps {
  readonly transport: SignalingTransport;
  readonly store: MeetStateStore;
  readonly getCryptoContext: () => ChatCryptoContext | null;
  readonly getRoomId: () => string | null;
  readonly uploader?: FileUploader;
  /** Maximum number of messages retained in memory (ring buffer cap, default: 500). */
  readonly maxMessages?: number;
  /** The name to show for a message's sender. */
  readonly getSenderName?: (message: ChatMessage) => string;
}

export class MeetChatClient {
  private readonly transport: SignalingTransport;
  private readonly store: MeetStateStore;
  private readonly getCryptoContext: () => ChatCryptoContext | null;
  private readonly getRoomId: () => string | null;
  private readonly uploader: FileUploader;
  private readonly maxMessages: number;

  private readonly getSenderName: (message: ChatMessage) => string;

  private uploadCounter = 0;
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(deps: MeetChatClientDeps) {
    this.transport = deps.transport;
    this.store = deps.store;
    this.getCryptoContext = deps.getCryptoContext;
    this.getRoomId = deps.getRoomId;
    this.uploader = deps.uploader ?? defaultFileUploader;
    this.getSenderName = deps.getSenderName ?? ((message) => message.senderDisplayName);
    this.maxMessages = Math.max(1, deps.maxMessages ?? DEFAULT_MAX_CHAT_MESSAGES);
  }

  uploadFile(input: UploadInput, options?: UploadFileOptions): UploadHandle {
    const file = normalizeUploadInput(input);
    const uploadId = `upl_${++this.uploadCounter}_${Math.random().toString(36).slice(2, 8)}`;
    const controller = new AbortController();
    this.activeControllers.set(uploadId, controller);

    let resolvedFileId: string | undefined;
    let cancelled = false;

    const patchUpload = (patch: Partial<FileUploadEntry>) => {
      this.store.setState((prev) => {
        const existing = prev.uploads[uploadId];
        if (!existing) {
          return prev;
        }
        return {
          ...prev,
          uploads: {
            ...prev.uploads,
            [uploadId]: {
              ...existing,
              ...patch,
            },
          },
        };
      });
    };

    const cancel = () => {
      if (cancelled) {
        return;
      }
      cancelled = true;
      patchUpload({ status: 'cancelled', error: 'Cancelled' });
      controller.abort();
      this.activeControllers.delete(uploadId);
    };

    this.store.setState((prev) => ({
      ...prev,
      uploads: {
        ...prev.uploads,
        [uploadId]: {
          uploadId,
          fileName: file.name,
          mimeType: file.type,
          size: file.size,
          progress: 0,
          loadedBytes: 0,
          status: 'pending',
          cancel,
        },
      },
    }));

    const promise = (async (): Promise<UploadedFileResult> => {
      try {
        if (cancelled || controller.signal.aborted) {
          throw new UploadCancelledError();
        }

        const presigned = await this.transport.request<PresignedUploadResult>('chat.requestUpload', {
          fileName: file.name,
          mimeType: file.type,
          size: file.size,
          ...(file.sha256 ? { sha256: file.sha256 } : {}),
        });

        resolvedFileId = presigned.fileId;

        if (cancelled || controller.signal.aborted) {
          throw new UploadCancelledError();
        }

        patchUpload({
          fileId: presigned.fileId,
          status: 'uploading',
        });

        await this.uploader({
          url: presigned.uploadUrl,
          method: presigned.method ?? 'PUT',
          headers: {
            'Content-Type': file.type,
            ...(presigned.headers ?? {}),
          },
          body: file.data,
          signal: controller.signal,
          onProgress: (loadedBytes, totalBytes) => {
            if (cancelled) {
              return;
            }
            const denom = totalBytes > 0 ? totalBytes : Math.max(file.size, 1);
            const progress = Math.max(0, Math.min(1, loadedBytes / denom));
            patchUpload({
              progress,
              loadedBytes,
              status: 'uploading',
            });
            options?.onProgress?.(progress, loadedBytes, denom);
          },
        });

        if (cancelled || controller.signal.aborted) {
          throw new UploadCancelledError();
        }

        patchUpload({
          fileId: presigned.fileId,
          progress: 1,
          loadedBytes: file.size,
          status: 'uploaded',
        });

        return {
          uploadId,
          fileId: presigned.fileId,
          storageKey: presigned.storageKey,
          fileName: file.name,
          mimeType: file.type,
          size: file.size,
          cancel,
        };
      } catch (err) {
        if (cancelled || controller.signal.aborted || isAbortError(err)) {
          patchUpload({ status: 'cancelled', error: 'Cancelled' });
          throw err instanceof UploadCancelledError ? err : new UploadCancelledError();
        }
        const message = err instanceof Error ? err.message : 'Upload failed';
        patchUpload({ status: 'failed', error: message, failure: err });
        throw err;
      } finally {
        this.activeControllers.delete(uploadId);
      }
    })();

    const handle: UploadHandle = {
      uploadId,
      get fileId() {
        return resolvedFileId;
      },
      promise,
      cancel,
      then: promise.then.bind(promise),
    };

    return handle;
  }

  async sendChatMessage(options: SendChatMessageOptions): Promise<ChatMessage | undefined> {
    const uploadedIds: string[] = [];

    if (options.files && options.files.length > 0) {
      const results = await Promise.all(
        options.files.map((file, idx) =>
          this.uploadFile(file, {
            onProgress: (progress) => options.onUploadProgress?.(idx, progress),
          }).promise,
        ),
      );
      for (const res of results) {
        uploadedIds.push(res.fileId);
      }
    }

    const attachmentIds = [...(options.attachmentIds ?? []), ...uploadedIds];
    const clientMessageId =
      options.clientMessageId ?? `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const cryptoCtx = this.getCryptoContext();

    let response: unknown;
    if (cryptoCtx) {
      const envelope = await encryptEnvelope({
        key: cryptoCtx.key,
        kid: cryptoCtx.kid,
        payload: {
          ...(options.text !== undefined ? { text: options.text } : {}),
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          ...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}),
          clientMessageId,
        },
        aad: cryptoCtx.roomId,
      });

      response = await this.transport.request('chat.send', {
        envelope,
        clientMessageId,
      });
    } else {
      response = await this.transport.request('chat.send', {
        ...(options.text !== undefined ? { text: options.text } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}),
        clientMessageId,
      });
    }

    if (response && typeof response === 'object') {
      const maybeMsg =
        'message' in response ? (response as { message: unknown }).message : response;
      const decoded = await this.decodeIncomingMessage(maybeMsg);
      if (decoded) {
        this.appendMessage(decoded);
        return decoded;
      }
    }

    return undefined;
  }

  async getAttachmentDownloadUrl(fileId: string): Promise<PresignedDownloadResult> {
    return this.transport.request<PresignedDownloadResult>('chat.requestDownload', { fileId });
  }

  async getHistory(options?: { limit?: number; before?: number }): Promise<ChatMessage[]> {
    const page = await this.fetchHistory(options);
    if (page.length > 0) {
      this.mergeMessages(page);
    }
    return page;
  }

  /**
   * Loads the messages sent at or after `since` (server time) that aren't here yet, adds them and
   * returns them, oldest first. Earlier ones are left out, so they never count as new.
   */
  async loadMissedMessages(since: number): Promise<ChatMessage[]> {
    const found = new Map<string, ChatMessage>();
    let before: number | undefined;
    while (found.size < this.maxMessages) {
      const page = await this.fetchHistory({ limit: MISSED_PAGE_SIZE, before });
      const sizeBefore = found.size;
      for (const message of page) {
        if (message.createdAt >= since) found.set(message.messageId, message);
      }
      const oldest = Math.min(...page.map((message) => message.createdAt));
      if (page.length < MISSED_PAGE_SIZE || oldest < since || found.size === sizeBefore) break;
      // Several messages can share a time, so ask for that one again
      before = oldest + 1;
    }

    const known = new Set(this.store.getSnapshot().messages.map((message) => message.messageId));
    const missed = [...found.values()]
      .filter((message) => !known.has(message.messageId))
      .sort((a, b) => a.createdAt - b.createdAt);
    if (missed.length > 0) this.mergeMessages(missed);
    return missed;
  }

  private async fetchHistory(options?: { limit?: number; before?: number }): Promise<ChatMessage[]> {
    const response = await this.transport.request<unknown>('chat.getHistory', {
      limit: options?.limit ?? 100,
      ...(options?.before !== undefined ? { before: options.before } : {}),
    });
    // After a key exchange the server seals the whole page as `{ envelope }`
    const raw = await this.openHistoryResponse(response);

    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as { messages?: unknown[] }).messages)
        ? (raw as { messages: unknown[] }).messages
        : [];

    const decoded: ChatMessage[] = [];
    for (const item of list) {
      const msg = await this.decodeIncomingMessage(item);
      if (msg) {
        decoded.push(msg);
      }
    }
    return this.withQuotedNames(decoded);
  }

  private async openHistoryResponse(response: unknown): Promise<unknown> {
    if (!response || typeof response !== 'object' || !('envelope' in response)) {
      return response;
    }
    const envelope = EncryptedEnvelopeSchema.parse(response.envelope);
    const cryptoCtx = this.getCryptoContext();
    if (!cryptoCtx) {
      throw new MeetClientError(
        'ENCRYPTION_KEY_MISSING',
        'Received encrypted chat history without an active session key',
      );
    }
    return decryptEnvelope<unknown>({
      key: cryptoCtx.key,
      envelope,
      expectedAad: envelope.aad !== undefined ? (this.getRoomId() ?? cryptoCtx.roomId) : undefined,
    });
  }

  async handleIncomingEvent(raw: unknown): Promise<ChatMessage | null> {
    const decoded = await this.decodeIncomingMessage(raw);
    if (!decoded) {
      return null;
    }
    this.appendMessage(decoded);
    return decoded;
  }

  async decodeIncomingMessage(raw: unknown): Promise<ChatMessage | null> {
    if (!raw || typeof raw !== 'object') {
      return null;
    }

    const record = raw as Record<string, unknown>;
    let candidate: Record<string, unknown> = record;

    if ('envelope' in record && record.envelope !== undefined) {
      const parsedEnv = EncryptedEnvelopeSchema.safeParse(record.envelope);
      if (!parsedEnv.success) {
        return null;
      }
      const cryptoCtx = this.getCryptoContext();
      if (!cryptoCtx) {
        throw new MeetClientError(
          'ENCRYPTION_KEY_MISSING',
          'Received encrypted chat message without an active session key',
        );
      }
      const envelope: EncryptedEnvelope = parsedEnv.data;
      const decrypted = await decryptEnvelope<Record<string, unknown>>({
        key: cryptoCtx.key,
        envelope,
        expectedAad: envelope.aad !== undefined ? (this.getRoomId() ?? cryptoCtx.roomId) : undefined,
      });

      const { envelope: _ignored, ...rest } = record;
      candidate = {
        ...rest,
        ...(decrypted && typeof decrypted === 'object' ? decrypted : {}),
      };
    }

    const parsed = ChatMessageSchema.safeParse({
      attachments: [],
      ...candidate,
    });
    if (!parsed.success) return null;
    const message = parsed.data;
    return this.withQuotedNames([
      { ...message, senderDisplayName: this.getSenderName(message) },
    ])[0]!;
  }

  /** A quote carries the name its author saw, so take the one shown on the message itself. */
  private withQuotedNames(messages: ChatMessage[]): ChatMessage[] {
    if (!messages.some((message) => message.replyTo)) return messages;
    const names = new Map<string, string>();
    for (const message of [...this.store.getSnapshot().messages, ...messages]) {
      names.set(message.messageId, message.senderDisplayName);
    }
    return messages.map((message) => {
      const name = message.replyTo && names.get(message.replyTo.messageId);
      return message.replyTo && name && name !== message.replyTo.senderDisplayName
        ? { ...message, replyTo: { ...message.replyTo, senderDisplayName: name } }
        : message;
    });
  }

  dismissUpload(uploadId: string): void {
    this.activeControllers.get(uploadId)?.abort();
    this.activeControllers.delete(uploadId);
    this.store.setState((prev) => {
      if (!prev.uploads[uploadId]) return prev;
      const { [uploadId]: _dismissed, ...uploads } = prev.uploads;
      return { ...prev, uploads };
    });
  }

  cancelAllUploads(): void {
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  private appendMessage(message: ChatMessage): void {
    const cap = this.maxMessages;
    this.store.setState((prev) => {
      const existing = prev.messages;
      // Backward scan finds immediate RPC+broadcast duplicates in O(1)
      for (let i = existing.length - 1; i >= 0; i -= 1) {
        if (existing[i]!.messageId === message.messageId) {
          return prev;
        }
      }

      const len = existing.length;
      const inOrder = len === 0 || existing[len - 1]!.createdAt <= message.createdAt;
      let next: ChatMessage[];
      if (inOrder) {
        // Fast path: already chronological, no O(N log N) sort needed
        if (len >= cap) {
          next = existing.slice(len - cap + 1);
          next.push(message);
        } else {
          next = [...existing, message];
        }
      } else {
        next = [...existing, message];
        next.sort((a, b) => a.createdAt - b.createdAt);
        if (next.length > cap) {
          next = next.slice(next.length - cap);
        }
      }
      return {
        ...prev,
        messages: next,
      };
    });
  }

  private mergeMessages(incoming: readonly ChatMessage[]): void {
    const cap = this.maxMessages;
    this.store.setState((prev) => {
      const byId = new Map<string, ChatMessage>();
      for (const m of prev.messages) {
        byId.set(m.messageId, m);
      }
      let added = false;
      for (const m of incoming) {
        if (!byId.has(m.messageId)) {
          byId.set(m.messageId, m);
          added = true;
        }
      }
      if (!added) {
        return prev;
      }
      let sorted = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
      if (sorted.length > cap) {
        sorted = sorted.slice(sorted.length - cap);
      }
      return {
        ...prev,
        messages: sorted,
      };
    });
  }
}
