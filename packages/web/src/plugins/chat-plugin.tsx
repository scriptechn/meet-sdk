import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from 'react';
import type { AttachmentDescriptor } from '@scriptechn/meet-protocol';
import {
  useChat,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-react-core';

export interface ChatPluginOptions {
  /** Override panel ID (default: `'chat'`). */
  readonly panelId?: string;
  /** Override panel title (default: `'Chat'`). */
  readonly title?: string;
  /** Override initial panel width (default: `360`). */
  readonly width?: number | string;
  /** Toolbar item sort order (default: `10`). */
  readonly order?: number;
  /** Automatically call `getChatHistory()` on mount when connected (default: `true`). */
  readonly autoLoadHistory?: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/**
 * Built-in real-time encrypted Chat + S3 Direct File Upload plugin.
 * Built using the exact same `MeetingPlugin` API available to host applications.
 */
export function createChatPlugin(options: ChatPluginOptions = {}): MeetingPlugin {
  const panelId = options.panelId ?? 'chat';
  const title = options.title ?? 'Chat';
  const width = options.width ?? 360;
  const order = options.order ?? 10;
  const autoLoadHistory = options.autoLoadHistory ?? true;

  const readMessageIds = new Set<string>();

  function ChatPanel({ ctx }: PluginComponentProps): ReactNode {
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
    const listEndRef = useRef<HTMLDivElement | null>(null);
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

    // Auto-scroll to newest message
    useEffect(() => {
      if (typeof listEndRef.current?.scrollIntoView === 'function') {
        listEndRef.current.scrollIntoView({ behavior: 'smooth' });
      }
    }, [messages.length]);

    const handleFilesUpload = useCallback(
      async (fileList: FileList | readonly File[]) => {
        if (!canUpload) {
          setErrorText('You do not have permission to upload files.');
          return;
        }
        const files = Array.from(fileList);
        if (files.length === 0) return;

        setErrorText(null);
        for (const file of files) {
          const handle = uploadFile(file);
          try {
            const uploaded = await handle.promise;
            await sendMessage({
              attachmentIds: [uploaded.fileId],
            });
          } catch (err) {
            const code = (err as { code?: string } | null)?.code;
            if (code !== 'UPLOAD_CANCELLED') {
              setErrorText(err instanceof Error ? err.message : 'File upload failed');
            }
          }
        }
      },
      [canUpload, uploadFile, sendMessage],
    );

    const handleSubmit = async (ev: FormEvent) => {
      ev.preventDefault();
      const text = draft.trim();
      if (!text || !canSend || sending) return;

      setSending(true);
      setErrorText(null);
      try {
        await sendMessage({ text });
        setDraft('');
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : 'Failed to send message');
      } finally {
        setSending(false);
      }
    };

    const handleFileInputChange = (ev: ChangeEvent<HTMLInputElement>) => {
      if (ev.target.files && ev.target.files.length > 0) {
        void handleFilesUpload(ev.target.files);
      }
      ev.target.value = '';
    };

    const handleDragOver = (ev: DragEvent<HTMLDivElement>) => {
      if (!canUpload) return;
      ev.preventDefault();
      if (!dragging) setDragging(true);
    };

    const handleDragLeave = (ev: DragEvent<HTMLDivElement>) => {
      if (ev.currentTarget.contains(ev.relatedTarget as Node | null)) return;
      setDragging(false);
    };

    const handleDrop = (ev: DragEvent<HTMLDivElement>) => {
      ev.preventDefault();
      setDragging(false);
      if (!canUpload) return;
      if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
        void handleFilesUpload(ev.dataTransfer.files);
      }
    };

    const handleDownloadAttachment = async (attachment: AttachmentDescriptor) => {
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
        setErrorText(err instanceof Error ? err.message : 'Failed to generate download link');
      } finally {
        setDownloadingId(null);
      }
    };

    const activeUploads = uploads.filter(
      (u) => u.status === 'pending' || u.status === 'uploading' || u.status === 'failed',
    );

    return (
      <div
        className={`meet-chat ${dragging ? 'meet-chat--dragging' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        data-chat-panel="true"
      >
        <div className="meet-chat__meta">
          <span
            className={`meet-pill ${encryptionActive ? 'meet-pill--success' : 'meet-pill--muted'}`}
            data-encryption-active={encryptionActive ? 'true' : 'false'}
          >
            {encryptionActive ? 'Encrypted (AES-256-GCM)' : 'Standard Transport'}
          </span>
          <span className="meet-chat__count">{messages.length} messages</span>
        </div>

        {dragging && (
          <div className="meet-chat__drop-overlay">
            <span>Drop files to upload directly to S3</span>
          </div>
        )}

        <div className="meet-chat__messages" role="log" aria-live="polite">
          {messages.length === 0 ? (
            <div className="meet-empty">
              <p>No messages yet.</p>
              {canUpload && (
                <p className="meet-empty__hint">
                  Send a message or drag and drop files here to share securely.
                </p>
              )}
            </div>
          ) : (
            messages.map((msg) => {
              const isMine = msg.senderPeerId === ctx.state.me?.peerId;
              return (
                <div
                  key={msg.messageId}
                  className={`meet-chat__msg ${isMine ? 'meet-chat__msg--mine' : ''}`}
                >
                  <div className="meet-chat__msg-header">
                    <span className="meet-chat__sender">
                      {isMine ? 'You' : msg.senderDisplayName}
                    </span>
                    <span className="meet-chat__time">{formatTime(msg.createdAt)}</span>
                  </div>
                  {msg.text && <p className="meet-chat__text">{msg.text}</p>}
                  {msg.attachments.length > 0 && (
                    <div className="meet-chat__attachments">
                      {msg.attachments.map((att) => (
                        <button
                          key={att.fileId}
                          type="button"
                          className="meet-chat__attachment"
                          disabled={downloadingId === att.fileId}
                          onClick={() => void handleDownloadAttachment(att)}
                        >
                          <span className="meet-chat__attachment-name">{att.fileName}</span>
                          <span className="meet-chat__attachment-meta">
                            {formatBytes(att.size)} ·{' '}
                            {downloadingId === att.fileId ? 'Opening…' : 'Download'}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
          <div ref={listEndRef} />
        </div>

        {/* Active S3 uploads with progress bars & cancel buttons */}
        {activeUploads.length > 0 && (
          <div className="meet-chat__uploads" aria-label="Active file uploads">
            {activeUploads.map((upload) => {
              const pct = Math.round(upload.progress * 100);
              return (
                <div
                  key={upload.uploadId}
                  className={`meet-upload meet-upload--${upload.status}`}
                  data-upload-id={upload.uploadId}
                >
                  <div className="meet-upload__row">
                    <span className="meet-upload__name" title={upload.fileName}>
                      {upload.fileName}
                    </span>
                    <span className="meet-upload__pct">
                      {upload.status === 'failed' ? 'Failed' : `${pct}%`}
                    </span>
                    {(upload.status === 'pending' || upload.status === 'uploading') && (
                      <button
                        type="button"
                        className="meet-btn meet-btn--subtle meet-btn--xs"
                        onClick={upload.cancel}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                  <div className="meet-upload__track">
                    <div className="meet-upload__bar" style={{ width: `${pct}%` }} />
                  </div>
                  {upload.error && <span className="meet-upload__error">{upload.error}</span>}
                </div>
              );
            })}
          </div>
        )}

        {errorText && (
          <div className="meet-inline-error" role="alert">
            {errorText}
          </div>
        )}

        <form className="meet-chat__composer" onSubmit={(ev) => void handleSubmit(ev)}>
          {canUpload && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="meet-sr-only"
                onChange={handleFileInputChange}
                aria-label="Upload file attachment"
              />
              <button
                type="button"
                className="meet-btn meet-btn--subtle meet-btn--icon"
                title="Attach file"
                aria-label="Attach file"
                onClick={() => fileInputRef.current?.click()}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
              </button>
            </>
          )}
          <input
            type="text"
            className="meet-input meet-chat__input"
            placeholder={canSend ? 'Type an encrypted message…' : 'Chat is read-only'}
            value={draft}
            disabled={!canSend || sending}
            onChange={(ev) => setDraft(ev.target.value)}
            aria-label="Chat message"
          />
          <button
            type="submit"
            className="meet-btn meet-btn--primary"
            disabled={!canSend || sending || !draft.trim()}
          >
            Send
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
