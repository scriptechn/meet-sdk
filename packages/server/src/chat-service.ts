import crypto from 'node:crypto';
import {
  DEFAULT_UPLOAD_POLICY,
  MeetProtocolError,
  sanitizeFileName,
  type AttachmentDescriptor,
  type ChatMessage,
  type ChatReplyPreview,
  type ParticipantSnapshot,
  type PresignedDownloadResult,
  type PresignedUploadResult,
  type StorageAdapter,
  type UploadPolicy,
} from '@scriptechn/meet-protocol';
import {
  DEFAULT_CHAT_HISTORY_MAX,
  DEFAULT_ROOM_TTL_SECONDS,
  type RoomStateStore,
} from './state/store.js';
import type { MeetingChatConfig, PendingUploadRecord, VerifiedFileRecord } from './types.js';

export interface ChatServiceOptions {
  stateStore: RoomStateStore;
  storage?: StorageAdapter;
  uploadPolicy?: Partial<UploadPolicy>;
  chatConfig?: MeetingChatConfig;
}

export class ChatService {
  private readonly stateStore: RoomStateStore;
  private readonly storage?: StorageAdapter;
  private readonly uploadPolicy: UploadPolicy;
  private readonly chatConfig?: MeetingChatConfig;
  private readonly keyPrefix: string;
  private readonly maxEphemeralHistory: number;
  private readonly ephemeralHistoryTtlSeconds: number;

  constructor(options: ChatServiceOptions) {
    this.stateStore = options.stateStore;
    this.storage = options.storage;
    this.uploadPolicy = {
      ...DEFAULT_UPLOAD_POLICY,
      ...(options.uploadPolicy ?? {}),
    };
    this.chatConfig = options.chatConfig;
    this.keyPrefix = (options.chatConfig?.storageKeyPrefix ?? 'meet').replace(/^\/+|\/+$/g, '');
    this.maxEphemeralHistory =
      options.chatConfig?.maxEphemeralHistory ?? DEFAULT_CHAT_HISTORY_MAX;
    this.ephemeralHistoryTtlSeconds =
      options.chatConfig?.ephemeralHistoryTtlSeconds ?? DEFAULT_ROOM_TTL_SECONDS;
  }

  async requestUpload(params: {
    roomId: string;
    participant: ParticipantSnapshot;
    fileName: string;
    mimeType: string;
    size: number;
    sha256?: string;
  }): Promise<PresignedUploadResult> {
    if (!this.storage) {
      throw new MeetProtocolError('STORAGE_NOT_CONFIGURED', 'File storage is not configured');
    }

    if (params.size <= 0 || params.size > this.uploadPolicy.maxFileSizeBytes) {
      throw new MeetProtocolError(
        'FILE_POLICY_VIOLATION',
        `File size exceeds maximum allowed (${this.uploadPolicy.maxFileSizeBytes} bytes)`,
      );
    }

    if (!this.uploadPolicy.allowedMimeTypes.includes(params.mimeType)) {
      throw new MeetProtocolError(
        'FILE_POLICY_VIOLATION',
        `MIME type "${params.mimeType}" is not permitted`,
      );
    }

    const safeName = sanitizeFileName(params.fileName);
    const fileId = crypto.randomUUID();
    const storageKey = `${this.keyPrefix}/${params.roomId}/files/${fileId}/${safeName}`;

    const presigned = await this.storage.createPresignedUpload({
      key: storageKey,
      contentType: params.mimeType,
      contentLength: params.size,
      expiresInSeconds: this.uploadPolicy.uploadUrlTtlSeconds,
      metadata: {
        roomId: params.roomId,
        fileId,
        uploadedBy: params.participant.participantId,
      },
    });

    const pendingRecord: PendingUploadRecord = {
      fileId,
      roomId: params.roomId,
      uploadedByPeerId: params.participant.peerId,
      uploadedByParticipantId: params.participant.participantId,
      fileName: safeName,
      mimeType: params.mimeType,
      expectedSize: params.size,
      ...(params.sha256 ? { sha256: params.sha256 } : {}),
      storageKey,
      createdAt: Date.now(),
      expiresAt: presigned.expiresAt,
    };

    await this.stateStore.setPendingUpload(
      pendingRecord,
      this.uploadPolicy.uploadUrlTtlSeconds + 60,
    );

    return {
      fileId,
      storageKey,
      uploadUrl: presigned.uploadUrl,
      method: 'PUT',
      headers: presigned.headers,
      expiresAt: presigned.expiresAt,
    };
  }

  async sendMessage(params: {
    roomId: string;
    participant: ParticipantSnapshot;
    text?: string;
    attachmentIds?: string[];
    replyTo?: ChatReplyPreview;
    clientMessageId?: string;
  }): Promise<ChatMessage> {
    const uniqueAttachmentIds = params.attachmentIds
      ? [...new Set(params.attachmentIds)]
      : [];

    const hasText = typeof params.text === 'string' && params.text.length > 0;
    if (!hasText && uniqueAttachmentIds.length === 0) {
      throw new MeetProtocolError(
        'INVALID_PAYLOAD',
        'Chat message must include text or at least one attachment',
      );
    }

    const attachments: AttachmentDescriptor[] = [];

    if (uniqueAttachmentIds.length > 0) {
      if (!this.storage) {
        throw new MeetProtocolError('STORAGE_NOT_CONFIGURED', 'File storage is not configured');
      }

      const resolvedPending: Array<{ pending: PendingUploadRecord; actualSize: number }> = [];

      // Verify ALL attachments exist and comply with policy BEFORE committing any state
      for (const fileId of uniqueAttachmentIds) {
        const pending = await this.stateStore.getPendingUpload(params.roomId, fileId);
        if (!pending || pending.uploadedByPeerId !== params.participant.peerId) {
          throw new MeetProtocolError(
            'FILE_NOT_VERIFIED',
            `Attachment "${fileId}" is not a valid pending upload for this participant`,
          );
        }

        const head = await this.storage.headObject(pending.storageKey);
        if (!head.exists) {
          throw new MeetProtocolError(
            'FILE_NOT_VERIFIED',
            `Attachment "${fileId}" has not been uploaded to storage`,
          );
        }

        const actualSize = head.size ?? pending.expectedSize;
        if (actualSize <= 0 || actualSize > this.uploadPolicy.maxFileSizeBytes) {
          throw new MeetProtocolError(
            'FILE_POLICY_VIOLATION',
            `Attachment "${fileId}" violates file size policy`,
          );
        }
        if (head.size !== undefined && head.size !== pending.expectedSize) {
          throw new MeetProtocolError(
            'FILE_POLICY_VIOLATION',
            `Attachment "${fileId}" uploaded size does not match declared size`,
          );
        }
        if (head.contentType) {
          const normalizedActual = head.contentType.split(';')[0]?.trim().toLowerCase();
          if (normalizedActual && normalizedActual !== pending.mimeType.toLowerCase()) {
            throw new MeetProtocolError(
              'FILE_POLICY_VIOLATION',
              `Attachment "${fileId}" uploaded Content-Type does not match declared MIME type`,
            );
          }
        }

        resolvedPending.push({ pending, actualSize });
      }

      const uploadedAt = Date.now();
      for (const { pending, actualSize } of resolvedPending) {
        const descriptor: AttachmentDescriptor = {
          fileId: pending.fileId,
          fileName: pending.fileName,
          mimeType: pending.mimeType,
          size: actualSize,
          ...(pending.sha256 ? { sha256: pending.sha256 } : {}),
          storageKey: pending.storageKey,
          uploadedBy: params.participant.participantId,
          uploadedAt,
        };
        attachments.push(descriptor);

        const verifiedRecord: VerifiedFileRecord = {
          fileId: pending.fileId,
          roomId: params.roomId,
          storageKey: pending.storageKey,
          fileName: pending.fileName,
          mimeType: pending.mimeType,
          size: actualSize,
          uploadedBy: params.participant.participantId,
          uploadedAt,
        };
        await this.stateStore.setVerifiedFile(verifiedRecord, this.ephemeralHistoryTtlSeconds);
        await this.stateStore.deletePendingUpload(params.roomId, pending.fileId);
      }
    }

    const message: ChatMessage = {
      messageId: crypto.randomUUID(),
      roomId: params.roomId,
      senderPeerId: params.participant.peerId,
      senderParticipantId: params.participant.participantId,
      senderDisplayName: params.participant.displayName,
      ...(params.text !== undefined ? { text: params.text } : {}),
      attachments,
      ...(params.replyTo !== undefined ? { replyTo: params.replyTo } : {}),
      createdAt: Date.now(),
      ...(params.clientMessageId !== undefined
        ? { clientMessageId: params.clientMessageId }
        : {}),
    };

    await this.stateStore.appendChatMessage(
      params.roomId,
      message,
      this.maxEphemeralHistory,
      this.ephemeralHistoryTtlSeconds,
    );

    if (this.chatConfig?.onMessage) {
      await this.chatConfig.onMessage(params.roomId, message);
    }

    return message;
  }

  async getHistory(params: {
    roomId: string;
    limit: number;
    before?: number;
    participant: ParticipantSnapshot;
  }): Promise<ChatMessage[]> {
    if (this.chatConfig?.loadHistory) {
      return this.chatConfig.loadHistory(params.roomId, {
        limit: params.limit,
        before: params.before,
        participant: params.participant,
      });
    }
    return this.stateStore.listChatMessages(params.roomId, {
      limit: params.limit,
      before: params.before,
    });
  }

  async requestDownload(params: {
    roomId: string;
    fileId: string;
    participant: ParticipantSnapshot;
  }): Promise<PresignedDownloadResult> {
    if (!this.storage) {
      throw new MeetProtocolError('STORAGE_NOT_CONFIGURED', 'File storage is not configured');
    }

    let fileRecord = await this.stateStore.getVerifiedFile(params.roomId, params.fileId);

    // Fallback to history lookup if verified file TTL expired while host history still holds it
    if (!fileRecord) {
      const history = await this.getHistory({
        roomId: params.roomId,
        limit: 200,
        participant: params.participant,
      });
      for (const msg of history) {
        const found = msg.attachments.find((att) => att.fileId === params.fileId);
        if (found) {
          fileRecord = {
            fileId: found.fileId,
            roomId: params.roomId,
            storageKey: found.storageKey,
            fileName: found.fileName,
            mimeType: found.mimeType,
            size: found.size,
            uploadedBy: found.uploadedBy,
            uploadedAt: found.uploadedAt,
          };
          break;
        }
      }
    }

    if (!fileRecord || fileRecord.roomId !== params.roomId) {
      throw new MeetProtocolError('FILE_NOT_FOUND', 'File not found in this room');
    }

    const download = await this.storage.createPresignedDownload({
      key: fileRecord.storageKey,
      fileName: fileRecord.fileName,
      expiresInSeconds: this.uploadPolicy.downloadUrlTtlSeconds,
    });

    return {
      fileId: fileRecord.fileId,
      downloadUrl: download.downloadUrl,
      expiresAt: download.expiresAt,
    };
  }
}
