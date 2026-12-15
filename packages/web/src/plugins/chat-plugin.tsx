import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { FileUploadEntry } from '@scriptechn/meet-client-core';
import type { AttachmentDescriptor, ChatMessage } from '@scriptechn/meet-protocol';
import {
  useChat,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-react-core';
import {
  ChatIcon,
  DownloadIcon,
  PaperclipIcon,
  SendIcon,
  ShieldLockIcon,
  XIcon,
} from '../components/Icons.js';
import { useMeetLabels } from '../components/MeetUi.js';
import { defaultMeetLabels, formatMeetLabel } from '../theme.js';
import { cx, formatBytes, formatTime } from '../utils.js';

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
  return (
    <button
      type="button"
      className="meet-file"
      disabled={busy}
      aria-busy={busy}
      aria-label={formatMeetLabel(labels.chatDownload, { file: attachment.fileName })}
      data-file-id={attachment.fileId}
      onClick={() => onDownload(attachment)}
    >
      <FileBadge fileName={attachment.fileName} mimeType={attachment.mimeType} />
      <span className="meet-file__text">
        <bdi className="meet-file__name">{attachment.fileName}</bdi>
        <span className="meet-file__meta">{formatBytes(attachment.size)}</span>
      </span>
      {busy ? <span className="meet-spinner" aria-hidden="true" /> : <DownloadIcon size={18} />}
    </button>
  );
}

function UploadCard({ upload }: { readonly upload: FileUploadEntry }): ReactNode {
  const labels = useMeetLabels();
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
          {failed ? (upload.error ?? labels.chatUploadFailedStatus) : `${percent}%`}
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
      {!failed && (
        <button
          type="button"
          className="meet-icon-btn"
          aria-label={`${labels.chatUploadCancel}: ${upload.fileName}`}
          title={labels.chatUploadCancel}
          onClick={upload.cancel}
        >
          <XIcon size={16} />
        </button>
      )}
    </div>
  );
}

/**
 * Built-in real-time encrypted Chat + S3 Direct File Upload plugin.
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
    const labels = useMeetLabels();
    const {
      messages,
      uploads,
      encryptionActive,
      sendMessage,
      uploadFile,
      getDownloadUrl,
      loadHistory,
    } = useChat();

    const [draft, setDraft] = useState('');
    const [sending, setSending] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [downloadingId, setDownloadingId] = useState<string | null>(null);

    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const loadedRoomRef = useRef<string | null>(null);

    const permissions = ctx.state.me?.permissions ?? [];
    const canSend = permissions.includes('chat:send');
    const canUpload = permissions.includes('chat:file');
    const isPanelActive = ctx.commands.activePanelId === panelId;

    // Mark messages read whenever panel is open
    useEffect(() => {
      if (!isPanelActive) return;
      for (const m of messages) {
        readMessageIds.add(m.messageId);
      }
    }, [isPanelActive, messages]);

    // Auto-load persisted/ephemeral history once per room connection
    useEffect(() => {
      if (!autoLoadHistory) return;
      const roomId = ctx.state.roomId;
      if (ctx.state.connectionState !== 'connected' || !roomId) return;
      if (loadedRoomRef.current === roomId) return;
      loadedRoomRef.current = roomId;
      void loadHistory({ limit: 100 }).catch(() => {
        // Non-fatal if history unavailable
      });
    }, [ctx.state.connectionState, ctx.state.roomId, loadHistory]);

    // Keep the newest message in view, without scrolling anything outside the list
    useEffect(() => {
      const list = listRef.current;
      if (list && isPanelActive) list.scrollTop = list.scrollHeight;
    }, [messages.length, isPanelActive]);

    const handleFilesUpload = useCallback(
      async (fileList: FileList | readonly File[]) => {
        if (!canUpload) {
          setErrorText(labels.chatUploadForbidden);
          return;
        }
        setErrorText(null);
        for (const file of Array.from(fileList)) {
          const handle = uploadFile(file);
          try {
            const uploaded = await handle.promise;
            await sendMessage({ attachmentIds: [uploaded.fileId] });
          } catch (err) {
            const code = (err as { code?: string } | null)?.code;
            if (code !== 'UPLOAD_CANCELLED') {
              setErrorText(err instanceof Error ? err.message : labels.chatUploadFailed);
            }
          }
        }
      },
      [canUpload, uploadFile, sendMessage, labels],
    );

    const submit = async () => {
      const text = draft.trim();
      if (!text || !canSend || sending) return;

      setSending(true);
      setErrorText(null);
      try {
        await sendMessage({ text });
        setDraft('');
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : labels.chatSendFailed);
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
        void handleFilesUpload(Array.from(ev.target.files));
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
        void handleFilesUpload(Array.from(ev.dataTransfer.files));
      }
    };

    const handleDownload = async (attachment: AttachmentDescriptor) => {
      setDownloadingId(attachment.fileId);
      setErrorText(null);
      try {
        const result = await getDownloadUrl(attachment.fileId);
        if (typeof window !== 'undefined' && result.downloadUrl) {
          const anchor = document.createElement('a');
          anchor.href = result.downloadUrl;
          anchor.download = attachment.fileName;
          anchor.target = '_blank';
          anchor.rel = 'noopener noreferrer';
          document.body.appendChild(anchor);
          anchor.click();
          document.body.removeChild(anchor);
        }
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : labels.chatDownloadFailed);
      } finally {
        setDownloadingId(null);
      }
    };

    const activeUploads = uploads.filter(
      (u) => u.status === 'pending' || u.status === 'uploading' || u.status === 'failed',
    );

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

        <div ref={listRef} className="meet-chat__messages" role="log" aria-live="polite" tabIndex={0}>
          {messages.length === 0 && (
            <div className="meet-empty">
              <ChatIcon size={26} />
              <p>{labels.chatEmpty}</p>
              {canUpload && <p className="meet-empty__hint">{labels.chatEmptyHint}</p>}
            </div>
          )}
          {groupMessages(messages).map((group) => {
            const first = group[0]!;
            const isMine = first.senderPeerId === ctx.state.me?.peerId;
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
                    {formatTime(first.createdAt)}
                  </time>
                </div>
                {group.map((msg) => (
                  <div key={msg.messageId} className="meet-chat__message">
                    {msg.text && (
                      <p className="meet-chat__bubble" dir="auto">
                        {msg.text}
                      </p>
                    )}
                    {msg.attachments.map((attachment) => (
                      <AttachmentCard
                        key={attachment.fileId}
                        attachment={attachment}
                        busy={downloadingId === attachment.fileId}
                        onDownload={(file) => void handleDownload(file)}
                      />
                    ))}
                  </div>
                ))}
              </div>
            );
          })}
        </div>

        {activeUploads.length > 0 && (
          <div className="meet-chat__uploads" role="group" aria-label={labels.chatUploads}>
            {activeUploads.map((upload) => (
              <UploadCard key={upload.uploadId} upload={upload} />
            ))}
          </div>
        )}

        {errorText && (
          <div className="meet-inline-error" role="alert">
            {errorText}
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
            className="meet-chat__input"
            rows={1}
            placeholder={canSend ? labels.chatPlaceholder : labels.chatReadOnly}
            value={draft}
            disabled={!canSend}
            dir="auto"
            onChange={(ev) => setDraft(ev.target.value)}
            onKeyDown={handleComposerKeyDown}
            aria-label={labels.chatMessage}
          />
          <button
            type="submit"
            className="meet-icon-btn meet-icon-btn--primary"
            title={labels.chatSend}
            aria-label={labels.chatSend}
            disabled={!canSend || sending || !draft.trim()}
          >
            <SendIcon size={18} />
          </button>
        </form>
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
