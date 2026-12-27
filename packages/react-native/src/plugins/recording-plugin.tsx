import { useEffect, useState, type ReactNode } from 'react';
import {
  useParticipants,
  useRecording,
  type MeetingPlugin,
  type PanelDef,
  type PluginComponentProps,
  type ToolbarItemDef,
  type ToolbarPlacement,
} from '@scriptechn/meet-react-core';
import { RecordingPill } from '../components/MeetingChrome.js';
import type { LocalizedByLabel } from '../components/MobilePanelSheet.js';
import { MeetIcon } from '../icons.js';
import { Pressable, Text, View } from '../rn-primitives.js';
import { DEFAULT_MOBILE_MEET_LABELS, createThemedStyles, useMobileMeetTheme } from '../theme.js';
import { ActionButton, Notice, useAsyncAction } from '../ui.js';

const ACTIVE_NOTICE_MS = 8_000;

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
 * - Announces the start of a recording, then keeps a pulsing `REC` pill in `header.end`
 *   for as long as it runs.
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
    const styles = useStyles();
    const { tokens, labels } = useMobileMeetTheme();
    const { pending, error, run } = useAsyncAction();
    const { recording } = useRecording();
    const { me } = useParticipants();
    if (!recording.consent) return null;

    const { recordingId, responses } = recording.consent;
    const decision = me ? responses[me.peerId] : undefined;
    const respond = (next: 'accepted' | 'declined') =>
      run(next, labels.recordingConsentFailed, () =>
        ctx.commands.respondRecordingConsent(recordingId, next),
      );

    return (
      <View
        style={styles.consent}
        testID="mobile-recording-consent-banner"
        accessibilityLiveRegion="assertive"
      >
        <View style={styles.consentRow}>
          <View style={styles.consentGlyph}>
            <MeetIcon name="record" size={20} color={tokens.colors.dangerText} />
          </View>
          <View style={styles.grow}>
            <Text style={styles.consentTitle}>{labels.recordingConsentTitle}</Text>
            <Text style={styles.consentText}>
              {decision === 'accepted'
                ? labels.recordingConsentAccepted
                : decision === 'declined'
                  ? labels.recordingConsentDeclined
                  : labels.recordingConsentMessage}
            </Text>
          </View>
        </View>
        {error && <Notice tone="danger">{error}</Notice>}
        {!decision && (
          <View style={styles.consentRow}>
            {/* Equal size and prominence: consent must not be steered towards Accept. */}
            <ActionButton
              compact
              grow
              tone="secondary"
              label={pending === 'declined' ? labels.saving : labels.decline}
              disabled={pending !== null}
              onPress={() => void respond('declined')}
              testID="mobile-recording-consent-decline"
            />
            <ActionButton
              compact
              grow
              tone="secondary"
              label={pending === 'accepted' ? labels.saving : labels.accept}
              disabled={pending !== null}
              onPress={() => void respond('accepted')}
              testID="mobile-recording-consent-accept"
            />
          </View>
        )}
      </View>
    );
  }

  /** Announces the recording, then gives the stage back. The header pill stays throughout. */
  function RecordingActiveNotice(): ReactNode {
    const { labels } = useMobileMeetTheme();
    const [shown, setShown] = useState(true);
    useEffect(() => {
      const timer = setTimeout(() => setShown(false), ACTIVE_NOTICE_MS);
      return () => clearTimeout(timer);
    }, []);
    if (!shown) return null;
    return (
      <Notice tone="danger" testID="mobile-recording-active-banner">
        {labels.recordingActiveNotice}
      </Notice>
    );
  }

  function RecordingHeaderBadge(): ReactNode {
    const { recording } = useRecording();
    return (
      <RecordingPill
        pending={recording.status === 'consent_pending'}
        testID="mobile-recording-header-badge"
      />
    );
  }

  function MobileRecordingPanel({ ctx }: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const { tokens, labels } = useMobileMeetTheme();
    const [audioOnly, setAudioOnly] = useState(defaultAudioOnly);
    const { pending, error, run } = useAsyncAction();

    const { recording } = useRecording();
    const { participantsMap } = useParticipants();
    const isActive =
      recording.status === 'recording' ||
      recording.status === 'starting' ||
      recording.status === 'consent_pending';
    // Nobody can stop a recording the server started, so there is nothing to press
    const cannotStop =
      recording.automatic === true && (isActive || recording.status === 'stopping');

    const handleToggle = () =>
      run('toggle', labels.recordingFailed, () =>
        isActive
          ? ctx.commands.stopRecording()
          : ctx.commands.startRecording({ audioOnly, requireConsent }),
      );

    const consentEntries = Object.entries(recording.consent?.responses ?? {});

    return (
      <View style={styles.panel} testID="mobile-recording-panel">
        <View style={styles.group}>
          <View style={styles.groupRow}>
            <Text style={styles.rowLabel}>{labels.recordingStatusLabel}</Text>
            <Text style={styles.rowValue}>{labels.recordingStatus(recording.status)}</Text>
          </View>
        </View>

        {!isActive && (
          <View style={styles.section} testID="mobile-recording-mode-selector">
            <Text style={styles.sectionTitle}>{labels.recordingModeLabel}</Text>
            <View style={styles.group}>
              <Pressable
                onPress={() => setAudioOnly(false)}
                testID="mobile-recording-mode-video-audio"
                accessibilityRole="radio"
                accessibilityLabel={labels.recordingModeVideoAudio}
                accessibilityState={{ selected: !audioOnly }}
                style={({ pressed }) => [styles.groupRow, pressed && styles.rowPressed]}
              >
                <View style={styles.modeOption}>
                  <MeetIcon
                    name="camera"
                    size={18}
                    color={!audioOnly ? tokens.colors.accentText : tokens.colors.textMuted}
                  />
                  <Text style={styles.rowLabel}>{labels.recordingModeVideoAudio}</Text>
                </View>
                {!audioOnly && <MeetIcon name="check" size={18} color={tokens.colors.accent} />}
              </Pressable>
              <Pressable
                onPress={() => setAudioOnly(true)}
                testID="mobile-recording-mode-audio-only"
                accessibilityRole="radio"
                accessibilityLabel={labels.recordingModeAudioOnly}
                accessibilityState={{ selected: audioOnly }}
                style={({ pressed }) => [
                  styles.groupRow,
                  styles.groupDivider,
                  pressed && styles.rowPressed,
                ]}
              >
                <View style={styles.modeOption}>
                  <MeetIcon
                    name="mic"
                    size={18}
                    color={audioOnly ? tokens.colors.accentText : tokens.colors.textMuted}
                  />
                  <Text style={styles.rowLabel}>{labels.recordingModeAudioOnly}</Text>
                </View>
                {audioOnly && <MeetIcon name="check" size={18} color={tokens.colors.accent} />}
              </Pressable>
            </View>
          </View>
        )}

        {consentEntries.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{labels.recordingConsentResponses}</Text>
            <View style={styles.group}>
              {consentEntries.map(([peerId, decision], index) => (
                <View key={peerId} style={[styles.groupRow, index > 0 && styles.groupDivider]}>
                  <Text style={styles.rowLabel}>
                    {participantsMap[peerId]?.displayName ?? peerId}
                  </Text>
                  <Text style={styles.rowValue}>{labels.consentDecision(decision)}</Text>
                </View>
              ))}
            </View>
          </View>
        )}

        {(error || recording.failReason) && (
          <Notice tone="danger" testID="mobile-recording-error">
            {error ?? labels.recordingFailed}
          </Notice>
        )}

        {!cannotStop && (
          <ActionButton
            tone={isActive ? 'danger' : 'primary'}
            busy={pending !== null}
            label={
              pending
                ? labels.pleaseWait
                : isActive
                  ? labels.stopRecording
                  : labels.startRecording
            }
            onPress={() => void handleToggle()}
            testID="mobile-recording-action-btn"
          />
        )}
      </View>
    );
  }

  const canControlRecording = (ctx: {
    readonly state: { readonly me: { readonly permissions: readonly string[] } | null };
  }): boolean => Boolean(ctx.state.me?.permissions.includes('recording:control'));

  const panel: PanelDef & LocalizedByLabel = {
    id: panelId,
    title: DEFAULT_MOBILE_MEET_LABELS.recordingTitle,
    labelKey: 'recordingTitle',
    icon: 'record',
    order: panelOrder,
    keepMounted: false,
    visible: canControlRecording,
    component: MobileRecordingPanel,
  };
  const toolbarItem: ToolbarItemDef & LocalizedByLabel = {
    id: 'recording-toggle',
    label: DEFAULT_MOBILE_MEET_LABELS.recordingTitle,
    labelKey: 'recordingTitle',
    icon: 'record',
    placement,
    order: toolbarOrder,
    visible: canControlRecording,
    active: (ctx) =>
      ctx.state.recording.status === 'recording' ||
      ctx.state.recording.status === 'consent_pending',
    badge: (ctx) => ctx.state.recording.status === 'recording',
    // Opens the panel rather than starting immediately: a guard rejection or a server error
    // needs somewhere to appear, and one stray tap must not start recording a call.
    onPress: (ctx) => ctx.commands.openPanel(panelId),
  };

  return {
    id: pluginId,
    panels: [panel],
    toolbar: [toolbarItem],
    slots: {
      'banner.top': [
        {
          id: 'recording-consent-banner',
          order: 10,
          component: RecordingConsentBanner,
          visible: (ctx) => ctx.state.recording.status === 'consent_pending',
        },
        {
          id: 'recording-active-notice',
          order: 10,
          component: RecordingActiveNotice,
          visible: (ctx) => ctx.state.recording.status === 'recording',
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

const useStyles = createThemedStyles(({ colors, radii, typography, shadows }) => ({
  grow: { flex: 1, gap: 2 },
  consent: {
    ...shadows.floating,
    padding: 16,
    gap: 14,
    borderRadius: radii.large,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
  },
  consentRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  consentGlyph: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.dangerSoft,
  },
  consentTitle: { ...typography.headline, color: colors.text },
  consentText: { ...typography.footnote, color: colors.textMuted },

  panel: { gap: 18 },
  section: { gap: 8 },
  sectionTitle: { ...typography.label, color: colors.textMuted },
  group: { borderRadius: radii.medium, backgroundColor: colors.surfaceMuted },
  groupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    minHeight: 54,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  groupDivider: { borderTopWidth: 1, borderTopColor: colors.hairline },
  rowPressed: { opacity: 0.72 },
  modeOption: { flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 },
  rowLabel: { ...typography.body, color: colors.text, flexShrink: 1 },
  rowValue: { ...typography.label, color: colors.textMuted },
}));
