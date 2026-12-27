import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  asSdkOperation,
  type FileUploadEntry,
  type UploadInput,
} from '@scriptechn/meet-client-core';
import type {
  AttachmentDescriptor,
  ChatMessage,
  ChatReplyPreview,
} from '@scriptechn/meet-protocol';
import {
  describeFailure,
  describeUploadFailure,
  useChat,
  useMeeting,
  useParticipants,
  type ChatTypingPeer,
  type MeetFormatters,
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
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  openExternalUrl,
  useRNPrimitives,
  type RNScrollViewHandle,
} from '../rn-primitives.js';
import {
  DEFAULT_MOBILE_MEET_LABELS,
  createThemedStyles,
  directionStyle,
  useMobileMeetTheme,
  type MobileMeetLabels,
} from '../theme.js';
import { ActionButton, Avatar, ControlButton, FILL, Notice } from '../ui.js';

/**
 * Portable upload descriptor accepted by mobile pickers (`expo-document-picker`,
 * `expo-image-picker`). Optional `previewUri` / `uri` lets the attachment staging strip
 * show an instant local thumbnail for safe raster images before upload.
 */
export type MobileUploadInput = UploadInput & {
  readonly previewUri?: string;
  readonly uri?: string;
};

/** What the user tapped: a file, a picture that isn't showing yet, or Open in the picture view. */
export interface MobileOpenUrlContext {
  readonly source: 'file' | 'image' | 'viewer';
}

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
  readonly pickFile?: () => Promise<
    MobileUploadInput | readonly MobileUploadInput[] | null | undefined
  >;
  /**
   * Injectable handler invoked with a short-lived presigned S3 download URL when a user
   * taps a chat attachment. Defaults to React Native `Linking.openURL(url)`.
   */
  readonly openUrl?: (
    url: string,
    attachment: AttachmentDescriptor,
    context: MobileOpenUrlContext,
  ) => void | Promise<void>;
  /** Load the messages sent earlier when the chat opens on a connected call (default: `true`). */
  readonly autoLoadHistory?: boolean;
}

/**
 * Strictly allowlisted raster image MIME types eligible for inline `<Image>` previews.
 * `image/svg+xml` is intentionally excluded and ALWAYS rendered as a downloadable file card.
 */
const INLINE_RASTER_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/avif',
]);

export function isSafeInlineImageMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return INLINE_RASTER_IMAGE_MIME_TYPES.has(normalized);
}

const LOCAL_PREVIEW_PROTOCOLS: ReadonlySet<string> = new Set([
  'file:',
  'content:',
  'ph:',
  'assets-library:',
]);

function isSafeLocalPreviewUri(raw: string | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (LOCAL_PREVIEW_PROTOCOLS.has(parsed.protocol)) return true;
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export type RichTextSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'link'; readonly text: string; readonly href: string };

const HTTP_URL_REGEX = /\bhttps?:\/\/[^\s<>"']+/gi;
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?']);

function trimBalancedTrailingPunctuation(raw: string): {
  readonly url: string;
  readonly trailing: string;
} {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (TRAILING_PUNCTUATION.has(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const opener = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      const slice = raw.slice(0, end);
      const opens = slice.split(opener).length - 1;
      const closes = slice.split(ch).length - 1;
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

/**
 * Splits message text into plain runs and strictly validated `https://` / `http://` links.
 * Dangerous schemes (`javascript:`, `data:`, `vbscript:`, etc.) always remain plain text.
 */
export function parseSafeTextLinks(text: string): readonly RichTextSegment[] {
  if (!text) return [];
  const segments: RichTextSegment[] = [];
  let lastIndex = 0;
  HTTP_URL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = HTTP_URL_REGEX.exec(text)) !== null) {
    const start = match.index;
    const rawMatch = match[0];
    const { url, trailing } = trimBalancedTrailingPunctuation(rawMatch);

    let validatedHref: string | null = null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        validatedHref = parsed.toString();
      }
    } catch {
      validatedHref = null;
    }

    if (!validatedHref) continue;

    if (start > lastIndex) {
      segments.push({ kind: 'text', text: text.slice(lastIndex, start) });
    }
    segments.push({ kind: 'link', text: url, href: validatedHref });
    lastIndex = start + rawMatch.length - trailing.length;
  }

  if (lastIndex < text.length) {
    segments.push({ kind: 'text', text: text.slice(lastIndex) });
  }
  return segments;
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

function formatTypingLine(peers: readonly ChatTypingPeer[], labels: MobileMeetLabels): string | null {
  if (peers.length === 0) return null;
  if (peers.length === 1) return labels.chatTypingOne(peers[0]!.displayName);
  if (peers.length === 2) {
    return labels.chatTypingTwo(peers[0]!.displayName, peers[1]!.displayName);
  }
  return labels.chatTypingMany(peers.length);
}

function buildReplyPreview(message: ChatMessage): ChatReplyPreview {
  const trimmed = message.text?.trim();
  const textPreview = trimmed
    ? trimmed.length > 240
      ? `${trimmed.slice(0, 237)}…`
      : trimmed
    : undefined;
  return {
    messageId: message.messageId.slice(0, 128),
    senderDisplayName: message.senderDisplayName.slice(0, 128),
    ...(textPreview ? { textPreview } : {}),
    ...(message.attachments.length > 0 ? { attachmentCount: message.attachments.length } : {}),
    ...(message.attachments.length === 1 && message.attachments[0]!.fileName
      ? { attachmentName: message.attachments[0]!.fileName.slice(0, 255) }
      : {}),
  };
}

function describeReplySnippet(reply: ChatReplyPreview, labels: MobileMeetLabels): string {
  if (reply.textPreview?.trim()) return reply.textPreview.trim();
  if (reply.attachmentName) return reply.attachmentName;
  if (reply.attachmentCount && reply.attachmentCount > 0) {
    return labels.chatAttachmentCount(reply.attachmentCount);
  }
  return '';
}

const GROUP_WINDOW_MS = 5 * 60_000;
const TYPING_IDLE_MS = 3_000;
const IMAGE_URL_EXPIRY_BUFFER_MS = 15_000;
const DEFAULT_IMAGE_URL_CACHE_MS = 5 * 60_000;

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

interface CachedImageUrl {
  readonly url: string;
  readonly expiresAt: number;
}

interface StagedAttachment {
  readonly id: string;
  readonly file: MobileUploadInput;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly previewUri?: string;
}

interface LightboxState {
  readonly attachment: AttachmentDescriptor;
  readonly url: string;
}

function RichMessageText({
  messageId,
  text,
  isMine,
  onOpenLink,
}: {
  readonly messageId: string;
  readonly text: string;
  readonly isMine: boolean;
  readonly onOpenLink: (href: string) => void;
}): ReactNode {
  const styles = useStyles();
  const segments = useMemo(() => parseSafeTextLinks(text), [text]);
  const hasLinks = segments.some((seg) => seg.kind === 'link');

  if (!hasLinks) {
    return <Text style={[styles.messageText, isMine && styles.messageTextMine]}>{text}</Text>;
  }

  return (
    <Text style={[styles.messageText, isMine && styles.messageTextMine]}>
      {segments.map((seg, idx) =>
        seg.kind === 'link' ? (
          <Text
            key={`${idx}:${seg.href}`}
            style={[styles.linkText, isMine && styles.linkTextMine]}
            accessibilityRole="link"
            onPress={() => onOpenLink(seg.href)}
            testID={`mobile-chat-link-${messageId}-${idx}`}
          >
            {seg.text}
          </Text>
        ) : (
          seg.text
        ),
      )}
    </Text>
  );
}

function QuotedReplyBlock({
  reply,
  isMine,
  messageId,
}: {
  readonly reply: ChatReplyPreview;
  readonly isMine: boolean;
  readonly messageId: string;
}): ReactNode {
  const styles = useStyles();
  const { labels } = useMobileMeetTheme();
  const snippet = describeReplySnippet(reply, labels);

  return (
    <View
      style={[styles.quoteBox, isMine && styles.quoteBoxMine]}
      testID={`mobile-chat-quote-${messageId}`}
    >
      <Text
        style={[styles.quoteSender, isMine && styles.quoteSenderMine]}
        numberOfLines={1}
      >
        {reply.senderDisplayName}
      </Text>
      {snippet !== '' && (
        <Text
          style={[styles.quoteText, isMine && styles.quoteTextMine]}
          numberOfLines={2}
        >
          {snippet}
        </Text>
      )}
    </View>
  );
}

function MessageRow({
  message,
  isMine,
  startsGroup,
  endsGroup,
  canReply,
  openingFileId,
  imageUrls,
  imageErrors,
  onOpenAttachment,
  onOpenLightbox,
  onReply,
  onOpenLink,
}: {
  readonly message: ChatMessage;
  readonly isMine: boolean;
  readonly startsGroup: boolean;
  readonly endsGroup: boolean;
  readonly canReply: boolean;
  readonly openingFileId: string | null;
  readonly imageUrls: Readonly<Record<string, CachedImageUrl>>;
  readonly imageErrors: Readonly<Record<string, string>>;
  readonly onOpenAttachment: (attachment: AttachmentDescriptor) => void;
  readonly onOpenLightbox: (attachment: AttachmentDescriptor, url: string) => void;
  readonly onReply: (message: ChatMessage) => void;
  readonly onOpenLink: (href: string) => void;
}): ReactNode {
  const styles = useStyles();
  const { tokens, labels, formatters } = useMobileMeetTheme();
  const { colors } = tokens;
  const fileColor = isMine ? colors.bubbleMineText : colors.accentText;
  const hasBubbleContent = Boolean(message.text || message.replyTo);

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
        <View style={[styles.metaRow, isMine && styles.metaRowMine]}>
          {startsGroup && (
            <Text style={styles.meta}>
              {isMine ? labels.you : message.senderDisplayName} · {' '}
              {(formatters.time ?? formatTime)(message.createdAt)}
            </Text>
          )}
          {canReply && (
            <Pressable
              onPress={() => onReply(message)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={`${labels.chatReply}, ${message.senderDisplayName}`}
              testID={`mobile-chat-reply-btn-${message.messageId}`}
              style={({ pressed }) => [styles.replyAction, pressed && styles.pressed]}
            >
              <MeetIcon name="reply" size={13} color={colors.textMuted} />
            </Pressable>
          )}
        </View>

        {hasBubbleContent ? (
          <View
            style={[
              styles.bubble,
              isMine && styles.bubbleMine,
              endsGroup &&
                message.attachments.length === 0 &&
                (isMine ? styles.bubbleMineTail : styles.bubbleTail),
            ]}
          >
            {message.replyTo && (
              <QuotedReplyBlock
                reply={message.replyTo}
                isMine={isMine}
                messageId={message.messageId}
              />
            )}
            {message.text ? (
              <RichMessageText
                messageId={message.messageId}
                text={message.text}
                isMine={isMine}
                onOpenLink={onOpenLink}
              />
            ) : null}
          </View>
        ) : null}

        {message.attachments.map((attachment) => {
          const opening = openingFileId === attachment.fileId;
          const detail = opening ? labels.attachmentOpening : (formatters.fileSize ?? formatBytes)(attachment.size);
          const isRasterImage = isSafeInlineImageMimeType(attachment.mimeType);
          const cachedImage = isRasterImage ? imageUrls[attachment.fileId] : undefined;
          const imageError = isRasterImage ? imageErrors[attachment.fileId] : undefined;

          if (isRasterImage && !imageError) {
            return (
              <Pressable
                key={attachment.fileId}
                onPress={() => {
                  if (cachedImage) {
                    onOpenLightbox(attachment, cachedImage.url);
                  } else {
                    onOpenAttachment(attachment);
                  }
                }}
                disabled={opening}
                testID={`mobile-chat-attachment-${attachment.fileId}`}
                accessibilityRole="button"
                accessibilityLabel={labels.chatImagePreview(attachment.fileName)}
                accessibilityState={{ busy: !cachedImage || opening }}
                style={({ pressed }) => [
                  styles.imageCard,
                  isMine && styles.imageCardMine,
                  pressed && styles.pressed,
                ]}
              >
                {cachedImage ? (
                  <Image
                    source={{ uri: cachedImage.url }}
                    resizeMode="cover"
                    style={styles.inlineImage}
                    accessibilityLabel={attachment.fileName}
                    testID={`mobile-chat-image-${attachment.fileId}`}
                  />
                ) : (
                  <View
                    style={styles.inlineImagePlaceholder}
                    testID={`mobile-chat-image-loading-${attachment.fileId}`}
                  >
                    <ActivityIndicator size="small" color={fileColor} />
                    <Text style={[styles.fileMeta, isMine && styles.fileMetaMine]}>
                      {labels.chatImageLoading}
                    </Text>
                  </View>
                )}
                <View style={styles.imageFooter}>
                  <Text
                    style={[styles.fileName, isMine && styles.messageTextMine]}
                    numberOfLines={1}
                    ellipsizeMode="middle"
                  >
                    {attachment.fileName}
                  </Text>
                  <Text style={[styles.fileMeta, isMine && styles.fileMetaMine]}>{detail}</Text>
                </View>
              </Pressable>
            );
          }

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
                <Text
                  style={[styles.fileName, isMine && styles.messageTextMine]}
                  numberOfLines={1}
                  ellipsizeMode="middle"
                >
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

function ImageLightboxModal({
  lightbox,
  opening,
  onOpenExternal,
  onClose,
}: {
  readonly lightbox: LightboxState | null;
  readonly opening: boolean;
  readonly onOpenExternal: (attachment: AttachmentDescriptor) => void;
  readonly onClose: () => void;
}): ReactNode {
  const styles = useStyles();
  const { tokens, labels, formatters, rtl } = useMobileMeetTheme();

  if (!lightbox) return null;

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
      testID="mobile-chat-lightbox-modal"
    >
      <View style={[styles.lightboxBackdrop, directionStyle(rtl)]} testID="mobile-chat-lightbox">
        <View style={styles.lightboxHeader}>
          <View style={styles.lightboxMeta}>
            <Text style={styles.lightboxTitle} numberOfLines={1} ellipsizeMode="middle">
              {lightbox.attachment.fileName}
            </Text>
            <Text style={styles.lightboxSubtitle}>
              {(formatters.fileSize ?? formatBytes)(lightbox.attachment.size)}
            </Text>
          </View>
          <View style={styles.lightboxActions}>
            <Pressable
              onPress={() => onOpenExternal(lightbox.attachment)}
              disabled={opening}
              accessibilityRole="button"
              accessibilityLabel={labels.chatLightboxOpen}
              testID="mobile-chat-lightbox-open"
              style={({ pressed }) => [styles.lightboxBtn, pressed && styles.pressed]}
            >
              <Text style={styles.lightboxBtnText}>
                {opening ? labels.attachmentOpening : labels.chatLightboxOpen}
              </Text>
            </Pressable>
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel={labels.chatLightboxClose}
              testID="mobile-chat-lightbox-close"
              hitSlop={8}
              style={({ pressed }) => [styles.lightboxCloseBtn, pressed && styles.pressed]}
            >
              <MeetIcon name="close" size={16} color={tokens.colors.mediaText} />
            </Pressable>
          </View>
        </View>
        <View style={styles.lightboxStage}>
          <Image
            source={{ uri: lightbox.url }}
            resizeMode="contain"
            style={styles.lightboxImage}
            accessibilityLabel={lightbox.attachment.fileName}
            testID="mobile-chat-lightbox-image"
          />
        </View>
      </View>
    </Modal>
  );
}

function describeUpload(
  upload: FileUploadEntry,
  labels: MobileMeetLabels,
  formatters: MeetFormatters,
): string {
  switch (upload.status) {
    case 'uploading':
      return labels.uploadProgress(Math.round(upload.progress * 100));
    case 'uploaded':
      return labels.uploadComplete;
    case 'cancelled':
      return labels.uploadCancelled;
    case 'failed':
      return describeUploadFailure(upload.failure, labels.uploadFailed, labels.uploadRefused, formatters);
    case 'pending':
      return labels.uploadPreparing;
  }
}

function UploadCard({
  upload,
  onDismiss,
}: {
  readonly upload: FileUploadEntry;
  readonly onDismiss: (uploadId: string) => void;
}): ReactNode {
  const styles = useStyles();
  const { tokens, labels, formatters } = useMobileMeetTheme();
  const active = upload.status === 'pending' || upload.status === 'uploading';
  const failed = upload.status === 'failed';
  return (
    <View testID={`mobile-chat-upload-${upload.uploadId}`} style={styles.uploadCard}>
      <View style={styles.fileGlyph}>
        <MeetIcon name="file" size={20} color={tokens.colors.accentText} />
      </View>
      <View style={styles.fileInfo}>
        <Text style={styles.fileName} numberOfLines={1} ellipsizeMode="middle">
          {upload.fileName}
        </Text>
        <Text style={[styles.fileMeta, failed && styles.uploadFailed]} numberOfLines={2}>
          {describeUpload(upload, labels, formatters)}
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
      {failed && (
        <Pressable
          onPress={() => onDismiss(upload.uploadId)}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={labels.chatRemoveAttachment(upload.fileName)}
          testID={`mobile-chat-upload-dismiss-${upload.uploadId}`}
          style={({ pressed }) => [styles.stagedRemove, pressed && styles.pressed]}
        >
          <MeetIcon name="close" size={12} color={tokens.colors.textMuted} />
        </Pressable>
      )}
    </View>
  );
}

/**
 * Built-in mobile encrypted rich chat + S3 file & inline image attachment plugin.
 *
 * - Bubbles grouped by sender, with an encryption badge synced to the live encryption state
 * - Inline raster image thumbnails (strictly JPEG/PNG/WebP/GIF/HEIC/AVIF; SVG stays a file card)
 *   with lazy presigned URL caching and a full-screen lightbox viewer
 * - Removable attachment staging strip above the composer so users can add a caption before sending
 * - Quoted replies (`replyTo`), live typing indicators (`typingPeers`), and safe `http(s)` links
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
  const autoLoadHistory = options.autoLoadHistory ?? true;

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
    const { tokens, labels, formatters } = useMobileMeetTheme();
    const primitives = useRNPrimitives();
    const [draft, setDraft] = useState('');
    const [sending, setSending] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [downloadingId, setDownloadingId] = useState<string | null>(null);
    const [stagedAttachments, setStagedAttachments] = useState<readonly StagedAttachment[]>([]);
    const [replyTo, setReplyTo] = useState<ChatReplyPreview | null>(null);
    const [imageUrls, setImageUrls] = useState<Readonly<Record<string, CachedImageUrl>>>({});
    const [imageErrors, setImageErrors] = useState<Readonly<Record<string, string>>>({});
    const [lightbox, setLightbox] = useState<LightboxState | null>(null);
    const listRef = useRef<RNScrollViewHandle | null>(null);
    const stagedSeqRef = useRef(0);
    const inFlightImagesRef = useRef<Set<string>>(new Set());
    const imageUrlsRef = useRef(imageUrls);
    imageUrlsRef.current = imageUrls;
    const imageErrorsRef = useRef(imageErrors);
    imageErrorsRef.current = imageErrors;
    const mountedRef = useRef(true);
    const isTypingRef = useRef(false);
    const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const labelsRef = useRef(labels);
    labelsRef.current = labels;

    // `ctx.state` is a live getter that never triggers a render, so subscribe through hooks.
    const {
      messages,
      uploads: allUploads,
      typingPeers,
      encryptionActive,
      sendTyping,
      dismissUpload,
      getDownloadUrl,
      loadHistory,
    } = useChat();
    const { connectionState, roomId } = useMeeting();
    const historyLoadedForRef = useRef<string | null>(null);
    const getDownloadUrlRef = useRef(getDownloadUrl);
    getDownloadUrlRef.current = getDownloadUrl;
    const { me } = useParticipants();
    const permissions = me?.permissions ?? [];
    const canSend = permissions.includes('chat:send');
    const canUploadFile = Boolean(options.pickFile) && permissions.includes('chat:file');
    // Finished uploads already appear as attachments in the conversation.
    const uploads = allUploads.filter(
      (upload) => upload.status !== 'uploaded' && upload.status !== 'cancelled',
    );
    const isOpen = ctx.commands.activePanelId === panelId;

    const visibleTypingPeers = useMemo(
      () => typingPeers.filter((peer) => peer.peerId !== me?.peerId),
      [typingPeers, me?.peerId],
    );
    const typingText = formatTypingLine(visibleTypingPeers, labels);

    const stopTyping = useCallback(() => {
      if (typingTimerRef.current !== null) {
        clearTimeout(typingTimerRef.current);
        typingTimerRef.current = null;
      }
      if (isTypingRef.current) {
        isTypingRef.current = false;
        void sendTyping(false).catch(() => undefined);
      }
    }, [sendTyping]);

    useEffect(() => {
      if (!isOpen) {
        stopTyping();
        return;
      }
      for (const message of messages) lastReadAt = Math.max(lastReadAt, message.createdAt);
    }, [isOpen, messages, stopTyping]);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        stopTyping();
      };
    }, [stopTyping]);

    // Load earlier messages when the chat is first open, once per call. Messages already shown are
    // merged by id. A hidden panel waits, so old messages never raise the unread badge. What was
    // sent while the line was down is fetched by the client itself.
    useEffect(() => {
      if (!autoLoadHistory) return;
      if (connectionState !== 'connected' || !roomId) {
        if (connectionState !== 'held' && connectionState !== 'reconnecting') {
          historyLoadedForRef.current = null;
        }
        return;
      }
      if (!isOpen || historyLoadedForRef.current === roomId) return;
      historyLoadedForRef.current = roomId;
      void loadHistory({ limit: 100 }).catch(() => {
        // Non-fatal if history is unavailable; reopening the chat tries again
        historyLoadedForRef.current = null;
      });
    }, [connectionState, roomId, isOpen, loadHistory]);

    // Lazily fetch & cache short-lived presigned download URLs for safe inline raster images.
    useEffect(() => {
      if (!isOpen) return;
      const now = Date.now();

      for (const message of messages) {
        for (const attachment of message.attachments) {
          if (!isSafeInlineImageMimeType(attachment.mimeType)) continue;
          const fileId = attachment.fileId;
          const cached = imageUrlsRef.current[fileId];
          const isValidCached = cached && cached.expiresAt > now + IMAGE_URL_EXPIRY_BUFFER_MS;
          if (
            isValidCached ||
            imageErrorsRef.current[fileId] ||
            inFlightImagesRef.current.has(fileId)
          ) {
            continue;
          }

          inFlightImagesRef.current.add(fileId);
          void getDownloadUrlRef
            .current(fileId)
            .then((res) => {
              assertSafeDownloadUrl(res.downloadUrl, labelsRef.current);
              if (!mountedRef.current) return;
              const expiresAt =
                typeof res.expiresAt === 'number' && res.expiresAt > Date.now()
                  ? res.expiresAt
                  : Date.now() + DEFAULT_IMAGE_URL_CACHE_MS;
              setImageUrls((prev) => ({
                ...prev,
                [fileId]: { url: res.downloadUrl, expiresAt },
              }));
            })
            .catch((err) => {
              if (!mountedRef.current) return;
              const reason = describeFailure(err, labelsRef.current.attachmentOpenFailed);
              setImageErrors((prev) => ({ ...prev, [fileId]: reason }));
            })
            .finally(() => {
              inFlightImagesRef.current.delete(fileId);
            });
        }
      }
    }, [isOpen, messages]);

    const handleChangeDraft = (nextText: string) => {
      setDraft(nextText);
      if (!canSend) return;
      if (nextText.trim().length > 0) {
        isTypingRef.current = true;
        // MeetClient throttles repeated `sendTyping(true)` calls internally so continuous typing
        // refreshes remote typing indicators without flooding signaling.
        void sendTyping(true).catch(() => undefined);
        if (typingTimerRef.current !== null) clearTimeout(typingTimerRef.current);
        typingTimerRef.current = setTimeout(() => {
          typingTimerRef.current = null;
          if (isTypingRef.current) {
            isTypingRef.current = false;
            void sendTyping(false).catch(() => undefined);
          }
        }, TYPING_IDLE_MS);
      } else {
        stopTyping();
      }
    };

    const handleAttachFile = async () => {
      if (!options.pickFile || !canUploadFile) return;
      setErrorMessage(null);
      try {
        const picked = await options.pickFile();
        if (!picked) return;
        const files = Array.isArray(picked) ? [...picked] : [picked as MobileUploadInput];
        if (files.length === 0) return;

        const nextStaged: StagedAttachment[] = files.map((file) => {
          stagedSeqRef.current += 1;
          const rawPreview = file.previewUri ?? file.uri;
          const previewUri =
            isSafeInlineImageMimeType(file.type) && isSafeLocalPreviewUri(rawPreview)
              ? rawPreview
              : undefined;
          return {
            id: `staged-${stagedSeqRef.current}`,
            file,
            name: file.name || 'attachment',
            type: file.type || 'application/octet-stream',
            size: file.size ?? 0,
            ...(previewUri ? { previewUri } : {}),
          };
        });
        setStagedAttachments((prev) => [...prev, ...nextStaged]);
      } catch (err) {
        setErrorMessage(describeFailure(err, labels.uploadFailed));
      }
    };

    const handleRemoveStaged = (id: string) => {
      setStagedAttachments((prev) => prev.filter((item) => item.id !== id));
    };

    const handleSend = async () => {
      const text = draft.trim();
      const pendingFiles = stagedAttachments;
      const pendingReply = replyTo;
      if ((!text && pendingFiles.length === 0) || sending || !canSend) return;

      setSending(true);
      setErrorMessage(null);
      stopTyping();

      if (pendingFiles.length > 0) {
        setStagedAttachments([]);
      }
      // This attempt replaces the ones that failed before it
      for (const upload of uploads) {
        if (upload.status === 'failed') dismissUpload(upload.uploadId);
      }

      let uploading: StagedAttachment | null = null;
      try {
        const uploadedIds: string[] = [];
        for (const item of pendingFiles) {
          uploading = item;
          const handle = ctx.commands.uploadFile(item.file);
          const result = await handle.promise;
          uploadedIds.push(result.fileId);
        }
        uploading = null;

        await ctx.commands.sendChatMessage({
          ...(text ? { text } : {}),
          ...(uploadedIds.length > 0 ? { attachmentIds: uploadedIds } : {}),
          ...(pendingReply ? { replyTo: pendingReply } : {}),
        });
        setDraft('');
        setReplyTo(null);
      } catch (err) {
        const cancelled = err instanceof Error && err.name === 'UploadCancelledError';
        // Only the file that was cancelled goes; the rest wait for the next try
        const kept = cancelled ? pendingFiles.filter((item) => item !== uploading) : pendingFiles;
        if (kept.length > 0) {
          setStagedAttachments((prev) => [...kept, ...prev]);
        }
        if (cancelled) return;
        setErrorMessage(
          uploading
            ? describeUploadFailure(err, labels.uploadFailed, labels.uploadRefused, formatters)
            : labels.chatSendFailed,
        );
      } finally {
        setSending(false);
      }
    };

    const handleOpenAttachment = async (
      attachment: AttachmentDescriptor,
      source: MobileOpenUrlContext['source'],
    ) => {
      setDownloadingId(attachment.fileId);
      setErrorMessage(null);
      try {
        const res = await ctx.commands.getAttachmentDownloadUrl(attachment.fileId);
        assertSafeDownloadUrl(res.downloadUrl, labels);
        if (options.openUrl) {
          await options.openUrl(res.downloadUrl, attachment, { source });
        } else {
          await asSdkOperation(() => openExternalUrl(res.downloadUrl, primitives.Linking));
        }
      } catch (err) {
        setErrorMessage(describeFailure(err, labels.attachmentOpenFailed));
      } finally {
        setDownloadingId(null);
      }
    };

    const handleOpenLightbox = (attachment: AttachmentDescriptor, url: string) => {
      try {
        assertSafeDownloadUrl(url, labels);
        setLightbox({ attachment, url });
      } catch (err) {
        setErrorMessage(describeFailure(err, labels.attachmentOpenFailed));
      }
    };

    const handleOpenLink = (href: string) => {
      try {
        const parsed = new URL(href);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return;
        void openExternalUrl(parsed.toString(), primitives.Linking);
      } catch {
        // Ignore malformed links
      }
    };

    const canSubmit = (draft.trim().length > 0 || stagedAttachments.length > 0) && !sending;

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
                  canReply={canSend}
                  openingFileId={downloadingId}
                  imageUrls={imageUrls}
                  imageErrors={imageErrors}
                  onOpenAttachment={(attachment) => {
                    void handleOpenAttachment(
                      attachment,
                      isSafeInlineImageMimeType(attachment.mimeType) ? 'image' : 'file',
                    );
                  }}
                  onOpenLightbox={handleOpenLightbox}
                  onReply={(target) => setReplyTo(buildReplyPreview(target))}
                  onOpenLink={handleOpenLink}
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

        {typingText && (
          <View
            style={styles.typingRow}
            accessibilityLiveRegion="polite"
            testID="mobile-chat-typing-indicator"
          >
            <Text style={styles.typingText} numberOfLines={1}>
              {typingText}
            </Text>
          </View>
        )}

        {uploads.length > 0 && (
          <View style={styles.uploadTray} testID="mobile-chat-upload-tray">
            {uploads.map((upload) => (
              <UploadCard key={upload.uploadId} upload={upload} onDismiss={dismissUpload} />
            ))}
          </View>
        )}

        {stagedAttachments.length > 0 && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.stagedScroll}
            contentContainerStyle={styles.stagedStrip}
            testID="mobile-chat-staged-strip"
          >
            {stagedAttachments.map((item) => (
              <View
                key={item.id}
                style={styles.stagedChip}
                testID={`mobile-chat-staged-${item.id}`}
              >
                {item.previewUri ? (
                  <Image
                    source={{ uri: item.previewUri }}
                    resizeMode="cover"
                    style={styles.stagedThumb}
                    accessibilityLabel={item.name}
                    testID={`mobile-chat-staged-thumb-${item.id}`}
                  />
                ) : (
                  <View style={styles.stagedIcon}>
                    <MeetIcon
                      name={isSafeInlineImageMimeType(item.type) ? 'image' : 'file'}
                      size={18}
                      color={tokens.colors.accentText}
                    />
                  </View>
                )}
                <View style={styles.stagedMeta}>
                  <Text style={styles.stagedName} numberOfLines={1} ellipsizeMode="middle">
                    {item.name}
                  </Text>
                  <Text style={styles.stagedSize}>{(formatters.fileSize ?? formatBytes)(item.size)}</Text>
                </View>
                <Pressable
                  onPress={() => handleRemoveStaged(item.id)}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={labels.chatRemoveAttachment(item.name)}
                  testID={`mobile-chat-staged-remove-${item.id}`}
                  style={({ pressed }) => [styles.stagedRemove, pressed && styles.pressed]}
                >
                  <MeetIcon name="close" size={12} color={tokens.colors.textMuted} />
                </Pressable>
              </View>
            ))}
          </ScrollView>
        )}

        {replyTo && canSend && (
          <View style={styles.replyBar} testID="mobile-chat-reply-bar">
            <View style={styles.replyBarBody}>
              <Text style={styles.replyBarTitle} numberOfLines={1}>
                {labels.chatReplyingTo(replyTo.senderDisplayName)}
              </Text>
              {describeReplySnippet(replyTo, labels) !== '' && (
                <Text style={styles.replyBarSnippet} numberOfLines={1}>
                  {describeReplySnippet(replyTo, labels)}
                </Text>
              )}
            </View>
            <Pressable
              onPress={() => setReplyTo(null)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={labels.chatCancelReply}
              testID="mobile-chat-reply-cancel"
              style={({ pressed }) => [styles.replyBarClose, pressed && styles.pressed]}
            >
              <MeetIcon name="close" size={13} color={tokens.colors.textMuted} />
            </Pressable>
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
              onChangeText={handleChangeDraft}
              placeholder={
                stagedAttachments.length > 0
                  ? labels.chatCaptionPlaceholder
                  : labels.chatPlaceholder
              }
              placeholderTextColor={tokens.colors.textMuted}
              accessibilityLabel={
                stagedAttachments.length > 0
                  ? labels.chatCaptionPlaceholder
                  : labels.chatPlaceholder
              }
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

        <ImageLightboxModal
          lightbox={lightbox}
          opening={lightbox !== null && downloadingId === lightbox.attachment.fileId}
          onOpenExternal={(attachment) => {
            void handleOpenAttachment(attachment, 'viewer');
          }}
          onClose={() => setLightbox(null)}
        />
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
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4 },
  metaRowMine: { justifyContent: 'flex-end' },
  meta: { ...typography.caption, color: colors.textMuted, marginBottom: 1 },
  replyAction: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },

  bubble: {
    backgroundColor: colors.bubbleOther,
    borderRadius: radii.large,
    paddingHorizontal: 14,
    paddingVertical: 9,
    gap: 6,
  },
  bubbleMine: { backgroundColor: colors.bubbleMine },
  bubbleTail: { borderBottomStartRadius: 6 },
  bubbleMineTail: { borderBottomEndRadius: 6 },
  messageText: { ...typography.body, color: colors.bubbleOtherText },
  messageTextMine: { color: colors.bubbleMineText },
  linkText: { color: colors.accentText, textDecorationLine: 'underline' },
  linkTextMine: { color: colors.bubbleMineText, textDecorationLine: 'underline' },

  quoteBox: {
    borderStartWidth: 3,
    borderStartColor: colors.accent,
    paddingStart: 8,
    paddingVertical: 4,
    paddingEnd: 6,
    borderRadius: radii.small,
    backgroundColor: colors.surfacePressed,
    gap: 1,
  },
  quoteBoxMine: {
    borderStartColor: colors.bubbleMineText,
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
  },
  quoteSender: { ...typography.caption, fontWeight: '700', color: colors.accentText },
  quoteSenderMine: { color: colors.bubbleMineText },
  quoteText: { ...typography.caption, color: colors.textMuted },
  quoteTextMine: { color: colors.bubbleMineText, opacity: 0.88 },

  imageCard: {
    width: 230,
    borderRadius: radii.medium,
    overflow: 'hidden',
    backgroundColor: colors.bubbleOther,
  },
  imageCardMine: { backgroundColor: colors.bubbleMine },
  inlineImage: {
    width: 230,
    height: 164,
    backgroundColor: colors.stage,
  },
  inlineImagePlaceholder: {
    width: 230,
    height: 132,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: colors.surfaceMuted,
  },
  imageFooter: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    gap: 1,
  },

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

  typingRow: { paddingHorizontal: 8 },
  typingText: { ...typography.caption, color: colors.textMuted, fontStyle: 'italic' },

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

  stagedScroll: { flexGrow: 0 },
  stagedStrip: { flexDirection: 'row', gap: 8, paddingVertical: 2 },
  stagedChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    maxWidth: 210,
    padding: 6,
    paddingEnd: 8,
    borderRadius: radii.medium,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surfaceMuted,
  },
  stagedThumb: {
    width: 40,
    height: 40,
    borderRadius: radii.small,
    backgroundColor: colors.stage,
  },
  stagedIcon: {
    width: 40,
    height: 40,
    borderRadius: radii.small,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accentSoft,
  },
  stagedMeta: { flexShrink: 1, gap: 1 },
  stagedName: { ...typography.caption, fontWeight: '600', color: colors.text },
  stagedSize: { ...typography.caption, fontSize: 11, color: colors.textMuted },
  stagedRemove: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfacePressed,
  },

  replyBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    paddingStart: 10,
    paddingEnd: 8,
    borderStartWidth: 3,
    borderStartColor: colors.accent,
    borderRadius: radii.small,
    backgroundColor: colors.surfaceMuted,
  },
  replyBarBody: { flex: 1, gap: 1 },
  replyBarTitle: { ...typography.caption, fontWeight: '700', color: colors.accentText },
  replyBarSnippet: { ...typography.caption, color: colors.textMuted },
  replyBarClose: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfacePressed,
  },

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

  lightboxBackdrop: {
    ...FILL,
    backgroundColor: 'rgba(6, 9, 15, 0.94)',
    paddingTop: 48,
    paddingBottom: 28,
    paddingHorizontal: 16,
    gap: 14,
  },
  lightboxHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  lightboxMeta: { flex: 1, gap: 2 },
  lightboxTitle: { ...typography.headline, color: colors.mediaText },
  lightboxSubtitle: { ...typography.caption, color: colors.mediaText, opacity: 0.78 },
  lightboxActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  lightboxBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.mediaGlass,
  },
  lightboxBtnText: { ...typography.label, color: colors.mediaText },
  lightboxCloseBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.mediaGlass,
  },
  lightboxStage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  lightboxImage: {
    width: '100%',
    height: '100%',
  },
}));
