import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { FileUploadEntry, UploadInput } from '@scriptechn/meet-client-core';
import type { AttachmentDescriptor, ChatMessage } from '@scriptechn/meet-protocol';
import {
  useChat,
  useParticipants,
  type MeetingPlugin,
  type MeetingPluginContext,
  type PanelDef,
  type PluginComponentProps,
  type ToolbarItemDef,
  type ToolbarPlacement,
} from '@scriptechn/meet-react-core';
import type { LocalizedByLabel } from '../components/MobilePanelSheet.js';
import { MeetIcon } from '../icons.js';
import { ProgressBar } from '../motion.js';
import {
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  openExternalUrl,
  type RNScrollViewHandle,
} from '../rn-primitives.js';
import {
  DEFAULT_MOBILE_MEET_LABELS,
  createThemedStyles,
  useMobileMeetTheme,
  type MobileMeetLabels,
} from '../theme.js';
import { ActionButton, Avatar, ControlButton, Notice } from '../ui.js';

export interface MobileChatPluginOptions {
  readonly id?: string;
  readonly panelId?: string;
  /** Fixed title. Omit it to follow `labels.chatTitle` from the active theme. */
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

const GROUP_WINDOW_MS = 5 * 60_000;

/** Throws unless the presigned URL is HTTPS, or plain HTTP to this machine during development. */
function assertSafeDownloadUrl(raw: string, labels: MobileMeetLabels): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(labels.attachmentInvalidUrl);
  }
  const isLocalhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalhost)) {
    throw new Error(labels.attachmentBlockedUrl(url.protocol));
  }
}

function MessageRow({
  message,
  isMine,
  startsGroup,
  endsGroup,
  openingFileId,
  onOpenAttachment,
}: {
  readonly message: ChatMessage;
  readonly isMine: boolean;
  readonly startsGroup: boolean;
  readonly endsGroup: boolean;
  readonly openingFileId: string | null;
  readonly onOpenAttachment: (attachment: AttachmentDescriptor) => void;
}): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const { colors } = tokens;
  const fileColor = isMine ? colors.bubbleMineText : colors.accentText;
  return (
    <View
      testID={`mobile-chat-msg-${message.messageId}`}
      style={[styles.row, isMine && styles.rowMine, startsGroup && styles.rowGroupStart]}
    >
      {!isMine && (
        <View style={styles.avatarColumn}>
          {endsGroup && <Avatar name={message.senderDisplayName} size={28} />}
        </View>
      )}
      <View style={[styles.stack, isMine && styles.stackMine]}>
        {startsGroup && (
          <Text style={styles.meta}>
            {isMine ? labels.you : message.senderDisplayName} · {formatTime(message.createdAt)}
          </Text>
        )}
        {message.text ? (
          <View
            style={[
              styles.bubble,
              isMine && styles.bubbleMine,
              endsGroup &&
                message.attachments.length === 0 &&
                (isMine ? styles.bubbleMineTail : styles.bubbleTail),
            ]}
          >
            <Text style={[styles.messageText, isMine && styles.messageTextMine]}>
              {message.text}
            </Text>
          </View>
        ) : null}
        {message.attachments.map((attachment) => {
          const opening = openingFileId === attachment.fileId;
          const detail = opening ? labels.attachmentOpening : formatBytes(attachment.size);
          return (
            <Pressable
              key={attachment.fileId}
              onPress={() => onOpenAttachment(attachment)}
              disabled={opening}
              testID={`mobile-chat-attachment-${attachment.fileId}`}
              accessibilityRole="button"
              accessibilityLabel={`${attachment.fileName}, ${detail}`}
              accessibilityState={{ busy: opening }}
              style={({ pressed }) => [
                styles.fileCard,
                isMine && styles.fileCardMine,
                pressed && styles.pressed,
              ]}
            >
              <View style={[styles.fileGlyph, isMine && styles.fileGlyphMine]}>
                <MeetIcon name="file" size={20} color={fileColor} />
              </View>
              <View style={styles.fileInfo}>
                <Text style={[styles.fileName, isMine && styles.messageTextMine]} numberOfLines={1}>
                  {attachment.fileName}
                </Text>
                <Text style={[styles.fileMeta, isMine && styles.fileMetaMine]}>{detail}</Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function describeUpload(upload: FileUploadEntry, labels: MobileMeetLabels): string {
  switch (upload.status) {
    case 'uploading':
      return labels.uploadProgress(Math.round(upload.progress * 100));
    case 'uploaded':
      return labels.uploadComplete;
    case 'cancelled':
      return labels.uploadCancelled;
    case 'failed':
      return upload.error ?? labels.uploadFailed;
    case 'pending':
      return labels.uploadPreparing;
  }
}

function UploadCard({ upload }: { readonly upload: FileUploadEntry }): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const active = upload.status === 'pending' || upload.status === 'uploading';
  const failed = upload.status === 'failed';
  return (
    <View testID={`mobile-chat-upload-${upload.uploadId}`} style={styles.uploadCard}>
      <View style={styles.fileGlyph}>
        <MeetIcon name="file" size={20} color={tokens.colors.accentText} />
      </View>
      <View style={styles.fileInfo}>
        <Text style={styles.fileName} numberOfLines={1}>
          {upload.fileName}
        </Text>
        <Text style={[styles.fileMeta, failed && styles.uploadFailed]} numberOfLines={2}>
          {describeUpload(upload, labels)}
        </Text>
        {active && (
          <ProgressBar
            progress={upload.progress}
            trackStyle={styles.progressTrack}
            fillStyle={styles.progressFill}
            accessibilityLabel={upload.fileName}
            testID={`mobile-chat-upload-progress-${upload.uploadId}`}
          />
        )}
      </View>
      {active && (
        <ActionButton
          compact
          tone="secondary"
          label={labels.cancelUpload}
          accessibilityLabel={`${labels.cancelUpload}, ${upload.fileName}`}
          onPress={upload.cancel}
          testID={`mobile-chat-upload-cancel-${upload.uploadId}`}
        />
      )}
    </View>
  );
}

/**
 * Built-in mobile encrypted chat + S3 file attachment plugin.
 *
 * - Bubbles grouped by sender, with an encryption badge synced to the live encryption state
 * - File attachments via injectable `pickFile` (e.g. `expo-document-picker`), with live
 *   progress and a Cancel button per file
 * - Presigned attachment downloads via `commands.getAttachmentDownloadUrl` + `openUrl`,
 *   restricted to `https:` (or localhost during development)
 * - Unread count on the toolbar badge
 */
export function createMobileChatPlugin(options: MobileChatPluginOptions = {}): MeetingPlugin {
  const pluginId = options.id ?? 'meet.mobile.chat';
  const panelId = options.panelId ?? 'chat';
  const title = options.title ?? DEFAULT_MOBILE_MEET_LABELS.chatTitle;
  const labelKey = options.title === undefined ? 'chatTitle' : undefined;
  const placement: ToolbarPlacement = options.placement ?? 'overflow';
  const toolbarOrder = options.toolbarOrder ?? 10;
  const panelOrder = options.panelOrder ?? 10;
  const keepMounted = options.keepMounted ?? true;

  // Server timestamp of the newest message shown while the panel was open.
  let lastReadAt = 0;
  const countUnread = (ctx: MeetingPluginContext): number | null => {
    if (ctx.commands.activePanelId === panelId) return null;
    const myPeerId = ctx.state.me?.peerId;
    const unread = ctx.state.messages.filter(
      (message) => message.createdAt > lastReadAt && message.senderPeerId !== myPeerId,
    ).length;
    return unread > 0 ? unread : null;
  };

  function MobileChatPanel({ ctx }: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const { tokens, labels } = useMobileMeetTheme();
    const [draft, setDraft] = useState('');
    const [sending, setSending] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [downloadingId, setDownloadingId] = useState<string | null>(null);
    const listRef = useRef<RNScrollViewHandle | null>(null);

    // `ctx.state` is a live getter that never triggers a render, so subscribe through hooks.
    const { messages, uploads: allUploads, encryptionActive } = useChat();
    const { me } = useParticipants();
    const permissions = me?.permissions ?? [];
    const canSend = permissions.includes('chat:send');
    const canUploadFile = Boolean(options.pickFile) && permissions.includes('chat:file');
    // Finished uploads already appear as attachments in the conversation.
    const uploads = allUploads.filter((upload) => upload.status !== 'uploaded');
    const isOpen = ctx.commands.activePanelId === panelId;

    useEffect(() => {
      if (!isOpen) return;
      for (const message of messages) lastReadAt = Math.max(lastReadAt, message.createdAt);
    }, [isOpen, messages]);

    const handleSend = async () => {
      const text = draft.trim();
      if (!text || sending || !canSend) return;
      setSending(true);
      setErrorMessage(null);
      try {
        await ctx.commands.sendChatMessage({ text });
        setDraft('');
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : labels.chatSendFailed);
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
        setErrorMessage(err instanceof Error ? err.message : labels.uploadFailed);
      }
    };

    const handleOpenAttachment = async (attachment: AttachmentDescriptor) => {
      setDownloadingId(attachment.fileId);
      setErrorMessage(null);
      try {
        const res = await ctx.commands.getAttachmentDownloadUrl(attachment.fileId);
        assertSafeDownloadUrl(res.downloadUrl, labels);
        if (options.openUrl) {
          await options.openUrl(res.downloadUrl, attachment);
        } else {
          await openExternalUrl(res.downloadUrl);
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : labels.attachmentOpenFailed);
      } finally {
        setDownloadingId(null);
      }
    };

    const canSubmit = draft.trim().length > 0 && !sending;

    return (
      <View style={styles.container} testID="mobile-chat-panel">
        <View style={styles.security} testID="mobile-chat-encryption">
          <MeetIcon
            name={encryptionActive ? 'lock' : 'shield'}
            size={12}
            color={
              encryptionActive ? tokens.colors.successText : tokens.colors.textMuted
            }
          />
          <Text style={[styles.securityText, encryptionActive && styles.securityTextOn]}>
            {encryptionActive ? labels.chatEncrypted : labels.chatNotEncrypted}
          </Text>
        </View>

        <ScrollView
          ref={listRef}
          style={styles.list}
          contentContainerStyle={[styles.listContent, messages.length === 0 && styles.listEmpty]}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => listRef.current?.scrollToEnd?.({ animated: true })}
          // The keyboard or the upload tray shrank the list: keep the newest message in view
          onLayout={() => listRef.current?.scrollToEnd?.({ animated: false })}
        >
          {messages.length === 0 ? (
            <View style={styles.empty}>
              <View style={styles.emptyGlyph}>
                <MeetIcon name="chat" size={26} color={tokens.colors.textMuted} />
              </View>
              <Text style={styles.emptyTitle}>{labels.chatEmptyTitle}</Text>
              <Text style={styles.emptyText}>{labels.chatEmptyMessage}</Text>
            </View>
          ) : (
            messages.map((message, index) => {
              const previous = messages[index - 1];
              const next = messages[index + 1];
              const joins = (a: ChatMessage | undefined, b: ChatMessage | undefined) =>
                Boolean(
                  a &&
                    b &&
                    a.senderPeerId === b.senderPeerId &&
                    b.createdAt - a.createdAt < GROUP_WINDOW_MS,
                );
              return (
                <MessageRow
                  key={message.messageId}
                  message={message}
                  isMine={message.senderPeerId === me?.peerId}
                  startsGroup={!joins(previous, message)}
                  endsGroup={!joins(message, next)}
                  openingFileId={downloadingId}
                  onOpenAttachment={(attachment) => {
                    void handleOpenAttachment(attachment);
                  }}
                />
              );
            })
          )}
        </ScrollView>

        {errorMessage && (
          <Notice tone="danger" testID="mobile-chat-error">
            {errorMessage}
          </Notice>
        )}

        {uploads.length > 0 && (
          <View style={styles.uploadTray} testID="mobile-chat-upload-tray">
            {uploads.map((upload) => (
              <UploadCard key={upload.uploadId} upload={upload} />
            ))}
          </View>
        )}

        {canSend ? (
          <View style={styles.composer}>
            {canUploadFile && (
              <ControlButton
                icon="plus"
                label={labels.chatAttach}
                size={44}
                onPress={() => {
                  void handleAttachFile();
                }}
                testID="mobile-chat-attach-btn"
              />
            )}
            <TextInput
              value={draft}
              onChangeText={setDraft}
              placeholder={labels.chatPlaceholder}
              placeholderTextColor={tokens.colors.textMuted}
              accessibilityLabel={labels.chatPlaceholder}
              style={styles.input}
              returnKeyType="send"
              onSubmitEditing={() => {
                void handleSend();
              }}
              testID="mobile-chat-input"
            />
            <ControlButton
              icon="send"
              label={labels.chatSend}
              tone="active"
              size={44}
              busy={sending}
              disabled={!canSubmit}
              onPress={() => {
                void handleSend();
              }}
              testID="mobile-chat-send-btn"
            />
          </View>
        ) : (
          <Text style={styles.readOnly}>{labels.chatReadOnly}</Text>
        )}
      </View>
    );
  }

  const panel: PanelDef & LocalizedByLabel = {
    id: panelId,
    title,
    labelKey,
    icon: 'chat',
    order: panelOrder,
    keepMounted,
    component: MobileChatPanel,
    badge: countUnread,
  };
  const toolbarItem: ToolbarItemDef & LocalizedByLabel = {
    id: `${panelId}-toggle`,
    label: title,
    labelKey,
    icon: 'chat',
    placement,
    order: toolbarOrder,
    active: (ctx) => ctx.commands.activePanelId === panelId,
    badge: countUnread,
    onPress: (ctx) => {
      ctx.commands.togglePanel(panelId);
    },
  };

  return { id: pluginId, panels: [panel], toolbar: [toolbarItem] };
}

const useStyles = createThemedStyles(({ colors, radii, typography }) => ({
  container: { flex: 1, gap: 10 },
  pressed: { opacity: 0.75 },

  security: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  securityText: { ...typography.caption, color: colors.textMuted },
  securityTextOn: { color: colors.successText },

  list: { flex: 1 },
  listContent: { paddingVertical: 6, gap: 3 },
  listEmpty: { flexGrow: 1, justifyContent: 'center' },
  empty: { alignItems: 'center', gap: 4, paddingHorizontal: 24 },
  emptyGlyph: {
    width: 60,
    height: 60,
    borderRadius: 30,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceMuted,
    marginBottom: 8,
  },
  emptyTitle: { ...typography.headline, color: colors.text },
  emptyText: { ...typography.footnote, color: colors.textMuted, textAlign: 'center' },

  row: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingEnd: 44 },
  rowMine: { justifyContent: 'flex-end', paddingEnd: 0, paddingStart: 52 },
  rowGroupStart: { marginTop: 12 },
  avatarColumn: { width: 28 },
  stack: { flexShrink: 1, alignItems: 'flex-start', gap: 3 },
  stackMine: { alignItems: 'flex-end' },
  meta: { ...typography.caption, color: colors.textMuted, paddingHorizontal: 4, marginBottom: 1 },
  bubble: {
    backgroundColor: colors.bubbleOther,
    borderRadius: radii.large,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  bubbleMine: { backgroundColor: colors.bubbleMine },
  bubbleTail: { borderBottomStartRadius: 6 },
  bubbleMineTail: { borderBottomEndRadius: 6 },
  messageText: { ...typography.body, color: colors.bubbleOtherText },
  messageTextMine: { color: colors.bubbleMineText },

  fileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minWidth: 210,
    padding: 10,
    paddingEnd: 16,
    borderRadius: radii.medium,
    backgroundColor: colors.bubbleOther,
  },
  fileCardMine: { backgroundColor: colors.bubbleMine },
  fileGlyph: {
    width: 40,
    height: 40,
    borderRadius: radii.small,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accentSoft,
  },
  fileGlyphMine: { backgroundColor: 'transparent' },
  fileInfo: { flex: 1, gap: 1 },
  fileName: { ...typography.label, color: colors.text },
  fileMeta: { ...typography.caption, color: colors.textMuted },
  fileMetaMine: { color: colors.bubbleMineText, opacity: 0.85 },

  uploadTray: { gap: 8 },
  uploadCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 10,
    borderRadius: radii.medium,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  uploadFailed: { color: colors.dangerText },
  progressTrack: {
    height: 5,
    marginTop: 6,
    borderRadius: radii.pill,
    overflow: 'hidden',
    backgroundColor: colors.surfacePressed,
  },
  progressFill: { height: 5, borderRadius: radii.pill, backgroundColor: colors.accent },

  composer: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: {
    ...typography.body,
    flex: 1,
    minHeight: 44,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceMuted,
    color: colors.text,
  },
  readOnly: {
    ...typography.footnote,
    color: colors.textMuted,
    textAlign: 'center',
    paddingVertical: 10,
  },
}));
