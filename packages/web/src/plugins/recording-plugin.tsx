import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { RecordingStatus } from '@scriptechn/meet-protocol';
import {
  PluginGuardRejectedError,
  useRecording,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-react-core';
import { AudioLinesIcon, CheckIcon, RecordIcon, VideoIcon } from '../components/Icons.js';
import { useMeetLabels } from '../components/MeetUi.js';
import { useDismissable } from '../hooks/use-dismissable.js';
import { defaultMeetLabels, formatMeetLabel } from '../theme.js';
import { cx } from '../utils.js';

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
 * - Permission-gated (`recording:control`) Record / Stop toolbar button with Video + Audio vs. Audio only mode picker
 * - Interactive `banner.top` Recording Consent Gate with Accept / Decline wired to `respondRecordingConsent`
 * - Pulsing red REC indicator in `header.end`
 */
export function createRecordingPlugin(options: RecordingPluginOptions = {}): MeetingPlugin {
  const order = options.order ?? 30;
  const requireConsent = options.requireConsent ?? true;
  const defaultAudioOnly = options.audioOnly ?? false;

  function RecordingToolbarControl(): ReactNode {
    const labels = useMeetLabels();
    const { recording, start, stop } = useRecording();
    const [menuOpen, setMenuOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const anchorRef = useRef<HTMLDivElement | null>(null);

    const active = isActiveRecording(recording.status);
    const disabled =
      busy || recording.status === 'starting' || recording.status === 'stopping';

    const closeMenu = useCallback(() => {
      setMenuOpen(false);
      setErrorText(null);
    }, []);

    useDismissable(anchorRef, menuOpen ? 'recording-mode' : null, closeMenu);

    useEffect(() => {
      if (active && menuOpen) {
        setMenuOpen(false);
        setErrorText(null);
      }
    }, [active, menuOpen]);

    const startWithMode = async (audioOnly: boolean) => {
      if (disabled) return;
      setBusy(true);
      setErrorText(null);
      try {
        await start({ requireConsent, audioOnly });
        setMenuOpen(false);
      } catch (err) {
        const msg =
          err instanceof PluginGuardRejectedError
            ? err.reason
            : err instanceof Error && err.message
              ? err.message
              : labels.actionFailed;
        setErrorText(msg);
      } finally {
        setBusy(false);
      }
    };

    const handleTrigger = async () => {
      if (disabled) return;
      if (active) {
        setBusy(true);
        setErrorText(null);
        try {
          await stop();
        } catch (err) {
          setErrorText(err instanceof Error && err.message ? err.message : labels.actionFailed);
        } finally {
          setBusy(false);
        }
        return;
      }
      setErrorText(null);
      setMenuOpen((prev) => !prev);
    };

    const label = active ? labels.stopRecording : labels.record;

    return (
      <div ref={anchorRef} className="meet-split">
        <button
          type="button"
          className={cx(
            'meet-round-btn',
            (active || menuOpen) && 'meet-round-btn--active',
            active && 'meet-round-btn--recording',
          )}
          disabled={disabled}
          aria-pressed={active}
          aria-haspopup={active ? undefined : 'menu'}
          aria-expanded={active ? undefined : menuOpen}
          data-popover-trigger={active ? undefined : ''}
          data-toolbar-item="recording"
          data-plugin-id="builtin:recording"
          onClick={() => void handleTrigger()}
        >
          <RecordIcon />
          <span className="meet-sr-only">{label}</span>
          <span className="meet-tooltip" aria-hidden="true">
            {label}
          </span>
        </button>

        {!active && menuOpen && (
          <div
            className="meet-popover meet-popover--end meet-recording-menu"
            role="menu"
            aria-label={labels.recordingOptions}
            data-popover="recording-mode"
            data-recording-menu="true"
          >
            <div className="meet-menu__heading" aria-hidden="true">
              {labels.recordingOptions}
            </div>
            <button
              type="button"
              role="menuitem"
              className="meet-menu-item meet-menu-toggle"
              disabled={disabled}
              data-recording-mode="video-audio"
              data-default-mode={!defaultAudioOnly ? 'true' : undefined}
              onClick={() => void startWithMode(false)}
            >
              <span className="meet-menu-item__icon">
                <VideoIcon size={16} />
              </span>
              <span className="meet-menu-toggle__text">
                <span className="meet-menu-toggle__title">{labels.recordingModeVideoAudio}</span>
                <span className="meet-menu-toggle__hint">{labels.recordingModeVideoAudioHint}</span>
              </span>
              {!defaultAudioOnly && (
                <span className="meet-recording-menu__check" aria-hidden="true">
                  <CheckIcon size={14} />
                </span>
              )}
            </button>
            <button
              type="button"
              role="menuitem"
              className="meet-menu-item meet-menu-toggle"
              disabled={disabled}
              data-recording-mode="audio-only"
              data-default-mode={defaultAudioOnly ? 'true' : undefined}
              onClick={() => void startWithMode(true)}
            >
              <span className="meet-menu-item__icon">
                <AudioLinesIcon size={16} />
              </span>
              <span className="meet-menu-toggle__text">
                <span className="meet-menu-toggle__title">{labels.recordingModeAudioOnly}</span>
                <span className="meet-menu-toggle__hint">{labels.recordingModeAudioOnlyHint}</span>
              </span>
              {defaultAudioOnly && (
                <span className="meet-recording-menu__check" aria-hidden="true">
                  <CheckIcon size={14} />
                </span>
              )}
            </button>
            {errorText && (
              <p className="meet-inline-error meet-recording-menu__error" role="alert">
                {errorText}
              </p>
            )}
          </div>
        )}
      </div>
    );
  }

  function RecordingConsentBanner({ ctx }: PluginComponentProps): ReactNode {
    const labels = useMeetLabels();
    const { recording, respondConsent } = useRecording();
    const [submitting, setSubmitting] = useState<'accepted' | 'declined' | null>(null);
    const [errorText, setErrorText] = useState<string | null>(null);

    const { recordingId, consent } = recording;
    if (recording.status !== 'consent_pending' || !recordingId) {
      return null;
    }

    const myPeerId = ctx.state.me?.peerId;
    const myDecision = myPeerId ? consent?.responses[myPeerId] : undefined;
    const requester = consent ? ctx.state.participants[consent.requestedBy] : undefined;

    const respond = async (decision: 'accepted' | 'declined') => {
      if (submitting) return;
      setSubmitting(decision);
      setErrorText(null);
      try {
        await respondConsent(recordingId, decision);
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : labels.consentFailed);
      } finally {
        setSubmitting(null);
      }
    };

    return (
      <div
        className="meet-consent"
        role="alertdialog"
        aria-label={labels.consentTitle}
        data-recording-consent-banner="true"
        data-recording-id={recordingId}
      >
        <span className="meet-consent__icon">
          <RecordIcon />
        </span>
        <div className="meet-consent__copy">
          <strong>{labels.consentTitle}</strong>
          <p>
            {formatMeetLabel(labels.consentBody, {
              name: requester?.displayName ?? labels.consentFallbackName,
            })}
          </p>
          {errorText && (
            <p className="meet-consent__error" role="alert">
              {errorText}
            </p>
          )}
        </div>
        {myDecision ? (
          <span
            className={cx(
              'meet-pill',
              myDecision === 'accepted' ? 'meet-pill--success' : 'meet-pill--muted',
            )}
            data-consent-decision={myDecision}
          >
            {myDecision === 'accepted' ? labels.consentYouAccepted : labels.consentYouDeclined}
          </span>
        ) : (
          <div className="meet-consent__actions">
            <button
              type="button"
              className="meet-btn meet-btn--outline"
              disabled={submitting !== null}
              data-consent-action="decline"
              onClick={() => void respond('declined')}
            >
              {submitting === 'declined' ? labels.consentDeclining : labels.consentDecline}
            </button>
            <button
              type="button"
              className="meet-btn meet-btn--primary"
              disabled={submitting !== null}
              data-consent-action="accept"
              onClick={() => void respond('accepted')}
            >
              {submitting === 'accepted' ? labels.consentAccepting : labels.consentAccept}
            </button>
          </div>
        )}
      </div>
    );
  }

  function RecordingStatusBadge(): ReactNode {
    const labels = useMeetLabels();
    const { recording } = useRecording();
    const { status } = recording;
    if (!isActiveRecording(status) && status !== 'composing') {
      return null;
    }

    const isLive = status === 'recording';
    const name = isLive
      ? labels.recording
      : status === 'consent_pending'
        ? labels.recordingConsentPending
        : status === 'starting'
          ? labels.recordingStarting
          : status === 'stopping'
            ? labels.recordingStopping
            : labels.recordingProcessing;

    return (
      <div
        className={cx('meet-rec', isLive && 'meet-rec--live')}
        role="status"
        aria-label={name}
        title={name}
        data-recording-badge={status}
      >
        <span className="meet-rec__dot" aria-hidden="true" />
        <span>{isLive ? labels.recordingShort : name}</span>
      </div>
    );
  }

  return {
    id: 'builtin:recording',
    toolbar: [
      {
        id: 'recording',
        label: defaultMeetLabels.record,
        icon: 'record',
        placement: 'primary',
        order,
        component: RecordingToolbarControl,
        visible: (ctx) => Boolean(ctx.state.me?.permissions.includes('recording:control')),
        active: (ctx) => isActiveRecording(ctx.state.recording.status),
        disabled: (ctx) =>
          ctx.state.recording.status === 'starting' || ctx.state.recording.status === 'stopping',
        onPress: async (ctx) => {
          if (isActiveRecording(ctx.state.recording.status)) {
            await ctx.commands.stopRecording();
          } else {
            await ctx.commands.startRecording({
              requireConsent,
              audioOnly: defaultAudioOnly,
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
