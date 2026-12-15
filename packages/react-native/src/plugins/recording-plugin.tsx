import { useState, type ReactNode } from 'react';
import type {
  MeetingPlugin,
  PluginComponentProps,
  ToolbarPlacement,
} from '@scriptechn/meet-react-core';
import { Pressable, Text, View, createStyleSheet } from '../rn-primitives.js';

export interface MobileRecordingPluginOptions {
  readonly id?: string;
  readonly panelId?: string;
  readonly placement?: ToolbarPlacement;
  readonly toolbarOrder?: number;
  readonly panelOrder?: number;
  /** Require participant consent before recording starts (default: true). */
  readonly requireConsent?: boolean;
  /** Default to audio-only recording (default: false). */
  readonly defaultAudioOnly?: boolean;
}

/**
 * Built-in mobile Recording & Server-Enforced Consent plugin.
 *
 * - Renders an interactive **Accept / Decline Recording Consent** banner in `banner.top`
 *   whenever `recording.status === 'consent_pending'`.
 * - Renders a compact live `REC` indicator in `header.end` while recording is active.
 * - Exposes recording controls in the toolbar & optional panel strictly to participants
 *   holding the `'recording:control'` permission (runs `beforeRecordingStart` guards!).
 */
export function createMobileRecordingPlugin(
  options: MobileRecordingPluginOptions = {},
): MeetingPlugin {
  const pluginId = options.id ?? 'meet.mobile.recording';
  const panelId = options.panelId ?? 'recording';
  const placement: ToolbarPlacement = options.placement ?? 'overflow';
  const toolbarOrder = options.toolbarOrder ?? 30;
  const panelOrder = options.panelOrder ?? 30;
  const requireConsent = options.requireConsent ?? true;
  const defaultAudioOnly = options.defaultAudioOnly ?? false;

  function RecordingConsentBanner({ ctx }: PluginComponentProps): ReactNode {
    const [submitting, setSubmitting] = useState<'accepted' | 'declined' | null>(null);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const { recording, me } = ctx.state;

    if (recording.status === 'consent_pending' && recording.consent) {
      const { recordingId, responses } = recording.consent;
      const myPeerId = me?.peerId;
      const myDecision = myPeerId ? responses[myPeerId] : undefined;

      const respond = async (decision: 'accepted' | 'declined') => {
        setSubmitting(decision);
        setErrorMsg(null);
        try {
          await ctx.commands.respondRecordingConsent(recordingId, decision);
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : 'Unable to submit consent decision');
        } finally {
          setSubmitting(null);
        }
      };

      return (
        <View style={styles.consentBanner} testID="mobile-recording-consent-banner">
          <View style={styles.consentCopy}>
            <Text style={styles.consentTitle}>Recording Consent Requested</Text>
            <Text style={styles.consentSubtitle}>
              {myDecision
                ? `You ${myDecision} recording. Waiting for all participants...`
                : 'This session has requested permission to record audio and video.'}
            </Text>
            {errorMsg && <Text style={styles.consentError}>{errorMsg}</Text>}
          </View>
          {!myDecision && (
            <View style={styles.consentButtons}>
              <Pressable
                disabled={submitting !== null}
                onPress={() => {
                  void respond('accepted');
                }}
                testID="mobile-recording-consent-accept"
                style={styles.acceptBtn}
              >
                <Text style={styles.acceptBtnText}>
                  {submitting === 'accepted' ? 'Saving...' : 'Accept'}
                </Text>
              </Pressable>
              <Pressable
                disabled={submitting !== null}
                onPress={() => {
                  void respond('declined');
                }}
                testID="mobile-recording-consent-decline"
                style={styles.declineBtn}
              >
                <Text style={styles.declineBtnText}>
                  {submitting === 'declined' ? 'Saving...' : 'Decline'}
                </Text>
              </Pressable>
            </View>
          )}
        </View>
      );
    }

    if (recording.status === 'recording') {
      return (
        <View style={styles.activeBanner} testID="mobile-recording-active-banner">
          <View style={styles.recDot} />
          <Text style={styles.activeBannerText}>This meeting is being recorded</Text>
        </View>
      );
    }

    return null;
  }

  function RecordingHeaderBadge({ ctx }: PluginComponentProps): ReactNode {
    const status = ctx.state.recording.status;
    if (status !== 'recording' && status !== 'starting' && status !== 'consent_pending') {
      return null;
    }

    return (
      <View style={styles.headerBadge} testID="mobile-recording-header-badge">
        <View style={styles.recDot} />
        <Text style={styles.headerBadgeText}>
          {status === 'consent_pending' ? 'REC?' : 'REC'}
        </Text>
      </View>
    );
  }

  function MobileRecordingPanel({ ctx }: PluginComponentProps): ReactNode {
    const [audioOnly, setAudioOnly] = useState(defaultAudioOnly);
    const [busy, setBusy] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const { recording } = ctx.state;
    const isActive =
      recording.status === 'recording' ||
      recording.status === 'starting' ||
      recording.status === 'consent_pending';

    const handleToggle = async () => {
      setBusy(true);
      setErrorMsg(null);
      try {
        if (isActive) {
          await ctx.commands.stopRecording();
        } else {
          await ctx.commands.startRecording({
            audioOnly,
            requireConsent,
          });
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Recording command failed');
      } finally {
        setBusy(false);
      }
    };

    const consentEntries = recording.consent
      ? Object.entries(recording.consent.responses)
      : [];

    return (
      <View style={styles.panelContainer} testID="mobile-recording-panel">
        <View style={styles.statusCard}>
          <Text style={styles.statusLabel}>STATUS</Text>
          <Text style={styles.statusValue}>{recording.status.toUpperCase()}</Text>
          {recording.failReason ? (
            <Text style={styles.consentError}>{recording.failReason}</Text>
          ) : null}
        </View>

        {!isActive && (
          <Pressable
            onPress={() => setAudioOnly((v) => !v)}
            testID="mobile-recording-audio-only-toggle"
            style={styles.optionRow}
          >
            <Text style={styles.optionText}>Audio-only recording</Text>
            <Text style={styles.optionValue}>{audioOnly ? 'ON' : 'OFF'}</Text>
          </Pressable>
        )}

        {consentEntries.length > 0 && (
          <View style={styles.consentSummary}>
            <Text style={styles.statusLabel}>CONSENT RESPONSES</Text>
            {consentEntries.map(([peerId, decision]) => (
              <Text key={peerId} style={styles.consentSummaryRow}>
                {ctx.state.participants[peerId]?.displayName ?? peerId}: {decision}
              </Text>
            ))}
          </View>
        )}

        {errorMsg && (
          <View style={styles.errorBox} testID="mobile-recording-error">
            <Text style={styles.consentError}>{errorMsg}</Text>
          </View>
        )}

        <Pressable
          disabled={busy}
          onPress={() => {
            void handleToggle();
          }}
          testID="mobile-recording-action-btn"
          style={[styles.primaryBtn, isActive && styles.stopBtn]}
        >
          <Text style={styles.primaryBtnText}>
            {busy
              ? 'Please wait...'
              : isActive
                ? 'Stop Recording'
                : 'Start Recording'}
          </Text>
        </Pressable>
      </View>
    );
  }

  const canControlRecording = (ctx: {
    readonly state: { readonly me: { readonly permissions: readonly string[] } | null };
  }): boolean => Boolean(ctx.state.me?.permissions.includes('recording:control'));

  return {
    id: pluginId,
    panels: [
      {
        id: panelId,
        title: 'Recording',
        order: panelOrder,
        keepMounted: false,
        visible: canControlRecording,
        component: MobileRecordingPanel,
      },
    ],
    toolbar: [
      {
        id: 'recording-toggle',
        label: 'Recording',
        placement,
        order: toolbarOrder,
        visible: canControlRecording,
        active: (ctx) =>
          ctx.state.recording.status === 'recording' ||
          ctx.state.recording.status === 'consent_pending',
        badge: (ctx) => (ctx.state.recording.status === 'recording' ? 'REC' : null),
        onPress: async (ctx) => {
          const status = ctx.state.recording.status;
          if (status === 'recording' || status === 'starting' || status === 'consent_pending') {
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
          id: 'recording-consent-banner',
          order: 10,
          component: RecordingConsentBanner,
          visible: (ctx) =>
            ctx.state.recording.status === 'consent_pending' ||
            ctx.state.recording.status === 'recording',
        },
      ],
      'header.end': [
        {
          id: 'recording-header-badge',
          order: 5,
          component: RecordingHeaderBadge,
          visible: (ctx) =>
            ctx.state.recording.status === 'recording' ||
            ctx.state.recording.status === 'starting' ||
            ctx.state.recording.status === 'consent_pending',
        },
      ],
    },
  };
}

const styles = createStyleSheet({
  consentBanner: {
    backgroundColor: '#3b0764',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#a855f7',
    gap: 10,
  },
  consentCopy: {
    gap: 3,
  },
  consentTitle: {
    color: '#faf5ff',
    fontSize: 13,
    fontWeight: '700',
  },
  consentSubtitle: {
    color: '#e9d5ff',
    fontSize: 12,
  },
  consentError: {
    color: '#fecaca',
    fontSize: 12,
    marginTop: 4,
  },
  consentButtons: {
    flexDirection: 'row',
    gap: 8,
  },
  acceptBtn: {
    flex: 1,
    backgroundColor: '#16a34a',
    borderRadius: 8,
    paddingVertical: 8,
    alignItems: 'center',
  },
  acceptBtnText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '700',
  },
  declineBtn: {
    flex: 1,
    backgroundColor: '#991b1b',
    borderRadius: 8,
    paddingVertical: 8,
    alignItems: 'center',
  },
  declineBtnText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '700',
  },
  activeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: 'rgba(127, 29, 29, 0.85)',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  recDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#ef4444',
  },
  activeBannerText: {
    color: '#fee2e2',
    fontSize: 12,
    fontWeight: '600',
  },
  headerBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'rgba(127, 29, 29, 0.9)',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  headerBadgeText: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '700',
  },
  panelContainer: {
    gap: 12,
  },
  statusCard: {
    backgroundColor: '#1e293b',
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  statusLabel: {
    color: '#94a3b8',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.7,
  },
  statusValue: {
    color: '#f8fafc',
    fontSize: 15,
    fontWeight: '700',
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#1e293b',
    borderRadius: 10,
    padding: 12,
  },
  optionText: {
    color: '#f8fafc',
    fontSize: 14,
  },
  optionValue: {
    color: '#38bdf8',
    fontSize: 13,
    fontWeight: '700',
  },
  consentSummary: {
    backgroundColor: '#1e293b',
    borderRadius: 10,
    padding: 12,
    gap: 4,
  },
  consentSummaryRow: {
    color: '#e2e8f0',
    fontSize: 12,
  },
  errorBox: {
    backgroundColor: '#450a0a',
    borderRadius: 8,
    padding: 8,
  },
  primaryBtn: {
    backgroundColor: '#0284c7',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  stopBtn: {
    backgroundColor: '#dc2626',
  },
  primaryBtnText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
  },
});
