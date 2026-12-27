import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { MeetClientError, type FileUploadEntry } from '@scriptechn/meet-client-core';
import type {
  AttachmentDescriptor,
  ChatMessage,
  ChatReplyPreview,
  PresignedDownloadResult,
} from '@scriptechn/meet-protocol';
import {
  describeUploadFailure,
  useChat,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-react-core';
import {
  ChatIcon,
  ChevronDownIcon,
  DownloadIcon,
  PaperclipIcon,
  PlayIcon,
  ReplyIcon,
  SendIcon,
  ShieldLockIcon,
  Volume2Icon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from '../components/Icons.js';
import { useChatFormat, useMeetLabels, useMeetUi } from '../components/MeetUi.js';
import { defaultMeetLabels, formatMeetLabel, type MeetLabels } from '../theme.js';
import { cx } from '../utils.js';

export interface ChatPluginOptions {
  /** Override panel ID (default: `'chat'`). */
  readonly panelId?: string;
  /** Override panel title (default: the `chat` label). */
  readonly title?: string;
  /** Override initial panel width (default: `360`). */
  readonly width?: number | string;
  /** Toolbar item sort order (default: `10`). */
  readonly order?: number;
  /** Automatically call `getChatHistory()` on mount when connected (default: `true`). */
  readonly autoLoadHistory?: boolean;
}

const GROUP_WINDOW_MS = 5 * 60_000;
const SCROLL_NEAR_BOTTOM_PX = 80;
const TYPING_IDLE_MS = 3_500;
const HIGHLIGHT_DURATION_MS = 1_600;

/** Strictly allowlisted raster image MIME types safe to render inline (never SVG). */
export const SAFE_INLINE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);

/** Allowlisted inline audio MIME types. */
export const SAFE_INLINE_AUDIO_MIMES: ReadonlySet<string> = new Set([
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/webm',
  'audio/wav',
  'audio/aac',
  'audio/m4a',
]);

/** Allowlisted inline video MIME types. */
export const SAFE_INLINE_VIDEO_MIMES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
]);

function normalizeMimeType(mimeType: string): string {
  return mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function isSafeInlineImageMime(mimeType: string): boolean {
  return SAFE_INLINE_IMAGE_MIMES.has(normalizeMimeType(mimeType));
}

export function isSafeInlineAudioMime(mimeType: string): boolean {
  return SAFE_INLINE_AUDIO_MIMES.has(normalizeMimeType(mimeType));
}

export function isSafeInlineVideoMime(mimeType: string): boolean {
  return SAFE_INLINE_VIDEO_MIMES.has(normalizeMimeType(mimeType));
}

export function isSafeMediaUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

export type MessageTextSegment =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'link'; readonly href: string; readonly label: string };

const HTTP_URL_REGEX = /https?:\/\/[^\s<>"'`]+/gi;

function trimTrailingPunctuation(raw: string): { readonly url: string; readonly trailing: string } {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (ch === '.' || ch === ',' || ch === '!' || ch === '?' || ch === ';' || ch === ':') {
      end -= 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const open = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      let balance = 0;
      for (let i = 0; i < end; i += 1) {
        if (raw[i] === open) balance += 1;
        else if (raw[i] === ch) balance -= 1;
      }
      if (balance < 0) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

/**
 * Splits plain message text into text and strictly validated `http://` / `https://` links.
 * Never produces clickable links for `javascript:`, `data:`, or other non-HTTP schemes.
 */
export function parseSafeMessageSegments(text: string): readonly MessageTextSegment[] {
  if (!text) return [];
  const segments: MessageTextSegment[] = [];
  HTTP_URL_REGEX.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = HTTP_URL_REGEX.exec(text)) !== null) {
    const rawMatch = match[0];
    const start = match.index;
    const { url, trailing } = trimTrailingPunctuation(rawMatch);

    let validatedHref: string | null = null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        validatedHref = parsed.href;
      }
    } catch {
      validatedHref = null;
    }

    if (!validatedHref) {
      continue;
    }

    if (start > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, start) });
    }
    segments.push({ type: 'link', href: validatedHref, label: url });
    lastIndex = start + rawMatch.length - trailing.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }

  return segments;
}

/** Consecutive messages from one sender within five minutes share a header. */
export function groupMessages(messages: readonly ChatMessage[]): readonly (readonly ChatMessage[])[] {
  const groups: ChatMessage[][] = [];
  for (const message of messages) {
    const group = groups[groups.length - 1];
    const previous = group?.[group.length - 1];
    if (
      group &&
      previous &&
      previous.senderPeerId === message.senderPeerId &&
      message.createdAt - previous.createdAt < GROUP_WINDOW_MS
    ) {
      group.push(message);
    } else {
      groups.push([message]);
    }
  }
  return groups;
}

type DownloadUrlFetcher = (fileId: string) => Promise<PresignedDownloadResult>;

/**
 * Per-chat-session presigned URL cache that deduplicates concurrent requests per `fileId`
 * and supports explicit invalidation when a short-lived presigned URL expires.
 */
export class AttachmentUrlCache {
  private readonly resolved = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<string>>();

  get(fileId: string): string | null {
    return this.resolved.get(fileId) ?? null;
  }

  invalidate(fileId: string): void {
    this.resolved.delete(fileId);
    this.inflight.delete(fileId);
  }

  load(fileId: string, fetcher: DownloadUrlFetcher): Promise<string> {
    const cached = this.resolved.get(fileId);
    if (cached) {
      return Promise.resolve(cached);
    }
    const existing = this.inflight.get(fileId);
    if (existing) {
      return existing;
    }
    const req = fetcher(fileId)
      .then((res) => {
        const url = res?.downloadUrl?.trim() ?? '';
        if (!isSafeMediaUrl(url)) {
          throw new MeetClientError('INVALID_DOWNLOAD_URL', 'Invalid download URL');
        }
        this.resolved.set(fileId, url);
        return url;
      })
      .finally(() => {
        this.inflight.delete(fileId);
      });
    this.inflight.set(fileId, req);
    return req;
  }
}

function useCachedAttachmentUrl(
  fileId: string,
  fetcher: DownloadUrlFetcher,
  cache: AttachmentUrlCache,
  enabled: boolean,
): {
  readonly url: string | null;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly retryOnce: () => boolean;
} {
  const [url, setUrl] = useState<string | null>(() => (enabled ? cache.get(fileId) : null));
  const [loading, setLoading] = useState<boolean>(() => Boolean(enabled && !cache.get(fileId)));
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retriedRef = useRef(false);

  useEffect(() => {
    retriedRef.current = false;
    setAttempt(0);
    setFailed(false);
    const cached = enabled ? cache.get(fileId) : null;
    setUrl(cached);
    setLoading(Boolean(enabled && !cached));
  }, [fileId, cache, enabled]);

  useEffect(() => {
    if (!enabled) return;
    const cached = cache.get(fileId);
    if (cached) {
      setUrl(cached);
      setLoading(false);
      setFailed(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    void cache
      .load(fileId, fetcher)
      .then((nextUrl) => {
        if (cancelled) return;
        setUrl(nextUrl);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setUrl(null);
        setLoading(false);
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [fileId, fetcher, cache, enabled, attempt]);

  const retryOnce = useCallback((): boolean => {
    if (retriedRef.current) {
      setFailed(true);
      return false;
    }
    retriedRef.current = true;
    cache.invalidate(fileId);
    setUrl(null);
    setFailed(false);
    setLoading(true);
    setAttempt((n) => n + 1);
    return true;
  }, [cache, fileId]);

  return { url, loading, failed, retryOnce };
}

type FileTone = 'image' | 'document' | 'data' | 'media' | 'other';

function describeFile(fileName: string, mimeType: string): { extension: string; tone: FileTone } {
  const dot = fileName.lastIndexOf('.');
  const fromName = dot > 0 ? fileName.slice(dot + 1) : '';
  const extension = (fromName || mimeType.split('/')[1] || '').slice(0, 4).toUpperCase();
  const tone: FileTone = mimeType.startsWith('image/')
    ? 'image'
    : /^(audio|video)\//.test(mimeType)
      ? 'media'
      : /csv|sheet|excel|json|xml/.test(mimeType)
        ? 'data'
        : /pdf|word|text|document/.test(mimeType)
          ? 'document'
          : 'other';
  return { extension, tone };
}

function FileBadge({
  fileName,
  mimeType,
}: {
  readonly fileName: string;
  readonly mimeType: string;
}): ReactNode {
  const { extension, tone } = describeFile(fileName, mimeType);
  return (
    <span className={`meet-file__badge meet-file__badge--${tone}`} aria-hidden="true">
      {extension}
    </span>
  );
}

function AttachmentCard({
  attachment,
  busy,
  onDownload,
}: {
  readonly attachment: AttachmentDescriptor;
  readonly busy: boolean;
  readonly onDownload: (attachment: AttachmentDescriptor) => void;
}): ReactNode {
  const labels = useMeetLabels();
  const format = useChatFormat();
  return (
    <button
      type="button"
      className="meet-file"
      disabled={busy}
      aria-busy={busy}
      aria-label={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
      data-attachment-kind="file"
      data-file-id={attachment.fileId}
      onClick={() => onDownload(attachment)}
    >
      <FileBadge fileName={attachment.fileName} mimeType={attachment.mimeType} />
      <span className="meet-file__text">
        <bdi className="meet-file__name">{attachment.fileName}</bdi>
        <span className="meet-file__meta">{format.fileSize(attachment.size)}</span>
      </span>
      {busy ? <span className="meet-spinner" aria-hidden="true" /> : <DownloadIcon size={18} />}
    </button>
  );
}

function ImageAttachment({
  attachment,
  cache,
  getDownloadUrl,
  busy,
  onDownload,
  onOpenLightbox,
}: {
  readonly attachment: AttachmentDescriptor;
  readonly cache: AttachmentUrlCache;
  readonly getDownloadUrl: DownloadUrlFetcher;
  readonly busy: boolean;
  readonly onDownload: (attachment: AttachmentDescriptor) => void;
  readonly onOpenLightbox: (attachment: AttachmentDescriptor, url: string) => void;
}): ReactNode {
  const labels = useMeetLabels();
  const format = useChatFormat();
  const { url, loading, failed, retryOnce } = useCachedAttachmentUrl(
    attachment.fileId,
    getDownloadUrl,
    cache,
    true,
  );

  if (failed) {
    return (
      <AttachmentCard
        attachment={attachment}
        busy={busy}
        onDownload={onDownload}
      />
    );
  }

  return (
    <div
      className="meet-chat-media meet-chat-media--image"
      data-attachment-kind="image"
      data-file-id={attachment.fileId}
    >
      {loading || !url ? (
        <div
          className="meet-chat-media__shimmer"
          aria-busy="true"
          aria-label={attachment.fileName}
        />
      ) : (
        <button
          type="button"
          className="meet-chat-media__open"
          aria-label={formatMeetLabel(labels.chatOpenImage, { file: attachment.fileName })}
          data-action="open-lightbox"
          onClick={() => onOpenLightbox(attachment, url)}
        >
          <img
            className="meet-chat-media__img"
            src={url}
            alt={attachment.fileName}
            loading="lazy"
            onError={() => {
              retryOnce();
            }}
          />
          <span className="meet-chat-media__zoom-hint" aria-hidden="true">
            <ZoomInIcon size={16} />
          </span>
        </button>
      )}
      <div className="meet-chat-media__bar">
        <span className="meet-chat-media__caption">
          <bdi className="meet-chat-media__name">{attachment.fileName}</bdi>
          <span className="meet-chat-media__size">{format.fileSize(attachment.size)}</span>
        </span>
        <button
          type="button"
          className="meet-icon-btn meet-chat-media__dl"
          disabled={busy}
          aria-label={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
          title={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
          data-action="download-attachment"
          onClick={(ev) => {
            ev.stopPropagation();
            onDownload(attachment);
          }}
        >
          {busy ? <span className="meet-spinner" aria-hidden="true" /> : <DownloadIcon size={16} />}
        </button>
      </div>
    </div>
  );
}

function AudioAttachment({
  attachment,
  cache,
  getDownloadUrl,
  busy,
  onDownload,
}: {
  readonly attachment: AttachmentDescriptor;
  readonly cache: AttachmentUrlCache;
  readonly getDownloadUrl: DownloadUrlFetcher;
  readonly busy: boolean;
  readonly onDownload: (attachment: AttachmentDescriptor) => void;
}): ReactNode {
  const labels = useMeetLabels();
  const format = useChatFormat();
  const { url, loading, failed, retryOnce } = useCachedAttachmentUrl(
    attachment.fileId,
    getDownloadUrl,
    cache,
    true,
  );

  if (failed) {
    return (
      <AttachmentCard
        attachment={attachment}
        busy={busy}
        onDownload={onDownload}
      />
    );
  }

  return (
    <div
      className="meet-chat-media meet-chat-media--audio"
      data-attachment-kind="audio"
      data-file-id={attachment.fileId}
    >
      <div className="meet-chat-media__head">
        <span className="meet-file__badge meet-file__badge--media" aria-hidden="true">
          <Volume2Icon size={16} />
        </span>
        <span className="meet-file__text">
          <bdi className="meet-file__name">{attachment.fileName}</bdi>
          <span className="meet-file__meta">{format.fileSize(attachment.size)}</span>
        </span>
        <button
          type="button"
          className="meet-icon-btn"
          disabled={busy}
          aria-label={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
          title={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
          onClick={() => onDownload(attachment)}
        >
          {busy ? <span className="meet-spinner" aria-hidden="true" /> : <DownloadIcon size={16} />}
        </button>
      </div>
      {loading || !url ? (
        <div className="meet-chat-media__audio-shimmer" aria-busy="true" />
      ) : (
        <audio
          className="meet-chat-media__audio"
          controls
          preload="metadata"
          src={url}
          onError={() => {
            retryOnce();
          }}
        />
      )}
    </div>
  );
}

function VideoAttachment({
  attachment,
  cache,
  getDownloadUrl,
  busy,
  onDownload,
}: {
  readonly attachment: AttachmentDescriptor;
  readonly cache: AttachmentUrlCache;
  readonly getDownloadUrl: DownloadUrlFetcher;
  readonly busy: boolean;
  readonly onDownload: (attachment: AttachmentDescriptor) => void;
}): ReactNode {
  const labels = useMeetLabels();
  const format = useChatFormat();
  const [requested, setRequested] = useState(false);
  const { url, loading, failed, retryOnce } = useCachedAttachmentUrl(
    attachment.fileId,
    getDownloadUrl,
    cache,
    requested,
  );

  if (failed) {
    return (
      <AttachmentCard
        attachment={attachment}
        busy={busy}
        onDownload={onDownload}
      />
    );
  }

  return (
    <div
      className="meet-chat-media meet-chat-media--video"
      data-attachment-kind="video"
      data-file-id={attachment.fileId}
    >
      {!requested ? (
        <button
          type="button"
          className="meet-chat-media__video-poster"
          aria-label={`${labels.chatLoadVideo}: ${attachment.fileName}`}
          data-action="load-video"
          onClick={() => setRequested(true)}
        >
          <span className="meet-chat-media__play-circle" aria-hidden="true">
            <PlayIcon size={20} />
          </span>
          <span className="meet-chat-media__poster-label">{labels.chatLoadVideo}</span>
        </button>
      ) : loading || !url ? (
        <div className="meet-chat-media__shimmer" aria-busy="true" aria-label={attachment.fileName} />
      ) : (
        <video
          className="meet-chat-media__video"
          controls
          playsInline
          preload="metadata"
          src={url}
          onError={() => {
            retryOnce();
          }}
        />
      )}
      <div className="meet-chat-media__bar">
        <span className="meet-chat-media__caption">
          <bdi className="meet-chat-media__name">{attachment.fileName}</bdi>
          <span className="meet-chat-media__size">{format.fileSize(attachment.size)}</span>
        </span>
        <button
          type="button"
          className="meet-icon-btn meet-chat-media__dl"
          disabled={busy}
          aria-label={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
          title={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
          onClick={() => onDownload(attachment)}
        >
          {busy ? <span className="meet-spinner" aria-hidden="true" /> : <DownloadIcon size={16} />}
        </button>
      </div>
    </div>
  );
}

function ImageLightbox({
  attachment,
  url,
  busy,
  onDownload,
  onClose,
}: {
  readonly attachment: AttachmentDescriptor;
  readonly url: string;
  readonly busy: boolean;
  readonly onDownload: (attachment: AttachmentDescriptor) => void;
  readonly onClose: () => void;
}): ReactNode {
  const labels = useMeetLabels();
  const format = useChatFormat();
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    setZoomed(false);
  }, [attachment.fileId, url]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [onClose]);

  const zoomLabel = zoomed ? labels.chatZoomOut : labels.chatZoomIn;

  return (
    <div
      className="meet-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={attachment.fileName}
      data-lightbox="true"
      data-lightbox-file-id={attachment.fileId}
      data-lightbox-zoom={zoomed ? '2x' : '1x'}
      onClick={onClose}
      onKeyDown={(ev) => {
        if (ev.key === 'Escape') {
          ev.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="meet-lightbox__header" onClick={(ev) => ev.stopPropagation()}>
        <div className="meet-lightbox__meta">
          <bdi className="meet-lightbox__name">{attachment.fileName}</bdi>
          <span className="meet-lightbox__size">{format.fileSize(attachment.size)}</span>
        </div>
        <div className="meet-lightbox__actions">
          <button
            type="button"
            className="meet-btn meet-btn--subtle meet-btn--sm meet-lightbox__btn"
            aria-label={zoomLabel}
            aria-pressed={zoomed}
            title={zoomLabel}
            data-lightbox-action="zoom"
            onClick={() => setZoomed((z) => !z)}
          >
            {zoomed ? <ZoomOutIcon size={16} /> : <ZoomInIcon size={16} />}
            <span>{zoomed ? '2x' : '1x'}</span>
          </button>
          <button
            type="button"
            className="meet-btn meet-btn--subtle meet-btn--sm meet-lightbox__btn"
            disabled={busy}
            aria-label={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
            title={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
            data-lightbox-action="download"
            onClick={() => onDownload(attachment)}
          >
            <DownloadIcon size={16} />
          </button>
          <button
            type="button"
            className="meet-icon-btn meet-lightbox__close"
            aria-label={labels.close}
            title={labels.close}
            data-lightbox-action="close"
            onClick={onClose}
          >
            <XIcon size={18} />
          </button>
        </div>
      </header>
      <div className="meet-lightbox__stage">
        <img
          className={cx('meet-lightbox__img', zoomed && 'meet-lightbox__img--zoomed')}
          src={url}
          alt={attachment.fileName}
          onClick={(ev) => {
            ev.stopPropagation();
            setZoomed((z) => !z);
          }}
        />
      </div>
    </div>
  );
}

function UploadCard({
  upload,
  onDismiss,
}: {
  readonly upload: FileUploadEntry;
  readonly onDismiss: (uploadId: string) => void;
}): ReactNode {
  const { labels, formatters } = useMeetUi();
  const percent = Math.round(upload.progress * 100);
  const failed = upload.status === 'failed';
  return (
    <div
      className={cx('meet-file', 'meet-file--upload', failed && 'meet-file--failed')}
      data-upload-id={upload.uploadId}
    >
      <FileBadge fileName={upload.fileName} mimeType={upload.mimeType} />
      <span className="meet-file__text">
        <bdi className="meet-file__name" title={upload.fileName}>
          {upload.fileName}
        </bdi>
        <span className="meet-file__meta">
          {failed
            ? describeUploadFailure(
                upload.failure,
                labels.chatUploadFailedStatus,
                labels.chatUploadRefused,
                formatters,
              )
            : `${percent}%`}
        </span>
        {!failed && (
          <span
            className="meet-progress"
            role="progressbar"
            aria-label={upload.fileName}
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span className="meet-progress__bar" style={{ inlineSize: `${percent}%` }} />
          </span>
        )}
      </span>
      <button
        type="button"
        className="meet-icon-btn"
        aria-label={
          failed
            ? formatMeetLabel(labels.chatRemoveAttachment, { file: upload.fileName })
            : `${labels.chatUploadCancel}: ${upload.fileName}`
        }
        title={failed ? undefined : labels.chatUploadCancel}
        onClick={failed ? () => onDismiss(upload.uploadId) : upload.cancel}
      >
        <XIcon size={16} />
      </button>
    </div>
  );
}

/** What a quote shows: the message's words, or else its file. */
function describeQuote(reply: ChatReplyPreview, labels: MeetLabels): string {
  if (reply.textPreview) return reply.textPreview;
  if (reply.attachmentName) return reply.attachmentName;
  if (!reply.attachmentCount) return '';
  return reply.attachmentCount === 1
    ? labels.chatAttachmentSingle
    : formatMeetLabel(labels.chatAttachmentMultiple, { count: reply.attachmentCount });
}

function LinkedMessageText({ text }: { readonly text: string }): ReactNode {
  const segments = useMemo(() => parseSafeMessageSegments(text), [text]);
  return (
    <>
      {segments.map((seg, index) =>
        seg.type === 'link' ? (
          <a
            key={index}
            href={seg.href}
            target="_blank"
            rel="noopener noreferrer"
            className="meet-chat__link"
          >
            {seg.label}
          </a>
        ) : (
          <span key={index}>{seg.value}</span>
        ),
      )}
    </>
  );
}

interface StagedAttachment {
  readonly id: string;
  readonly file: File;
  readonly displayName: string;
  readonly previewUrl: string | null;
}

function extractClipboardFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const files: File[] = [];
  if (clipboardData.files && clipboardData.files.length > 0) {
    for (const file of Array.from(clipboardData.files)) {
      if (file) files.push(file);
    }
    return files;
  }
  if (clipboardData.items && clipboardData.items.length > 0) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return files;
}

/**
 * Built-in real-time encrypted Chat + Rich Media + S3 Direct File Upload plugin.
 * Built using the exact same `MeetingPlugin` API available to host applications.
 */
export function createChatPlugin(options: ChatPluginOptions = {}): MeetingPlugin {
  const panelId = options.panelId ?? 'chat';
  const title = options.title ?? defaultMeetLabels.chat;
  const width = options.width ?? 360;
  const order = options.order ?? 10;
  const autoLoadHistory = options.autoLoadHistory ?? true;

  const readMessageIds = new Set<string>();

  function ChatPanel({ ctx }: PluginComponentProps): ReactNode {
    const { labels, formatters } = useMeetUi();
    const format = useChatFormat();
    const {
      messages,
      uploads,
      typingPeers,
      encryptionActive,
      sendMessage,
      sendTyping,
      uploadFile,
      dismissUpload,
      getDownloadUrl,
      loadHistory,
    } = useChat();

    const [draft, setDraft] = useState('');
    const [stagedFiles, setStagedFiles] = useState<readonly StagedAttachment[]>([]);
    const [replyTo, setReplyTo] = useState<ChatReplyPreview | null>(null);
    const [sending, setSending] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [downloadingId, setDownloadingId] = useState<string | null>(null);
    const [lightbox, setLightbox] = useState<{
      readonly attachment: AttachmentDescriptor;
      readonly url: string;
    } | null>(null);
    const [unseenCount, setUnseenCount] = useState(0);
    const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);

    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const composerRef = useRef<HTMLTextAreaElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const loadedRoomRef = useRef<string | null>(null);
    const urlCacheRef = useRef<AttachmentUrlCache | null>(null);
    if (!urlCacheRef.current) {
      urlCacheRef.current = new AttachmentUrlCache();
    }
    const urlCache = urlCacheRef.current;

    const objectUrlsRef = useRef<Set<string>>(new Set());
    const stagedCounterRef = useRef(0);
    const isNearBottomRef = useRef(true);
    const prevMessageCountRef = useRef(messages.length);
    const prevLastMessageIdRef = useRef<string | null>(
      messages[messages.length - 1]?.messageId ?? null,
    );
    const isTypingRef = useRef(false);
    const closeLightbox = useCallback(() => setLightbox(null), []);
    const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const highlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const myPeerId = ctx.state.me?.peerId;
    const permissions = ctx.state.me?.permissions ?? [];
    const canSend = permissions.includes('chat:send');
    const canUpload = permissions.includes('chat:file');
    const isPanelActive = ctx.commands.activePanelId === panelId;

    const revokeObjectUrl = useCallback((url: string | null) => {
      if (!url) return;
      objectUrlsRef.current.delete(url);
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke failures in non-browser runtimes
        }
      }
    }, []);

    const clearTypingState = useCallback(
      (notifyServer: boolean) => {
        if (typingTimeoutRef.current !== null) {
          clearTimeout(typingTimeoutRef.current);
          typingTimeoutRef.current = null;
        }
        if (notifyServer && isTypingRef.current) {
          isTypingRef.current = false;
          void sendTyping(false).catch(() => {});
        } else {
          isTypingRef.current = false;
        }
      },
      [sendTyping],
    );

    // Cleanup object URLs, typing timer, and highlight timer on unmount
    useEffect(() => {
      return () => {
        for (const url of Array.from(objectUrlsRef.current)) {
          if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            try {
              URL.revokeObjectURL(url);
            } catch {
              // Ignore revoke failures
            }
          }
        }
        objectUrlsRef.current.clear();
        if (typingTimeoutRef.current !== null) {
          clearTimeout(typingTimeoutRef.current);
          typingTimeoutRef.current = null;
        }
        if (isTypingRef.current) {
          isTypingRef.current = false;
          void sendTyping(false).catch(() => {});
        }
        if (highlightTimeoutRef.current !== null) {
          clearTimeout(highlightTimeoutRef.current);
          highlightTimeoutRef.current = null;
        }
      };
    }, [sendTyping]);

    // Mark messages read whenever panel is open
    useEffect(() => {
      if (!isPanelActive) return;
      for (const m of messages) {
        readMessageIds.add(m.messageId);
      }
    }, [isPanelActive, messages]);

    // Auto-load persisted/ephemeral history once per call. Messages already shown are merged by
    // id. What was sent while the line was down is fetched by the client itself.
    useEffect(() => {
      if (!autoLoadHistory) return;
      const { roomId, connectionState } = ctx.state;
      if (connectionState !== 'connected' || !roomId) {
        if (connectionState !== 'held' && connectionState !== 'reconnecting') {
          loadedRoomRef.current = null;
        }
        return;
      }
      if (loadedRoomRef.current === roomId) return;
      loadedRoomRef.current = roomId;
      void loadHistory({ limit: 100 }).catch(() => {
        // Non-fatal if history unavailable
      });
    }, [ctx.state.connectionState, ctx.state.roomId, loadHistory]);

    const scrollToBottom = useCallback(() => {
      const list = listRef.current;
      if (list) {
        list.scrollTop = list.scrollHeight;
      }
      isNearBottomRef.current = true;
      setUnseenCount(0);
    }, []);

    // Smart auto-scroll: only auto-scroll if near bottom or sender is local user; else show pill
    useEffect(() => {
      const prevCount = prevMessageCountRef.current;
      const prevLastId = prevLastMessageIdRef.current;
      const newest = messages[messages.length - 1];
      const nextLastId = newest?.messageId ?? null;
      prevMessageCountRef.current = messages.length;
      prevLastMessageIdRef.current = nextLastId;

      const list = listRef.current;
      if (!list || !isPanelActive) return;

      const added =
        messages.length > prevCount
          ? messages.length - prevCount
          : nextLastId && nextLastId !== prevLastId
            ? 1
            : 0;

      if (added <= 0) {
        if (isNearBottomRef.current) {
          list.scrollTop = list.scrollHeight;
        }
        return;
      }

      const isOwnNewest = Boolean(newest && myPeerId && newest.senderPeerId === myPeerId);

      if (isOwnNewest || isNearBottomRef.current) {
        list.scrollTop = list.scrollHeight;
        setUnseenCount(0);
      } else {
        setUnseenCount((count) => count + added);
      }
    }, [messages, isPanelActive, myPeerId]);

    const handleListScroll = useCallback(() => {
      const list = listRef.current;
      if (!list) return;
      const distance = list.scrollHeight - list.scrollTop - list.clientHeight;
      const nearBottom = distance <= SCROLL_NEAR_BOTTOM_PX;
      isNearBottomRef.current = nearBottom;
      if (nearBottom) {
        setUnseenCount(0);
      }
    }, []);

    const stageFiles = useCallback(
      (fileList: FileList | readonly File[]) => {
        if (!canUpload) {
          setErrorText(labels.chatUploadForbidden);
          return;
        }
        const incoming = Array.from(fileList);
        if (incoming.length === 0) return;

        setErrorText(null);
        const nextItems: StagedAttachment[] = incoming.map((file) => {
          const id = `staged_${++stagedCounterRef.current}`;
          let previewUrl: string | null = null;
          if (
            isSafeInlineImageMime(file.type) &&
            typeof URL !== 'undefined' &&
            typeof URL.createObjectURL === 'function'
          ) {
            try {
              previewUrl = URL.createObjectURL(file);
              objectUrlsRef.current.add(previewUrl);
            } catch {
              previewUrl = null;
            }
          }
          return {
            id,
            file,
            displayName: file.name || 'attachment',
            previewUrl,
          };
        });
        setStagedFiles((prev) => [...prev, ...nextItems]);
      },
      [canUpload, labels.chatUploadForbidden],
    );

    const removeStagedFile = useCallback(
      (id: string) => {
        setStagedFiles((prev) => {
          const target = prev.find((item) => item.id === id);
          if (target?.previewUrl) {
            revokeObjectUrl(target.previewUrl);
          }
          return prev.filter((item) => item.id !== id);
        });
      },
      [revokeObjectUrl],
    );

    const clearStagedFiles = useCallback(
      (items: readonly StagedAttachment[]) => {
        const sentIds = new Set(items.map((item) => item.id));
        for (const item of items) {
          if (item.previewUrl) {
            revokeObjectUrl(item.previewUrl);
          }
        }
        setStagedFiles((prev) => prev.filter((item) => !sentIds.has(item.id)));
      },
      [revokeObjectUrl],
    );

    const handleDraftChange = (nextValue: string) => {
      setDraft(nextValue);
      if (!canSend) return;

      if (nextValue.trim().length > 0) {
        isTypingRef.current = true;
        void sendTyping(true).catch(() => {});
        if (typingTimeoutRef.current !== null) {
          clearTimeout(typingTimeoutRef.current);
        }
        typingTimeoutRef.current = setTimeout(() => {
          clearTypingState(true);
        }, TYPING_IDLE_MS);
      } else {
        clearTypingState(true);
      }
    };

    const handleComposerBlur = () => {
      clearTypingState(true);
    };

    const handleComposerPaste = (ev: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = extractClipboardFiles(ev.clipboardData);
      if (files.length === 0) return;
      ev.preventDefault();
      stageFiles(files);
    };

    const submit = async () => {
      const text = draft.trim();
      const filesToSend = stagedFiles;
      const activeReply = replyTo;

      if ((!text && filesToSend.length === 0) || !canSend || sending) return;

      clearTypingState(true);
      setSending(true);
      setErrorText(null);

      // This attempt replaces the ones that failed before it
      for (const upload of uploads) {
        if (upload.status === 'failed') dismissUpload(upload.uploadId);
      }

      let uploading = false;
      const stopped: StagedAttachment[] = [];
      try {
        const attachmentIds: string[] = [];
        if (filesToSend.length > 0) {
          const handles = filesToSend.map((item) => uploadFile(item.file));
          uploading = true;
          const uploaded = await Promise.all(
            handles.map((handle, index) =>
              handle.promise.catch((err: unknown) => {
                // The first one to stop ends the attempt, so the others needn't go on. Every file
                // but one the person cancelled stays ready for the next try.
                if (stopped.length === 0) {
                  stopped.push(filesToSend[index]!);
                  for (const other of handles) {
                    if (other !== handle) dismissUpload(other.uploadId);
                  }
                }
                throw err;
              }),
            ),
          );
          uploading = false;
          for (const res of uploaded) {
            attachmentIds.push(res.fileId);
          }
        }

        await sendMessage({
          ...(text ? { text } : {}),
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          ...(activeReply ? { replyTo: activeReply } : {}),
        });

        setDraft('');
        setReplyTo(null);
        if (filesToSend.length > 0) {
          clearStagedFiles(filesToSend);
        }
        scrollToBottom();
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'UPLOAD_CANCELLED') {
          clearStagedFiles(stopped);
        } else {
          setErrorText(
            uploading
              ? describeUploadFailure(
                  err,
                  labels.chatUploadFailed,
                  labels.chatUploadRefused,
                  formatters,
                )
              : labels.chatSendFailed,
          );
        }
      } finally {
        setSending(false);
      }
    };

    const handleSubmit = (ev: FormEvent) => {
      ev.preventDefault();
      void submit();
    };

    const handleComposerKeyDown = (ev: KeyboardEvent<HTMLTextAreaElement>) => {
      // Enter confirms a suggestion while an input method editor is composing
      if (ev.key !== 'Enter' || ev.shiftKey || ev.nativeEvent.isComposing) return;
      ev.preventDefault();
      void submit();
    };

    const handleFileInputChange = (ev: ChangeEvent<HTMLInputElement>) => {
      if (ev.target.files && ev.target.files.length > 0) {
        stageFiles(Array.from(ev.target.files));
      }
      ev.target.value = '';
    };

    const handleDragOver = (ev: DragEvent<HTMLDivElement>) => {
      if (!canUpload || !ev.dataTransfer.types.includes('Files')) return;
      ev.preventDefault();
      if (!dragging) setDragging(true);
    };

    const handleDragLeave = (ev: DragEvent<HTMLDivElement>) => {
      if (ev.currentTarget.contains(ev.relatedTarget as Node | null)) return;
      setDragging(false);
    };

    const handleDrop = (ev: DragEvent<HTMLDivElement>) => {
      setDragging(false);
      if (!ev.dataTransfer.types.includes('Files')) return;
      ev.preventDefault();
      if (canUpload && ev.dataTransfer.files.length > 0) {
        stageFiles(Array.from(ev.dataTransfer.files));
      }
    };

    const handleDownload = useCallback(
      async (attachment: AttachmentDescriptor) => {
        setDownloadingId(attachment.fileId);
        setErrorText(null);
        try {
          const result = await getDownloadUrl(attachment.fileId);
          const downloadUrl = result?.downloadUrl?.trim() ?? '';
          if (!isSafeMediaUrl(downloadUrl)) {
            throw new MeetClientError('INVALID_DOWNLOAD_URL', 'Invalid download URL');
          }
          const anchor = document.createElement('a');
          anchor.href = downloadUrl;
          anchor.download = attachment.fileName;
          anchor.target = '_blank';
          anchor.rel = 'noopener noreferrer';
          document.body.appendChild(anchor);
          anchor.click();
          document.body.removeChild(anchor);
        } catch {
          setErrorText(labels.chatDownloadFailed);
        } finally {
          setDownloadingId(null);
        }
      },
      [getDownloadUrl, labels.chatDownloadFailed],
    );

    const handleStartReply = useCallback((msg: ChatMessage) => {
      const trimmed = msg.text?.trim();
      const preview: ChatReplyPreview = {
        messageId: msg.messageId,
        senderDisplayName: msg.senderDisplayName,
        ...(trimmed ? { textPreview: trimmed.slice(0, 240) } : {}),
        ...(msg.attachments.length > 0 ? { attachmentCount: msg.attachments.length } : {}),
        ...(msg.attachments.length === 1 && msg.attachments[0]!.fileName
          ? { attachmentName: msg.attachments[0]!.fileName.slice(0, 255) }
          : {}),
      };
      setReplyTo(preview);
      composerRef.current?.focus();
    }, []);

    const handleJumpToMessage = useCallback((targetMessageId: string) => {
      const list = listRef.current;
      if (list) {
        const nodes = list.querySelectorAll<HTMLElement>('[data-message-id]');
        for (const node of Array.from(nodes)) {
          if (node.getAttribute('data-message-id') === targetMessageId) {
            node.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
            break;
          }
        }
      }
      setHighlightedMessageId(targetMessageId);
      if (highlightTimeoutRef.current !== null) {
        clearTimeout(highlightTimeoutRef.current);
      }
      highlightTimeoutRef.current = setTimeout(() => {
        setHighlightedMessageId(null);
        highlightTimeoutRef.current = null;
      }, HIGHLIGHT_DURATION_MS);
    }, []);

    const activeUploads = uploads.filter(
      (u) => u.status === 'pending' || u.status === 'uploading' || u.status === 'failed',
    );

    const otherTypingPeers = useMemo(
      () => typingPeers.filter((peer) => peer.peerId !== myPeerId),
      [typingPeers, myPeerId],
    );

    const typingSummary =
      otherTypingPeers.length === 1
        ? formatMeetLabel(labels.chatTypingSingle, { name: otherTypingPeers[0]!.displayName })
        : otherTypingPeers.length > 1
          ? formatMeetLabel(labels.chatTypingMultiple, { count: otherTypingPeers.length })
          : null;

    const canSubmit = canSend && !sending && (Boolean(draft.trim()) || stagedFiles.length > 0);

    return (
      <div
        className="meet-chat"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        data-chat-panel="true"
      >
        <div className="meet-chat__meta">
          <span
            className={cx('meet-pill', encryptionActive ? 'meet-pill--success' : 'meet-pill--muted')}
            data-encryption-active={encryptionActive ? 'true' : 'false'}
          >
            {encryptionActive && <ShieldLockIcon size={13} />}
            {encryptionActive ? labels.chatEncrypted : labels.chatStandard}
          </span>
        </div>

        {dragging && (
          <div className="meet-chat__drop" aria-hidden="true">
            <PaperclipIcon size={26} />
            <span>{labels.chatDropFiles}</span>
          </div>
        )}

        <div className="meet-chat__body">
          <div
            ref={listRef}
            className="meet-chat__messages"
            role="log"
            aria-live="polite"
            tabIndex={0}
            onScroll={handleListScroll}
          >
            {messages.length === 0 && (
              <div className="meet-empty">
                <ChatIcon size={26} />
                <p>{labels.chatEmpty}</p>
                {canUpload && <p className="meet-empty__hint">{labels.chatEmptyHint}</p>}
              </div>
            )}
            {groupMessages(messages).map((group) => {
              const first = group[0]!;
              const isMine = first.senderPeerId === myPeerId;
              return (
                <div
                  key={first.messageId}
                  className={cx('meet-chat__group', isMine && 'meet-chat__group--mine')}
                >
                  <div className="meet-chat__byline">
                    <bdi className="meet-chat__sender">
                      {isMine ? labels.you : first.senderDisplayName}
                    </bdi>
                    <time dateTime={new Date(first.createdAt).toISOString()}>
                      {format.time(first.createdAt)}
                    </time>
                  </div>
                  {group.map((msg) => {
                    const isHighlighted = highlightedMessageId === msg.messageId;
                    const quoteSnippet =
                      msg.replyTo && describeQuote(msg.replyTo, labels);
                    const hasBubbleBody = Boolean(msg.text || msg.replyTo);

                    return (
                      <div
                        key={msg.messageId}
                        className={cx(
                          'meet-chat__message',
                          isHighlighted && 'meet-chat__message--highlighted',
                        )}
                        data-message-id={msg.messageId}
                      >
                        <div className="meet-chat__row">
                          <div className="meet-chat__content">
                            {hasBubbleBody && (
                              <div className="meet-chat__bubble">
                                {msg.replyTo && (
                                  <button
                                    type="button"
                                    className="meet-chat__quote"
                                    data-reply-to={msg.replyTo.messageId}
                                    onClick={() => handleJumpToMessage(msg.replyTo!.messageId)}
                                  >
                                    <bdi className="meet-chat__quote-sender">
                                      {msg.replyTo.senderDisplayName}
                                    </bdi>
                                    {quoteSnippet && (
                                      <span className="meet-chat__quote-text" dir="auto">
                                        {quoteSnippet}
                                      </span>
                                    )}
                                  </button>
                                )}
                                {msg.text && (
                                  <p className="meet-chat__text" dir="auto">
                                    <LinkedMessageText text={msg.text} />
                                  </p>
                                )}
                              </div>
                            )}

                            {msg.attachments.map((attachment) => {
                              const busy = downloadingId === attachment.fileId;
                              if (isSafeInlineImageMime(attachment.mimeType)) {
                                return (
                                  <ImageAttachment
                                    key={attachment.fileId}
                                    attachment={attachment}
                                    cache={urlCache}
                                    getDownloadUrl={getDownloadUrl}
                                    busy={busy}
                                    onDownload={(file) => void handleDownload(file)}
                                    onOpenLightbox={(file, url) => setLightbox({ attachment: file, url })}
                                  />
                                );
                              }
                              if (isSafeInlineAudioMime(attachment.mimeType)) {
                                return (
                                  <AudioAttachment
                                    key={attachment.fileId}
                                    attachment={attachment}
                                    cache={urlCache}
                                    getDownloadUrl={getDownloadUrl}
                                    busy={busy}
                                    onDownload={(file) => void handleDownload(file)}
                                  />
                                );
                              }
                              if (isSafeInlineVideoMime(attachment.mimeType)) {
                                return (
                                  <VideoAttachment
                                    key={attachment.fileId}
                                    attachment={attachment}
                                    cache={urlCache}
                                    getDownloadUrl={getDownloadUrl}
                                    busy={busy}
                                    onDownload={(file) => void handleDownload(file)}
                                  />
                                );
                              }
                              return (
                                <AttachmentCard
                                  key={attachment.fileId}
                                  attachment={attachment}
                                  busy={busy}
                                  onDownload={(file) => void handleDownload(file)}
                                />
                              );
                            })}
                          </div>

                          {canSend && (
                            <button
                              type="button"
                              className="meet-icon-btn meet-chat__reply-btn"
                              aria-label={labels.chatReply}
                              title={labels.chatReply}
                              data-action="reply-message"
                              onClick={() => handleStartReply(msg)}
                            >
                              <ReplyIcon size={15} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}

            {typingSummary && (
              <div
                className="meet-chat__typing"
                role="status"
                aria-live="polite"
                data-typing-indicator="true"
              >
                <span className="meet-chat__typing-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <span>{typingSummary}</span>
              </div>
            )}
          </div>

          {unseenCount > 0 && (
            <button
              type="button"
              className="meet-chat__new-pill"
              data-action="scroll-to-bottom"
              data-unseen-count={unseenCount}
              onClick={scrollToBottom}
            >
              <ChevronDownIcon size={14} />
              <span>{labels.chatNewMessages}</span>
            </button>
          )}
        </div>

        {activeUploads.length > 0 && (
          <div className="meet-chat__uploads" role="group" aria-label={labels.chatUploads}>
            {activeUploads.map((upload) => (
              <UploadCard key={upload.uploadId} upload={upload} onDismiss={dismissUpload} />
            ))}
          </div>
        )}

        {errorText && (
          <div className="meet-inline-error" role="alert">
            {errorText}
          </div>
        )}

        {replyTo && (
          <div className="meet-chat__reply-bar" data-reply-composer="true">
            <div className="meet-chat__reply-bar-copy">
              <strong className="meet-chat__reply-bar-title">
                {formatMeetLabel(labels.chatReplyingTo, { name: replyTo.senderDisplayName })}
              </strong>
              <span className="meet-chat__reply-bar-snippet" dir="auto">
                {describeQuote(replyTo, labels)}
              </span>
            </div>
            <button
              type="button"
              className="meet-icon-btn"
              aria-label={labels.chatCancelReply}
              title={labels.chatCancelReply}
              data-action="cancel-reply"
              onClick={() => setReplyTo(null)}
            >
              <XIcon size={16} />
            </button>
          </div>
        )}

        {stagedFiles.length > 0 && (
          <div
            className="meet-chat__staged"
            role="group"
            aria-label={labels.chatPendingAttachments}
            data-staged-attachments="true"
          >
            {stagedFiles.map((item) => (
              <div
                key={item.id}
                className="meet-staged-item"
                data-staged-file={item.displayName}
              >
                {item.previewUrl ? (
                  <img
                    className="meet-staged-item__thumb"
                    src={item.previewUrl}
                    alt={item.displayName}
                  />
                ) : (
                  <FileBadge fileName={item.displayName} mimeType={item.file.type} />
                )}
                <div className="meet-staged-item__info">
                  <bdi className="meet-staged-item__name" title={item.displayName}>
                    {item.displayName}
                  </bdi>
                  <span className="meet-staged-item__size">{format.fileSize(item.file.size)}</span>
                </div>
                <button
                  type="button"
                  className="meet-icon-btn meet-staged-item__remove"
                  aria-label={formatMeetLabel(labels.chatRemoveAttachment, {
                    file: item.displayName,
                  })}
                  title={formatMeetLabel(labels.chatRemoveAttachment, { file: item.displayName })}
                  data-action="remove-staged"
                  onClick={() => removeStagedFile(item.id)}
                >
                  <XIcon size={14} />
                </button>
              </div>
            ))}
          </div>
        )}

        <form className="meet-chat__composer" onSubmit={handleSubmit}>
          {canUpload && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="meet-sr-only"
                tabIndex={-1}
                aria-hidden="true"
                onChange={handleFileInputChange}
              />
              <button
                type="button"
                className="meet-icon-btn"
                title={labels.chatAttach}
                aria-label={labels.chatAttach}
                onClick={() => fileInputRef.current?.click()}
              >
                <PaperclipIcon />
              </button>
            </>
          )}
          <textarea
            ref={composerRef}
            className="meet-chat__input"
            rows={1}
            placeholder={
              !canSend
                ? labels.chatReadOnly
                : stagedFiles.length > 0
                  ? labels.chatCaptionPlaceholder
                  : labels.chatPlaceholder
            }
            value={draft}
            disabled={!canSend}
            dir="auto"
            onChange={(ev) => handleDraftChange(ev.target.value)}
            onBlur={handleComposerBlur}
            onPaste={handleComposerPaste}
            onKeyDown={handleComposerKeyDown}
            aria-label={labels.chatMessage}
          />
          <button
            type="submit"
            className="meet-icon-btn meet-icon-btn--primary"
            title={labels.chatSend}
            aria-label={labels.chatSend}
            disabled={!canSubmit}
          >
            <SendIcon size={18} />
          </button>
        </form>

        {lightbox && (
          <ImageLightbox
            attachment={lightbox.attachment}
            url={lightbox.url}
            busy={downloadingId === lightbox.attachment.fileId}
            onDownload={(file) => void handleDownload(file)}
            onClose={closeLightbox}
          />
        )}
      </div>
    );
  }

  return {
    id: 'builtin:chat',
    panels: [
      {
        id: panelId,
        title,
        icon: 'chat',
        width,
        keepMounted: true,
        order,
        component: ChatPanel,
      },
    ],
    toolbar: [
      {
        id: panelId,
        label: title,
        icon: 'chat',
        placement: 'primary',
        order,
        active: (ctx) => ctx.commands.activePanelId === panelId,
        badge: (ctx) => {
          if (ctx.commands.activePanelId === panelId) {
            return null;
          }
          const myPeerId = ctx.state.me?.peerId;
          let unread = 0;
          for (const msg of ctx.state.messages) {
            if (msg.senderPeerId !== myPeerId && !readMessageIds.has(msg.messageId)) {
              unread += 1;
            }
          }
          return unread > 0 ? unread : null;
        },
        onPress: (ctx) => {
          for (const msg of ctx.state.messages) {
            readMessageIds.add(msg.messageId);
          }
          ctx.commands.togglePanel(panelId);
        },
      },
    ],
  };
}
