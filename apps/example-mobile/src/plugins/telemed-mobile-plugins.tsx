import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  MeetIcon,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  createThemedStyles,
  useChat,
  useMeetSelector,
  useMobileMeetTheme,
  type GuardResult,
  type MeetingPlugin,
  type MeetingPluginContext,
  type MobileTileSlotExtra,
  type PluginComponentProps,
} from '@scriptechn/meet-react-native';
import { Button, VitalsRow } from '../ui.js';
import {
  isVitalsSnapshot,
  type PatientVitalsSnapshot,
  type ScheduledVisitAppointment,
} from '../visits.js';

export type { PatientVitalsSnapshot } from '../visits.js';

// ============================================================================
// Doctor e-Prescription
// ============================================================================

export interface IssuedPrescriptionPayload {
  readonly prescriptionId: string;
  readonly medication: string;
  readonly dosage: string;
  readonly frequency: string;
  readonly durationDays: string;
  readonly pharmacyNote: string;
  readonly issuedBy: string;
  readonly issuedAt: number;
}

/** Prescriptions issued or received during a visit, shared by the Rx sheet and the summary. */
export interface PrescriptionLog {
  getSnapshot(): readonly IssuedPrescriptionPayload[];
  subscribe(listener: () => void): () => void;
  add(prescription: IssuedPrescriptionPayload): void;
  clear(): void;
}

export function createPrescriptionLog(): PrescriptionLog {
  let items: readonly IssuedPrescriptionPayload[] = [];
  const listeners = new Set<() => void>();
  const update = (next: readonly IssuedPrescriptionPayload[]) => {
    items = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => items,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    add(prescription) {
      if (items.some((item) => item.prescriptionId === prescription.prescriptionId)) return;
      update([...items, prescription]);
    },
    clear() {
      if (items.length > 0) update([]);
    },
  };
}

function isPrescription(value: unknown): value is IssuedPrescriptionPayload {
  if (typeof value !== 'object' || value === null) return false;
  const rx = value as Record<string, unknown>;
  return ['prescriptionId', 'medication', 'dosage', 'frequency', 'durationDays'].every(
    (key) => typeof rx[key] === 'string',
  );
}

export interface EPrescriptionPluginOptions {
  /** Optional host backend hook invoked when the doctor signs and sends a prescription. */
  readonly onPrescriptionIssued?: (rx: IssuedPrescriptionPayload) => void | Promise<void>;
  /** Share one log with `createVisitSummaryPlugin` to list prescriptions after the call. */
  readonly log?: PrescriptionLog;
}

interface RxDraft {
  readonly medication: string;
  readonly dosage: string;
  readonly frequency: string;
  readonly durationDays: string;
  readonly pharmacyNote: string;
}

const EMPTY_DRAFT: RxDraft = {
  medication: '',
  dosage: '',
  frequency: '',
  durationDays: '',
  pharmacyNote: '',
};

/** Frequently prescribed by this clinic. Picking one fills the form; nothing is sent. */
const FAVOURITES: readonly RxDraft[] = [
  {
    ...EMPTY_DRAFT,
    medication: 'Bisoprolol',
    dosage: '2.5 mg',
    frequency: 'Once daily, in the morning',
    durationDays: '30 days',
  },
  {
    ...EMPTY_DRAFT,
    medication: 'Atorvastatin',
    dosage: '20 mg',
    frequency: 'Once daily, in the evening',
    durationDays: '90 days',
  },
];

/**
 * Doctor-only e-Prescription bottom sheet plugin (`keepMounted: true`).
 *
 * Because the sheet stays mounted, a half-written prescription survives collapsing it to look at
 * the patient, or switching to Chat.
 *
 * Issuing one first calls `onPrescriptionIssued` (the system of record), then notifies the
 * patient over the session's encrypted plugin channel, which shows a toast in `floating`.
 */
export function createEPrescriptionMobilePlugin(
  options: EPrescriptionPluginOptions = {},
): MeetingPlugin {
  const log = options.log ?? createPrescriptionLog();

  function EPrescriptionSheet({ ctx }: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const { tokens } = useMobileMeetTheme();
    const [draft, setDraft] = useState<RxDraft>(EMPTY_DRAFT);
    const [submitting, setSubmitting] = useState(false);
    const [status, setStatus] = useState<{ text: string; failed: boolean } | null>(null);
    const issued = useSyncExternalStore(log.subscribe, log.getSnapshot, log.getSnapshot);

    const ready = Boolean(draft.medication.trim() && draft.dosage.trim() && draft.frequency.trim());

    const handleIssue = async () => {
      if (!ready || submitting) return;
      const payload: IssuedPrescriptionPayload = {
        prescriptionId: `rx_${Date.now().toString(36)}`,
        medication: draft.medication.trim(),
        dosage: draft.dosage.trim(),
        frequency: draft.frequency.trim(),
        durationDays: draft.durationDays.trim(),
        pharmacyNote: draft.pharmacyNote.trim(),
        issuedBy: ctx.state.me?.displayName ?? 'Clinician',
        issuedAt: Date.now(),
      };
      const name = `${payload.medication} ${payload.dosage}`;

      setSubmitting(true);
      setStatus(null);
      try {
        await options.onPrescriptionIssued?.(payload);
      } catch (err) {
        const reason = err instanceof Error ? ` ${err.message}` : '';
        setStatus({ text: `${name} was not issued. Try again.${reason}`, failed: true });
        setSubmitting(false);
        return;
      }

      // It is on record from here on, so clear the draft: a failed notification must not lead
      // to the same medication being issued twice.
      log.add(payload);
      setDraft(EMPTY_DRAFT);
      try {
        await ctx.messages.send('telemed.rx', 'prescription.issued', payload);
        setStatus({ text: `${name} sent to the patient.`, failed: false });
      } catch {
        setStatus({
          text: `${name} was issued, but the patient did not get the notification.`,
          failed: true,
        });
      } finally {
        setSubmitting(false);
      }
    };

    const field = (
      key: keyof RxDraft,
      label: string,
      placeholder: string,
      testID: string,
      multiline = false,
    ) => (
      <View style={styles.field}>
        <Text style={styles.fieldLabel}>{label}</Text>
        <TextInput
          value={draft[key]}
          onChangeText={(text) => setDraft((prev) => ({ ...prev, [key]: text }))}
          placeholder={placeholder}
          placeholderTextColor={tokens.colors.textMuted}
          accessibilityLabel={label}
          multiline={multiline}
          style={[styles.input, multiline && styles.inputMultiline]}
          testID={testID}
        />
      </View>
    );

    return (
      <ScrollView
        style={styles.fill}
        contentContainerStyle={styles.rxContent}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Often prescribed</Text>
          <View style={styles.favourites}>
            {FAVOURITES.map((favourite) => (
              <Pressable
                key={favourite.medication}
                onPress={() => setDraft(favourite)}
                style={({ pressed }) => [styles.favourite, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel={`Fill in ${favourite.medication} ${favourite.dosage}`}
                testID={`telemed-rx-favourite-${favourite.medication.toLowerCase()}`}
              >
                <MeetIcon name="plus" size={14} color={tokens.colors.accentText} />
                <Text style={styles.favouriteText}>
                  {favourite.medication} {favourite.dosage}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>

        {field('medication', 'Medication', 'Name', 'telemed-rx-medication')}
        <View style={styles.fieldRow}>
          {field('dosage', 'Dosage', '500 mg', 'telemed-rx-dosage')}
          {field('durationDays', 'Duration', '7 days', 'telemed-rx-duration')}
        </View>
        {field('frequency', 'Instructions', 'One capsule every 8 hours', 'telemed-rx-frequency')}
        {field('pharmacyNote', 'Note to pharmacist', 'Optional', 'telemed-rx-notes', true)}

        {status && (
          <View
            style={[styles.status, status.failed && styles.statusFailed]}
            accessibilityLiveRegion="polite"
            testID="telemed-rx-status"
          >
            <Text style={[styles.statusText, status.failed && styles.statusTextFailed]}>
              {status.text}
            </Text>
          </View>
        )}

        <Button
          label={submitting ? 'Signing…' : 'Sign and send'}
          disabled={submitting || !ready}
          onPress={() => void handleIssue()}
          testID="telemed-rx-issue-btn"
        />

        {issued.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Issued in this visit</Text>
            <PrescriptionList items={issued} />
          </View>
        )}
      </ScrollView>
    );
  }

  function PatientRxReceivedToast({ ctx }: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const { tokens } = useMobileMeetTheme();
    const [latest, setLatest] = useState<IssuedPrescriptionPayload | null>(null);

    useEffect(
      () =>
        ctx.messages.on('telemed.rx', 'prescription.issued', (event) => {
          // Anyone with `plugin:message` can send on this channel, so check who it came from.
          const sender = ctx.state.participants[event.senderPeerId];
          if (sender?.role !== 'doctor' || !isPrescription(event.payload)) return;
          log.add(event.payload);
          if (event.senderPeerId !== ctx.state.me?.peerId) setLatest(event.payload);
        }),
      [ctx],
    );

    if (!latest) return null;
    return (
      <View
        style={styles.toast}
        accessibilityLiveRegion="polite"
        testID="telemed-rx-received-toast"
      >
        <MeetIcon name="file" size={22} color={tokens.colors.accentText} />
        <View style={styles.grow}>
          <Text style={styles.toastTitle}>New prescription</Text>
          <Text style={styles.toastText}>
            {latest.medication} {latest.dosage}. {latest.frequency}
          </Text>
        </View>
        <Pressable
          onPress={() => setLatest(null)}
          style={({ pressed }) => [styles.toastDismiss, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Dismiss"
          hitSlop={8}
          testID="telemed-rx-toast-dismiss"
        >
          <MeetIcon name="close" size={16} color={tokens.colors.controlIcon} />
        </Pressable>
      </View>
    );
  }

  return {
    id: 'telemed.mobile.eprescription',
    panels: [
      {
        id: 'telemed-rx',
        title: 'e-Prescription',
        icon: 'file',
        order: 5,
        keepMounted: true, // Preserves draft prescription across sheet collapse!
        visible: (ctx) => ctx.state.me?.role === 'doctor',
        component: EPrescriptionSheet,
      },
    ],
    toolbar: [
      {
        id: 'telemed-rx-btn',
        label: 'Prescribe',
        icon: 'file',
        placement: 'primary',
        order: 5,
        visible: (ctx) => ctx.state.me?.role === 'doctor',
        active: (ctx) => ctx.commands.activePanelId === 'telemed-rx',
        onPress: (ctx) => ctx.commands.togglePanel('telemed-rx'),
      },
    ],
    slots: {
      floating: [{ id: 'patient-rx-toast', order: 1, component: PatientRxReceivedToast }],
    },
  };
}

function PrescriptionList({
  items,
}: {
  readonly items: readonly IssuedPrescriptionPayload[];
}): ReactNode {
  const styles = useStyles();
  return (
    <View style={styles.group}>
      {items.map((item, index) => (
        <View
          key={item.prescriptionId}
          style={[styles.groupRow, index > 0 && styles.groupDivider]}
        >
          <Text style={styles.rowTitle}>
            {item.medication} {item.dosage}
          </Text>
          <Text style={styles.rowDetail}>
            {[item.frequency, item.durationDays].filter(Boolean).join(', ')}
          </Text>
        </View>
      ))}
    </View>
  );
}

// ============================================================================
// Patient vitals badge
// ============================================================================

const countPatients = (state: MeetingPluginContext['state']): number =>
  Object.values(state.participants).filter((peer) => peer.role === 'patient').length;

/**
 * Shows the patient's vitals (heart rate, blood pressure, SpO₂, temperature) in the `tile.badge`
 * slot of the patient's tile, for the clinician. Inside the small self-view it collapses to the
 * heart rate.
 */
export function createPatientVitalsBadgePlugin(options?: {
  readonly defaultVitals?: PatientVitalsSnapshot;
  readonly visibleToPatient?: boolean;
}): MeetingPlugin {
  function PatientVitalsTileBadge({ ctx, extra }: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const patientCount = useMeetSelector(countPatients);
    const tile = extra as MobileTileSlotExtra | undefined;
    const peer = tile?.peer;
    if (!peer || peer.role !== 'patient' || tile.isScreenShare) return null;

    // Appointment vitals carry no participant id. With two patients in the call they could end
    // up on the wrong person, so only the participant's own metadata is trusted then.
    const vitals = [
      peer.publicMetadata?.vitals,
      ...(patientCount === 1 ? [ctx.metadata.patientVitals, options?.defaultVitals] : []),
    ].find(isVitalsSnapshot);
    if (!vitals) return null;

    const compact = tile.variant === 'floating';
    return (
      <View
        style={styles.vitalsBadge}
        testID={`telemed-vitals-badge-${peer.peerId}`}
        accessible
        accessibilityLabel={`Heart rate ${vitals.heartRateBpm}, blood pressure ${vitals.bloodPressure}, oxygen ${vitals.spo2Percent} percent, temperature ${vitals.temperatureC.toFixed(1)} degrees`}
      >
        <Text style={styles.vitalsMain}>
          {compact
            ? `${vitals.heartRateBpm} bpm`
            : `${vitals.heartRateBpm} bpm   ${vitals.bloodPressure}`}
        </Text>
        {!compact && (
          <Text style={styles.vitalsMore}>
            {`SpO₂ ${vitals.spo2Percent}%   ${vitals.temperatureC.toFixed(1)} °C`}
          </Text>
        )}
      </View>
    );
  }

  return {
    id: 'telemed.mobile.vitals',
    slots: {
      'tile.badge': [
        {
          id: 'patient-vitals-badge',
          order: 1,
          visible: (ctx) =>
            options?.visibleToPatient === true || ctx.state.me?.role === 'doctor',
          component: PatientVitalsTileBadge,
        },
      ],
    },
  };
}

// ============================================================================
// Pre-join informed consent
// ============================================================================

export interface TelemedConsentGuardController {
  isConsentAccepted(): boolean;
  setConsentAccepted(accepted: boolean): void;
  subscribe(listener: () => void): () => void;
}

export function createTelemedConsentController(
  initialAccepted = false,
): TelemedConsentGuardController {
  let accepted = initialAccepted;
  const listeners = new Set<() => void>();

  return {
    isConsentAccepted: () => accepted,
    setConsentAccepted(next: boolean) {
      if (accepted === next) return;
      accepted = next;
      for (const l of listeners) l();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Pre-Join Telehealth Informed Consent plugin.
 *
 * - Renders a consent checkbox in the `prejoin.content` slot.
 * - `guards.beforeJoin` blocks joining until the participant accepts.
 * - `guards.beforeRecordingStart` applies the same check before a clinical recording.
 */
export function createTelemedConsentGuardPlugin(
  controller: TelemedConsentGuardController = createTelemedConsentController(false),
): MeetingPlugin {
  function PreJoinConsentCard(_props: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const { tokens } = useMobileMeetTheme();
    const accepted = useSyncExternalStore(
      controller.subscribe,
      controller.isConsentAccepted,
      controller.isConsentAccepted,
    );

    return (
      <Pressable
        onPress={() => controller.setConsentAccepted(!accepted)}
        style={[styles.consent, accepted && styles.consentAccepted]}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: accepted }}
        testID="telemed-prejoin-consent-checkbox"
      >
        <View style={[styles.checkbox, accepted && styles.checkboxChecked]}>
          {accepted && <MeetIcon name="check" size={16} color={tokens.colors.onAccent} />}
        </View>
        <View style={styles.grow}>
          <Text style={styles.consentTitle}>I agree to a telehealth visit</Text>
          <Text style={styles.consentText}>
            My visit takes place over live video, with the same privacy rules as a clinic visit. I
            can decline recording at any time.
          </Text>
        </View>
      </Pressable>
    );
  }

  const requireConsent = (reason: string) => async (): Promise<GuardResult> =>
    controller.isConsentAccepted() ? { allow: true } : { allow: false, reason };

  return {
    id: 'telemed.mobile.consent',
    slots: {
      'prejoin.content': [
        { id: 'telehealth-consent-form', order: 1, component: PreJoinConsentCard },
      ],
    },
    guards: {
      beforeJoin: requireConsent('Please accept the telehealth consent before joining.'),
      beforeRecordingStart: requireConsent(
        'Accept the telehealth consent before starting a recording.',
      ),
    },
  };
}

// ============================================================================
// Post-call visit summary
// ============================================================================

/** Summary preview in the `postcall` slot: prescriptions, shared files and vitals on file. */
export function createVisitSummaryPlugin(options: {
  readonly appointment: ScheduledVisitAppointment;
  readonly log: PrescriptionLog;
}): MeetingPlugin {
  const { appointment, log } = options;

  function VisitSummary(_props: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const { messages } = useChat();
    const prescriptions = useSyncExternalStore(log.subscribe, log.getSnapshot, log.getSnapshot);
    const files = messages.flatMap((message) => message.attachments);

    return (
      <View style={styles.summary} testID="telemed-visit-summary">
        <Text style={styles.summaryPeople}>
          {appointment.patientName} with {appointment.clinicianName}
        </Text>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Prescriptions</Text>
          {prescriptions.length > 0 ? (
            <PrescriptionList items={prescriptions} />
          ) : (
            <Text style={styles.rowDetail}>None issued in this visit</Text>
          )}
        </View>

        {files.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Shared files</Text>
            <View style={styles.group}>
              {files.map((file, index) => (
                <View
                  key={file.fileId}
                  style={[styles.groupRow, index > 0 && styles.groupDivider]}
                >
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {file.fileName}
                  </Text>
                </View>
              ))}
            </View>
          </View>
        )}

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Vitals on file</Text>
          <VitalsRow vitals={appointment.patientVitals} />
        </View>
      </View>
    );
  }

  return {
    id: 'telemed.mobile.summary',
    slots: {
      postcall: [
        {
          id: 'visit-summary',
          order: 1,
          // A visit that never connected has nothing to summarise.
          visible: (ctx) => ctx.state.error === null && ctx.state.me !== null,
          component: VisitSummary,
        },
      ],
    },
  };
}

const useStyles = createThemedStyles(({ colors, radii, typography, shadows }) => ({
  fill: { flex: 1 },
  grow: { flex: 1, gap: 2 },
  pressed: { opacity: 0.7 },

  section: { gap: 8 },
  sectionTitle: { ...typography.label, color: colors.textMuted },
  group: { borderRadius: radii.medium, backgroundColor: colors.surfaceMuted },
  groupRow: { paddingHorizontal: 16, paddingVertical: 12, gap: 2 },
  groupDivider: { borderTopWidth: 1, borderTopColor: colors.hairline },
  rowTitle: { ...typography.headline, color: colors.text },
  rowDetail: { ...typography.footnote, color: colors.textMuted },

  rxContent: { gap: 16, paddingBottom: 24 },
  favourites: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  favourite: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: radii.small,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  favouriteText: { ...typography.label, color: colors.text },
  fieldRow: { flexDirection: 'row', gap: 12 },
  field: { flexGrow: 1, flexShrink: 1, gap: 6 },
  fieldLabel: { ...typography.label, color: colors.text },
  input: {
    ...typography.body,
    // A fixed line height misaligns single-line text on iOS.
    lineHeight: undefined,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radii.medium,
    color: colors.text,
    backgroundColor: colors.surfaceMuted,
  },
  inputMultiline: { minHeight: 76, textAlignVertical: 'top' },
  status: { padding: 14, borderRadius: radii.medium, backgroundColor: colors.successSoft },
  statusFailed: { backgroundColor: colors.dangerSoft },
  statusText: { ...typography.label, color: colors.successText },
  statusTextFailed: { color: colors.dangerText },

  toast: {
    ...shadows.floating,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: radii.large,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
  },
  toastTitle: { ...typography.headline, color: colors.text },
  toastText: { ...typography.footnote, color: colors.textMuted },
  toastDismiss: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.control,
  },

  vitalsBadge: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radii.small,
    backgroundColor: colors.mediaGlass,
  },
  vitalsMain: {
    ...typography.label,
    color: colors.mediaText,
    fontVariant: ['tabular-nums'],
  },
  vitalsMore: {
    ...typography.caption,
    color: colors.mediaText,
    fontVariant: ['tabular-nums'],
  },

  consent: {
    flexDirection: 'row',
    gap: 14,
    padding: 16,
    borderRadius: radii.large,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
  },
  consentAccepted: { borderColor: colors.accent },
  checkbox: {
    width: 26,
    height: 26,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: colors.textMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxChecked: { borderColor: colors.accentStrong, backgroundColor: colors.accentStrong },
  consentTitle: { ...typography.headline, color: colors.text },
  consentText: { ...typography.footnote, color: colors.textMuted },

  summary: {
    gap: 18,
    padding: 18,
    borderRadius: radii.large,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
  },
  summaryPeople: { ...typography.headline, color: colors.text },
}));
