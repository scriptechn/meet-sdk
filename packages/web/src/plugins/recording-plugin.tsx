import { useState, type ReactNode } from 'react';
import type { RecordingStatus } from '@scriptechn/meet-protocol';
import {
  useRecording,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-react-core';

export interface RecordingPluginOptions {
  /** Toolbar sort order (default: `30`). */
  readonly order?: number;
  /** Default value for `requireConsent` when clicking Record (default: `true`). */
  readonly requireConsent?: boolean;
  /** Default value for `audioOnly` when clicking Record (default: `false`). */
  readonly audioOnly?: boolean;
}

const ACTIVE_STATUSES = new Set<RecordingStatus>([
  'consent_pending',
  'starting',
  'recording',
  'stopping',
]);

function isActiveRecording(status: RecordingStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

/**
 * Built-in Recording & Consent Gate plugin:
 * - Permission-gated (`recording:control`) Record / Stop toolbar button
 * - Interactive `banner.top` Recording Consent Gate with Accept / Decline wired to `respondRecordingConsent`
 * - Active red "Recording" indicator badge in `header.end`
 */
export function createRecordingPlugin(options: RecordingPluginOptions = {}): MeetingPlugin {
  const order = options.order ?? 30;
  const requireConsent = options.requireConsent ?? true;
  const audioOnly = options.audioOnly ?? false;

  function RecordingConsentBanner({ ctx }: PluginComponentProps): ReactNode {
    const { recording, respondConsent } = useRecording();
    const [submitting, setSubmitting] = useState<'accepted' | 'declined' | null>(null);
    const [errorText, setErrorText] = useState<string | null>(null);

    if (recording.status !== 'consent_pending' || !recording.recordingId) {
      return null;
    }

    const myPeerId = ctx.state.me?.peerId;
    const myDecision = myPeerId ? recording.consent?.responses[myPeerId] : undefined;
    const requesterName =
      (recording.consent?.requestedBy &&
        ctx.state.participants[recording.consent.requestedBy]?.displayName) ??
      'The host';

    const handleDecision = async (decision: 'accepted' | 'declined') => {
      if (!recording.recordingId || submitting) return;
      setSubmitting(decision);
      setErrorText(null);
      try {
        await respondConsent(recording.recordingId, decision);
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : 'Failed to submit consent');
      } finally {
        setSubmitting(null);
      }
    };

    return (
      <div
        className="meet-banner meet-banner--consent"
        role="alertdialog"
        aria-label="Recording consent required"
        data-recording-consent-banner="true"
        data-recording-id={recording.recordingId}
      >
        <div className="meet-banner__content">
          <span className="meet-rec-dot meet-rec-dot--amber" aria-hidden="true" />
          <div className="meet-banner__copy">
            <strong>Recording Consent Required</strong>
            <span>
              {requesterName} requested to record this session. Recording will only start once all
              participants consent.
            </span>
          </div>
        </div>

        <div className="meet-banner__actions">
          {myDecision ? (
            <span className="meet-pill meet-pill--muted" data-consent-decision={myDecision}>
              You {myDecision} — waiting for others…
            </span>
          ) : (
            <>
              <button
                type="button"
                className="meet-btn meet-btn--primary meet-btn--sm"
                disabled={submitting !== null}
                data-consent-action="accept"
                onClick={() => void handleDecision('accepted')}
              >
                {submitting === 'accepted' ? 'Accepting…' : 'Accept'}
              </button>
              <button
                type="button"
                className="meet-btn meet-btn--danger meet-btn--sm"
                disabled={submitting !== null}
                data-consent-action="decline"
                onClick={() => void handleDecision('declined')}
              >
                {submitting === 'declined' ? 'Declining…' : 'Decline'}
              </button>
            </>
          )}
          {errorText && <span className="meet-banner__error">{errorText}</span>}
        </div>
      </div>
    );
  }

  function RecordingStatusBadge(): ReactNode {
    const { recording } = useRecording();
    if (!isActiveRecording(recording.status) && recording.status !== 'composing') {
      return null;
    }

    const label =
      recording.status === 'recording'
        ? 'Recording'
        : recording.status === 'consent_pending'
          ? 'Consent Pending'
          : recording.status === 'starting'
            ? 'Starting Rec…'
            : recording.status === 'stopping'
              ? 'Stopping Rec…'
              : 'Processing Rec…';

    const isLive = recording.status === 'recording';

    return (
      <div
        className={`meet-rec-badge ${isLive ? 'meet-rec-badge--live' : 'meet-rec-badge--pending'}`}
        role="status"
        aria-live="polite"
        data-recording-badge={recording.status}
      >
        <span
          className={`meet-rec-dot ${isLive ? 'meet-rec-dot--live' : 'meet-rec-dot--amber'}`}
          aria-hidden="true"
        />
        <span>{label}</span>
      </div>
    );
  }

  return {
    id: 'builtin:recording',
    toolbar: [
      {
        id: 'recording',
        label: 'Record',
        placement: 'primary',
        order,
        visible: (ctx) => Boolean(ctx.state.me?.permissions.includes('recording:control')),
        active: (ctx) => isActiveRecording(ctx.state.recording.status),
        disabled: (ctx) =>
          ctx.state.recording.status === 'starting' || ctx.state.recording.status === 'stopping',
        badge: (ctx) => (ctx.state.recording.status === 'recording' ? 'REC' : null),
        onPress: async (ctx) => {
          if (isActiveRecording(ctx.state.recording.status)) {
            await ctx.commands.stopRecording();
          } else {
            await ctx.commands.startRecording({
              requireConsent,
              audioOnly,
            });
          }
        },
      },
    ],
    slots: {
      'banner.top': [
        {
          id: 'recording-consent-gate',
          order: 1,
          visible: (ctx) =>
            ctx.state.recording.status === 'consent_pending' &&
            Boolean(ctx.state.recording.recordingId),
          component: RecordingConsentBanner,
        },
      ],
      'header.end': [
        {
          id: 'recording-indicator',
          order: 1,
          visible: (ctx) =>
            isActiveRecording(ctx.state.recording.status) ||
            ctx.state.recording.status === 'composing',
          component: RecordingStatusBadge,
        },
      ],
    },
  };
}
