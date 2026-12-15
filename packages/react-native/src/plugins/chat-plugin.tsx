import { useState, type ReactNode } from 'react';
import type { UploadInput } from '@scriptechn/meet-client-core';
import type { AttachmentDescriptor } from '@scriptechn/meet-protocol';
import type {
  MeetingPlugin,
  PluginComponentProps,
  ToolbarPlacement,
} from '@scriptechn/meet-react-core';
import {
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  createStyleSheet,
  openExternalUrl,
} from '../rn-primitives.js';

export interface MobileChatPluginOptions {
  readonly id?: string;
  readonly panelId?: string;
  readonly title?: string;
  readonly placement?: ToolbarPlacement;
  readonly toolbarOrder?: number;
  readonly panelOrder?: number;
  readonly keepMounted?: boolean;
  /**
   * Injectable mobile file picker callback (e.g. `expo-document-picker` or
   * `expo-image-picker`). Returning `null` or `undefined` cancels attachment selection.
   */
  readonly pickFile?: () => Promise<UploadInput | readonly UploadInput[] | null | undefined>;
  /**
   * Injectable handler invoked with a short-lived presigned S3 download URL when a user
   * taps a chat attachment. Defaults to React Native `Linking.openURL(url)`.
   */
  readonly openUrl?: (url: string, attachment: AttachmentDescriptor) => void | Promise<void>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(ts: number): string {
  const date = new Date(ts);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Built-in mobile encrypted chat + S3 file attachment plugin.
 *
 * Features:
 * - End-to-end envelope encryption badge synced with `ctx.state.encryptionActive`
 * - File attachment upload via injectable `pickFile` (e.g. `expo-document-picker`)
 * - Live upload progress percentage and per-file Cancel button
 * - Presigned attachment download via `commands.getAttachmentDownloadUrl` + `openUrl`
 */
export function createMobileChatPlugin(options: MobileChatPluginOptions = {}): MeetingPlugin {
  const pluginId = options.id ?? 'meet.mobile.chat';
  const panelId = options.panelId ?? 'chat';
  const title = options.title ?? 'Chat';
  const placement: ToolbarPlacement = options.placement ?? 'overflow';
  const toolbarOrder = options.toolbarOrder ?? 10;
  const panelOrder = options.panelOrder ?? 10;
  const keepMounted = options.keepMounted ?? true;

  function MobileChatPanel({ ctx }: PluginComponentProps): ReactNode {
    const [draft, setDraft] = useState('');
    const [sending, setSending] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [downloadingId, setDownloadingId] = useState<string | null>(null);

    const permissions = ctx.state.me?.permissions ?? [];
    const canSend = permissions.includes('chat:send');
    const canUploadFile = Boolean(options.pickFile) && permissions.includes('chat:file');
    const uploads = Object.values(ctx.state.uploads);
    const messages = ctx.state.messages;

    const handleSend = async () => {
      const text = draft.trim();
      if (!text || sending || !canSend) return;
      setSending(true);
      setErrorMessage(null);
      try {
        await ctx.commands.sendChatMessage({ text });
        setDraft('');
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to send message');
      } finally {
        setSending(false);
      }
    };

    const handleAttachFile = async () => {
      if (!options.pickFile || !canUploadFile) return;
      setErrorMessage(null);
      try {
        const picked = await options.pickFile();
        if (!picked) return;
        const files = Array.isArray(picked) ? [...picked] : [picked as UploadInput];
        if (files.length === 0) return;

        const uploadedIds: string[] = [];
        for (const file of files) {
          const handle = ctx.commands.uploadFile(file);
          const result = await handle.promise;
          uploadedIds.push(result.fileId);
        }

        const caption = draft.trim();
        await ctx.commands.sendChatMessage({
          ...(caption ? { text: caption } : {}),
          attachmentIds: uploadedIds,
        });
        if (caption) {
          setDraft('');
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'UploadCancelledError') {
          return;
        }
        setErrorMessage(err instanceof Error ? err.message : 'File upload failed');
      }
    };

    const handleOpenAttachment = async (attachment: AttachmentDescriptor) => {
      setDownloadingId(attachment.fileId);
      setErrorMessage(null);
      try {
        const res = await ctx.commands.getAttachmentDownloadUrl(attachment.fileId);
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(res.downloadUrl);
        } catch {
          throw new Error('Invalid download URL');
        }
        const isSafeUrl =
          parsedUrl.protocol === 'https:' ||
          (parsedUrl.protocol === 'http:' &&
            (parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1'));
        if (!isSafeUrl) {
          throw new Error(`Blocked unsafe download URL protocol: ${parsedUrl.protocol}`);
        }
        if (options.openUrl) {
          await options.openUrl(res.downloadUrl, attachment);
        } else {
          await openExternalUrl(res.downloadUrl);
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to open attachment');
      } finally {
        setDownloadingId(null);
      }
    };

    return (
      <View style={styles.container} testID="mobile-chat-panel">
        <View style={styles.securityBanner}>
          <Text style={styles.securityText}>
            {ctx.state.encryptionActive
              ? 'Encrypted chat session active (AES-256-GCM)'
              : 'Standard signaling transport'}
          </Text>
        </View>

        {errorMessage && (
          <View style={styles.errorBanner} testID="mobile-chat-error">
            <Text style={styles.errorText}>{errorMessage}</Text>
          </View>
        )}

        <ScrollView style={styles.messageList} contentContainerStyle={styles.messageListContent}>
          {messages.length === 0 ? (
            <Text style={styles.emptyText}>No messages yet. Start the conversation below.</Text>
          ) : (
            messages.map((msg) => {
              const isMine = msg.senderPeerId === ctx.state.me?.peerId;
              return (
                <View
                  key={msg.messageId}
                  testID={`mobile-chat-msg-${msg.messageId}`}
                  style={[styles.messageBubble, isMine && styles.messageBubbleMine]}
                >
                  <View style={styles.messageHeader}>
                    <Text style={styles.senderName}>{msg.senderDisplayName}</Text>
                    <Text style={styles.timestamp}>{formatTime(msg.createdAt)}</Text>
                  </View>
                  {msg.text ? <Text style={styles.messageText}>{msg.text}</Text> : null}
                  {msg.attachments.length > 0 && (
                    <View style={styles.attachmentList}>
                      {msg.attachments.map((att) => (
                        <Pressable
                          key={att.fileId}
                          onPress={() => {
                            void handleOpenAttachment(att);
                          }}
                          disabled={downloadingId === att.fileId}
                          testID={`mobile-chat-attachment-${att.fileId}`}
                          style={styles.attachmentChip}
                        >
                          <Text style={styles.attachmentName} numberOfLines={1}>
                            {att.fileName}
                          </Text>
                          <Text style={styles.attachmentMeta}>
                            {downloadingId === att.fileId ? 'Opening...' : formatBytes(att.size)}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  )}
                </View>
              );
            })
          )}
        </ScrollView>

        {/* Active / recent S3 file uploads with progress bar & cancel */}
        {uploads.length > 0 && (
          <View style={styles.uploadTray} testID="mobile-chat-upload-tray">
            {uploads.map((upload) => {
              const pct = Math.round(upload.progress * 100);
              const cancellable = upload.status === 'pending' || upload.status === 'uploading';
              return (
                <View
                  key={upload.uploadId}
                  testID={`mobile-chat-upload-${upload.uploadId}`}
                  style={styles.uploadRow}
                >
                  <View style={styles.uploadInfo}>
                    <Text style={styles.uploadName} numberOfLines={1}>
                      {upload.fileName}
                    </Text>
                    <Text style={styles.uploadStatus}>
                      {upload.status === 'uploading'
                        ? `Uploading ${pct}%`
                        : upload.status === 'uploaded'
                          ? 'Uploaded'
                          : upload.status === 'cancelled'
                            ? 'Cancelled'
                            : upload.status === 'failed'
                              ? upload.error ?? 'Failed'
                              : 'Preparing...'}
                    </Text>
                  </View>
                  {cancellable && (
                    <Pressable
                      onPress={upload.cancel}
                      testID={`mobile-chat-upload-cancel-${upload.uploadId}`}
                      style={styles.cancelUploadBtn}
                    >
                      <Text style={styles.cancelUploadText}>Cancel</Text>
                    </Pressable>
                  )}
                </View>
              );
            })}
          </View>
        )}

        {/* Composer */}
        {canSend ? (
          <View style={styles.composer}>
            {canUploadFile && (
              <Pressable
                onPress={() => {
                  void handleAttachFile();
                }}
                testID="mobile-chat-attach-btn"
                style={styles.attachBtn}
                accessibilityLabel="Attach file"
              >
                <Text style={styles.attachBtnText}>+ File</Text>
              </Pressable>
            )}
            <TextInput
              value={draft}
              onChangeText={setDraft}
              placeholder="Write a message..."
              placeholderTextColor="#64748b"
              style={styles.input}
              returnKeyType="send"
              onSubmitEditing={() => {
                void handleSend();
              }}
              testID="mobile-chat-input"
            />
            <Pressable
              onPress={() => {
                void handleSend();
              }}
              disabled={sending || draft.trim().length === 0}
              testID="mobile-chat-send-btn"
              style={[
                styles.sendBtn,
                (sending || draft.trim().length === 0) && styles.sendBtnDisabled,
              ]}
            >
              <Text style={styles.sendBtnText}>{sending ? '...' : 'Send'}</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.readOnlyBar}>
            <Text style={styles.readOnlyText}>Chat is read-only for your role</Text>
          </View>
        )}
      </View>
    );
  }

  return {
    id: pluginId,
    panels: [
      {
        id: panelId,
        title,
        order: panelOrder,
        keepMounted,
        component: MobileChatPanel,
        badge: (ctx) => (ctx.state.messages.length > 0 ? ctx.state.messages.length : null),
      },
    ],
    toolbar: [
      {
        id: `${panelId}-toggle`,
        label: title,
        placement,
        order: toolbarOrder,
        active: (ctx) => ctx.commands.activePanelId === panelId,
        badge: (ctx) => (ctx.state.messages.length > 0 ? ctx.state.messages.length : null),
        onPress: (ctx) => {
          ctx.commands.togglePanel(panelId);
        },
      },
    ],
  };
}

const styles = createStyleSheet({
  container: {
    flex: 1,
    gap: 10,
  },
  securityBanner: {
    backgroundColor: '#132436',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  securityText: {
    color: '#7dd3fc',
    fontSize: 11,
    fontWeight: '600',
  },
  errorBanner: {
    backgroundColor: '#450a0a',
    borderRadius: 8,
    padding: 8,
  },
  errorText: {
    color: '#fecaca',
    fontSize: 12,
  },
  messageList: {
    flex: 1,
  },
  messageListContent: {
    gap: 8,
    paddingVertical: 4,
  },
  emptyText: {
    color: '#94a3b8',
    fontSize: 13,
    textAlign: 'center',
    marginTop: 24,
  },
  messageBubble: {
    backgroundColor: '#1e293b',
    borderRadius: 12,
    padding: 10,
    maxWidth: '88%',
    alignSelf: 'flex-start',
  },
  messageBubbleMine: {
    backgroundColor: '#0c4a6e',
    alignSelf: 'flex-end',
  },
  messageHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 4,
  },
  senderName: {
    color: '#e2e8f0',
    fontSize: 11,
    fontWeight: '700',
  },
  timestamp: {
    color: '#94a3b8',
    fontSize: 10,
  },
  messageText: {
    color: '#f8fafc',
    fontSize: 14,
  },
  attachmentList: {
    marginTop: 6,
    gap: 6,
  },
  attachmentChip: {
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  attachmentName: {
    color: '#38bdf8',
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1,
  },
  attachmentMeta: {
    color: '#cbd5e1',
    fontSize: 11,
  },
  uploadTray: {
    gap: 6,
    paddingVertical: 6,
    borderTopWidth: 1,
    borderColor: '#1e293b',
  },
  uploadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#172033',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
  },
  uploadInfo: {
    flex: 1,
  },
  uploadName: {
    color: '#f8fafc',
    fontSize: 12,
    fontWeight: '600',
  },
  uploadStatus: {
    color: '#94a3b8',
    fontSize: 11,
  },
  cancelUploadBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    backgroundColor: '#7f1d1d',
  },
  cancelUploadText: {
    color: '#fecaca',
    fontSize: 11,
    fontWeight: '700',
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingTop: 8,
    borderTopWidth: 1,
    borderColor: '#1e293b',
  },
  attachBtn: {
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#1e293b',
  },
  attachBtnText: {
    color: '#38bdf8',
    fontSize: 12,
    fontWeight: '700',
  },
  input: {
    flex: 1,
    backgroundColor: '#1e293b',
    color: '#f8fafc',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  sendBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#0284c7',
  },
  sendBtnDisabled: {
    opacity: 0.45,
  },
  sendBtnText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '700',
  },
  readOnlyBar: {
    paddingVertical: 10,
    alignItems: 'center',
  },
  readOnlyText: {
    color: '#94a3b8',
    fontSize: 12,
  },
});
