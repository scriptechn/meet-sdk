import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ChevronDownIcon,
  DownloadIcon,
  FileIcon,
  SparklesIcon,
  VideoIcon,
  Volume2Icon,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-web';
import {
  fetchVisitSummary,
  resolveSafeRecordingUrl,
  simulateVisitSummary,
  type VisitRecordingItem,
  type VisitSummaryResponse,
  type VisitSummaryStatus,
  type VisitTranscriptSegment,
} from '../api.js';
import { ThemeToggle } from '../ThemeToggle.js';

const SECTIONS = [
  ['Subjective', 'subjective'],
  ['Objective', 'objective'],
  ['Assessment', 'assessment'],
  ['Plan', 'plan'],
] as const;

const POLL_INTERVAL_MS = 3_000;
const POLL_TIMEOUT_MS = 180_000;

function isProcessingStatus(status: VisitSummaryStatus | undefined): boolean {
  return status === 'recording' || status === 'composing' || status === 'transcribing';
}

function statusStepLabel(status: VisitSummaryStatus): string {
  if (status === 'recording') return 'Finalizing recording tracks…';
  if (status === 'composing') return 'Composing recording media…';
  if (status === 'transcribing') return 'Transcribing conversation and drafting SOAP note…';
  return 'Processing recording and transcribing conversation…';
}

function formatTimestampMs(ms: number | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  const totalSeconds = Math.floor(ms / 1000);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatFileSize(bytes: number | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function recordingFileName(item: VisitRecordingItem, index: number): string {
  if (item.fileName?.trim()) return item.fileName.trim();
  if (item.name?.trim()) return item.name.trim();
  if (item.label?.trim()) return item.label.trim();
  if (item.key?.trim()) {
    const parts = item.key.trim().split('/');
    const last = parts[parts.length - 1];
    if (last) return last;
  }
  return `recording-${index + 1}`;
}

function detectMediaKind(item: VisitRecordingItem, fileName: string): 'video' | 'audio' | 'file' {
  const mime = (item.mimeType ?? item.contentType ?? '').toLowerCase();
  const lower = fileName.toLowerCase();
  if (mime.startsWith('video/') || /\.(mp4|webm|mkv|mov)$/.test(lower) || item.kind === 'video' || item.kind === 'composite') {
    return 'video';
  }
  if (mime.startsWith('audio/') || /\.(m4a|mp3|wav|ogg|opus|aac|flac)$/.test(lower) || item.kind === 'audio') {
    return 'audio';
  }
  return 'file';
}

interface TranscriptSpeakerGroup {
  readonly id: string;
  readonly speaker: string;
  readonly role: 'doctor' | 'patient' | 'other';
  readonly roleLabel: string;
  readonly startLabel: string | null;
  readonly endLabel: string | null;
  readonly segments: readonly VisitTranscriptSegment[];
}

function normalizeSpeakerRole(seg: VisitTranscriptSegment): {
  readonly role: 'doctor' | 'patient' | 'other';
  readonly label: string;
} {
  const raw = (seg.role ?? '').toLowerCase();
  const speaker = seg.displayName ?? seg.speaker ?? '';
  if (raw === 'doctor' || raw === 'clinician' || raw === 'provider' || /^dr\.?\s/i.test(speaker)) {
    return { role: 'doctor', label: 'Doctor' };
  }
  if (raw === 'patient') {
    return { role: 'patient', label: 'Patient' };
  }
  return { role: 'other', label: seg.role ? seg.role : 'Participant' };
}

function groupTranscriptSegments(
  segments: readonly VisitTranscriptSegment[],
): readonly TranscriptSpeakerGroup[] {
  const groups: TranscriptSpeakerGroup[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const speaker = seg.displayName?.trim() || seg.speaker?.trim() || 'Speaker';
    const { role, label } = normalizeSpeakerRole(seg);
    const prev = groups[groups.length - 1];
    if (prev && prev.speaker === speaker && prev.role === role) {
      const nextSegments = [...prev.segments, seg];
      groups[groups.length - 1] = {
        ...prev,
        endLabel: formatTimestampMs(seg.endMs) ?? prev.endLabel,
        segments: nextSegments,
      };
    } else {
      groups.push({
        id: seg.id ?? `group-${i}`,
        speaker,
        role,
        roleLabel: label,
        startLabel: formatTimestampMs(seg.startMs),
        endLabel: formatTimestampMs(seg.endMs),
        segments: [seg],
      });
    }
  }
  return groups;
}

function RecordingsSection({
  recordings,
  apiBaseUrl,
}: {
  readonly recordings: readonly VisitRecordingItem[];
  readonly apiBaseUrl: string;
}): ReactNode {
  const resolvedItems = useMemo(
    () =>
      recordings.map((item, index) => {
        const fileName = recordingFileName(item, index);
        const mediaKind = detectMediaKind(item, fileName);
        const safeUrl = resolveSafeRecordingUrl(item.url ?? item.downloadUrl, apiBaseUrl);
        return {
          key: item.id ?? item.key ?? `${fileName}-${index}`,
          item,
          fileName,
          label: item.label?.trim() || fileName,
          mediaKind,
          safeUrl,
        };
      }),
    [recordings, apiBaseUrl],
  );

  const firstPreviewable = resolvedItems.find(
    (entry) => entry.safeUrl && (entry.mediaKind === 'video' || entry.mediaKind === 'audio'),
  );
  const [activePreviewKey, setActivePreviewKey] = useState<string | null>(
    firstPreviewable?.key ?? null,
  );
  const hasAutoOpenedRef = useRef(Boolean(firstPreviewable));

  useEffect(() => {
    if (!hasAutoOpenedRef.current && firstPreviewable) {
      hasAutoOpenedRef.current = true;
      setActivePreviewKey(firstPreviewable.key);
    }
  }, [firstPreviewable]);

  if (resolvedItems.length === 0) return null;

  return (
    <div className="tm-recordings" data-telemed-recordings="true">
      <h3 className="tm-recordings__title">Visit recordings</h3>
      <ul className="tm-recordings__list">
        {resolvedItems.map(({ key, item, fileName, label, mediaKind, safeUrl }) => {
          const isPreviewing = activePreviewKey === key && Boolean(safeUrl);
          const metaParts = [
            mediaKind === 'video' ? 'Video' : mediaKind === 'audio' ? 'Audio' : 'Recording',
            formatTimestampMs(item.durationMs),
            formatFileSize(item.size),
          ].filter(Boolean);

          return (
            <li key={key} className="tm-recording-item" data-recording-item={fileName}>
              <div className="tm-recording-item__row">
                <span className="tm-recording-item__icon" aria-hidden="true">
                  {mediaKind === 'video' ? (
                    <VideoIcon size={18} />
                  ) : mediaKind === 'audio' ? (
                    <Volume2Icon size={18} />
                  ) : (
                    <FileIcon size={18} />
                  )}
                </span>
                <div className="tm-recording-item__info">
                  <strong>{label}</strong>
                  <span className="tm-note">{metaParts.join(' · ')}</span>
                </div>
                {safeUrl && (
                  <div className="tm-recording-item__actions">
                    {(mediaKind === 'video' || mediaKind === 'audio') && (
                      <button
                        type="button"
                        className="meet-btn meet-btn--subtle meet-btn--sm"
                        aria-expanded={isPreviewing}
                        onClick={() => setActivePreviewKey(isPreviewing ? null : key)}
                      >
                        {isPreviewing ? 'Hide Preview' : 'Play'}
                      </button>
                    )}
                    <a
                      href={safeUrl}
                      download={fileName}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="meet-btn meet-btn--subtle meet-btn--sm tm-recording-link"
                    >
                      <DownloadIcon size={15} />
                      Download Recording
                    </a>
                  </div>
                )}
              </div>

              {isPreviewing && safeUrl && mediaKind === 'video' && (
                <video
                  className="tm-recording-player tm-recording-player--video"
                  src={safeUrl}
                  controls
                  playsInline
                  preload="metadata"
                />
              )}
              {isPreviewing && safeUrl && mediaKind === 'audio' && (
                <audio
                  className="tm-recording-player tm-recording-player--audio"
                  src={safeUrl}
                  controls
                  preload="metadata"
                />
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function TranscriptSection({
  segments,
  fullText,
}: {
  readonly segments: readonly VisitTranscriptSegment[];
  readonly fullText?: string;
}): ReactNode {
  const groups = useMemo(() => groupTranscriptSegments(segments), [segments]);

  if (groups.length === 0 && !fullText?.trim()) return null;

  return (
    <details className="tm-transcript" data-telemed-transcript="true">
      <summary className="tm-transcript__summary">
        <span>Full Timestamped Transcript</span>
        <span className="tm-transcript__summary-right">
          <span className="meet-pill meet-pill--muted">
            {groups.length > 0 ? `${segments.length} segments` : 'Text'}
          </span>
          <ChevronDownIcon size={16} className="tm-transcript__chevron" />
        </span>
      </summary>

      <div className="tm-transcript__body">
        {groups.length > 0 ? (
          <ol className="tm-transcript__list">
            {groups.map((group) => (
              <li
                key={group.id}
                className="tm-transcript__group"
                data-speaker-role={group.role}
              >
                <div className="tm-transcript__meta">
                  <span
                    className={
                      group.role === 'doctor'
                        ? 'meet-chip meet-chip--accent'
                        : group.role === 'patient'
                          ? 'meet-chip meet-chip--success'
                          : 'meet-chip'
                    }
                  >
                    {group.roleLabel}
                  </span>
                  <strong className="tm-transcript__speaker">{group.speaker}</strong>
                  {group.startLabel && (
                    <span className="tm-transcript__time">
                      {group.endLabel && group.endLabel !== group.startLabel
                        ? `${group.startLabel} – ${group.endLabel}`
                        : group.startLabel}
                    </span>
                  )}
                </div>
                <div className="tm-transcript__turns">
                  {group.segments.map((seg, idx) => (
                    <p
                      key={seg.id ?? `${group.id}-${idx}`}
                      className="tm-transcript__text"
                      dir="auto"
                    >
                      {seg.text}
                    </p>
                  ))}
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <pre className="tm-transcript__raw" dir="auto">
            {fullText}
          </pre>
        )}
      </div>
    </details>
  );
}

function SoapSummary({ ctx }: PluginComponentProps): ReactNode {
  const apiBaseUrl = String(ctx.metadata.apiBaseUrl ?? '');
  const visitId = String(ctx.metadata.visitId ?? '');
  const authToken = typeof ctx.metadata.authToken === 'string' ? ctx.metadata.authToken : undefined;

  const [wrapUp, setWrapUp] = useState<VisitSummaryResponse | null>(null);
  const [generating, setGenerating] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pollTimedOut, setPollTimedOut] = useState(false);
  const pollStartedAtRef = useRef<number | null>(null);

  const loadSummary = useCallback(async (): Promise<VisitSummaryResponse | null> => {
    try {
      const next = await fetchVisitSummary(apiBaseUrl, visitId, authToken);
      setWrapUp(next);
      return next;
    } catch {
      return null;
    }
  }, [apiBaseUrl, visitId, authToken]);

  // Initial fetch on mount: a recorded visit may already be processing or ready
  useEffect(() => {
    let active = true;
    pollStartedAtRef.current = null;
    setPollTimedOut(false);
    void fetchVisitSummary(apiBaseUrl, visitId, authToken)
      .then((res) => {
        if (!active) return;
        setWrapUp(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [apiBaseUrl, visitId, authToken]);

  const status = wrapUp?.status ?? 'none';
  const processing = isProcessingStatus(status);

  // Auto-poll every 3 seconds (up to 90s) while recording, composing, or transcribing
  useEffect(() => {
    if (!processing) {
      pollStartedAtRef.current = null;
      setPollTimedOut(false);
      return;
    }

    if (pollStartedAtRef.current === null) {
      pollStartedAtRef.current = Date.now();
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      const startedAt = pollStartedAtRef.current ?? Date.now();
      const elapsed = Date.now() - startedAt;
      if (elapsed >= POLL_TIMEOUT_MS) {
        if (!cancelled) setPollTimedOut(true);
        return;
      }

      timer = setTimeout(() => {
        void fetchVisitSummary(apiBaseUrl, visitId, authToken)
          .then((res) => {
            if (cancelled) return;
            setWrapUp(res);
            if (isProcessingStatus(res.status)) {
              scheduleNext();
            }
          })
          .catch(() => {
            if (!cancelled) scheduleNext();
          });
      }, POLL_INTERVAL_MS);
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [processing, apiBaseUrl, visitId, authToken]);

  const generate = async () => {
    setGenerating(true);
    setFailed(false);
    try {
      const simulated = await simulateVisitSummary(apiBaseUrl, visitId, authToken);
      if (simulated) {
        setWrapUp(simulated);
        setFailed(simulated.summary === null);
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setGenerating(false);
    }
  };

  const summary = wrapUp?.summary ?? null;
  const recordings = wrapUp?.recordings ?? [];
  const transcript = wrapUp?.transcript ?? null;
  const dataState = summary ? 'ready' : processing ? 'processing' : 'empty';
  const recordingReadyWhileTranscribing = status === 'transcribing' && recordings.length > 0;

  return (
    <section
      className="tm-soap"
      aria-busy={generating || (processing && !pollTimedOut)}
      data-telemed-soap={dataState}
    >
      <header className="tm-soap__header">
        <h2>Clinical SOAP note</h2>
        {summary?.provider === 'mock' ? (
          <span className="meet-pill meet-pill--muted">Sample transcript</span>
        ) : summary?.provider ? (
          <span style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
            {summary.language && (
              <span className="meet-pill meet-pill--muted">{summary.language.toUpperCase()}</span>
            )}
            <span className="meet-pill meet-pill--success">{summary.provider}</span>
          </span>
        ) : processing ? (
          <span className="meet-pill meet-pill--warning">{status}</span>
        ) : null}
      </header>

      <RecordingsSection recordings={recordings} apiBaseUrl={apiBaseUrl} />

      {processing && (
        <div className="tm-soap__status" role="status" data-telemed-processing={status}>
          {!pollTimedOut && <span className="meet-spinner" aria-hidden="true" />}
          <div>
            <strong>
              {recordingReadyWhileTranscribing
                ? 'Recording ready — transcribing conversation…'
                : 'Processing recording and transcribing conversation…'}
            </strong>
            <p className="tm-note">
              {pollTimedOut
                ? 'Still processing in the background. You can check again in a moment.'
                : recordingReadyWhileTranscribing
                  ? 'You can play or download the recording above while the transcript and SOAP note finish.'
                  : statusStepLabel(status)}
            </p>
          </div>
          {pollTimedOut && (
            <button
              type="button"
              className="meet-btn meet-btn--subtle meet-btn--sm"
              onClick={() => {
                pollStartedAtRef.current = Date.now();
                setPollTimedOut(false);
                void loadSummary();
              }}
            >
              Check again
            </button>
          )}
        </div>
      )}

      {summary ? (
        <>
          <dl className="tm-soap__note">
            {SECTIONS.map(([label, key]) => (
              <div key={key}>
                <dt>{label}</dt>
                <dd dir="auto">{summary[key]}</dd>
              </div>
            ))}
          </dl>
          <TranscriptSection
            segments={transcript?.segments ?? []}
            fullText={transcript?.fullText ?? summary.transcriptFullText}
          />
          <p className="tm-note">Drafted by AI from the visit transcript. Review it before signing.</p>
        </>
      ) : (
        <>
          {transcript && (
            <TranscriptSection segments={transcript.segments} fullText={transcript.fullText} />
          )}
          {!processing && (
            <>
              <p className="tm-note">
                Recorded visits get a drafted note here once the transcript is ready. This visit has
                none yet, so you can preview one from a sample transcript.
              </p>
              {failed && (
                <div className="meet-inline-error" role="alert">
                  The note could not be generated. Check that the clinic server is running, then try
                  again.
                </div>
              )}
              <button
                type="button"
                className="meet-btn meet-btn--subtle"
                disabled={generating}
                data-action="generate-soap"
                onClick={() => void generate()}
              >
                <SparklesIcon size={18} />
                {generating ? 'Generating…' : 'Generate Sample SOAP Summary'}
              </button>
            </>
          )}
        </>
      )}
    </section>
  );
}

/** Theme switch in the call header, plus the post-call note and the way back to the schedule. */
export function createVisitWrapUpPlugin({ onClose }: { readonly onClose: () => void }): MeetingPlugin {
  return {
    id: 'telemed:visit-wrap-up',
    slots: {
      'header.end': [{ id: 'theme-toggle', order: 50, component: ThemeToggle }],
      postcall: [
        { id: 'soap-summary', order: 1, component: SoapSummary },
        {
          id: 'back-to-schedule',
          order: 2,
          component: () => (
            <button type="button" className="meet-btn tm-back" onClick={onClose}>
              Back to today's visits
            </button>
          ),
        },
      ],
    },
  };
}
