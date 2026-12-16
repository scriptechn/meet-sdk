import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  ActivityIndicator,
  MeetIcon,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  createThemedStyles,
  openExternalUrl,
  useChat,
  useMeetSelector,
  useMobileMeetTheme,
  useRNPrimitives,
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

export type VisitSummaryStatus =
  | 'idle'
  | 'recording'
  | 'composing'
  | 'transcribing'
  | 'ready'
  | 'failed';

export interface VisitSoapNote {
  readonly subjective: string;
  readonly objective: string;
  readonly assessment: string;
  readonly plan: string;
  readonly provider?: string;
  readonly generatedAt?: number;
}

export interface VisitTranscriptLine {
  readonly id: string;
  readonly speaker: string;
  readonly role?: string;
  readonly text: string;
}

export interface VisitRecordingItem {
  readonly id: string;
  readonly label: string;
  readonly fileName: string;
  readonly kind: 'video' | 'audio' | 'file';
  readonly mimeType?: string;
  readonly durationMs?: number;
  readonly size?: number;
  readonly url: string | null;
  readonly audioUrl?: string | null;
  readonly status?: string;
}

export interface LiveVisitSummarySnapshot {
  readonly status: VisitSummaryStatus;
  readonly soap: VisitSoapNote | null;
  readonly transcriptLines: readonly VisitTranscriptLine[];
  readonly recordings: readonly VisitRecordingItem[];
  readonly recordingUrl: string | null;
  readonly errorMessage: string | null;
}

const DEFAULT_SUMMARY_POLL_MS = 3_000;
const DEFAULT_SUMMARY_MAX_POLL_MS = 60_000;

const PROCESSING_STATUSES: ReadonlySet<VisitSummaryStatus> = new Set([
  'recording',
  'composing',
  'transcribing',
]);

const KNOWN_SUMMARY_STATUSES: ReadonlySet<string> = new Set<VisitSummaryStatus>([
  'idle',
  'recording',
  'composing',
  'transcribing',
  'ready',
  'failed',
]);

const SOAP_SECTIONS: readonly (readonly [label: string, key: keyof Pick<VisitSoapNote, 'subjective' | 'objective' | 'assessment' | 'plan'>])[] = [
  ['Subjective', 'subjective'],
  ['Objective', 'objective'],
  ['Assessment', 'assessment'],
  ['Plan', 'plan'],
];

/** Strictly permits `https://` URLs before invoking `Linking.openURL`. */
export function isSafeHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validates that a recording URL is safe to open on mobile: allows `https:`, relative
 * `/api/...` resolved against a safe `apiBaseUrl`, and local dev `http://localhost` / `127.0.0.1`.
 */
export function resolveSafeRecordingUrl(
  rawUrl: string | null | undefined,
  apiBaseUrl: string,
): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const candidate = trimmed.startsWith('/api/')
    ? `${apiBaseUrl.trim().replace(/\/+$/, '')}${trimmed}`
    : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:') return parsed.toString();
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function formatRecordingDuration(durationMs: number | undefined): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  const totalSeconds = Math.floor(durationMs / 1000);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatRecordingSize(bytes: number | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function detectRecordingKind(
  kindRaw: string | null,
  mimeType: string | null,
  fileName: string,
): 'video' | 'audio' | 'file' {
  const mime = (mimeType ?? '').toLowerCase();
  const lower = fileName.toLowerCase();
  if (
    mime.startsWith('video/') ||
    /\.(mp4|webm|mkv|mov)$/.test(lower) ||
    kindRaw === 'video' ||
    kindRaw === 'composite'
  ) {
    return 'video';
  }
  if (
    mime.startsWith('audio/') ||
    /\.(m4a|mp3|wav|ogg|opus|aac|flac)$/.test(lower) ||
    kindRaw === 'audio'
  ) {
    return 'audio';
  }
  return 'file';
}

function extractRecordings(rawList: unknown): readonly VisitRecordingItem[] {
  if (!Array.isArray(rawList)) return [];
  const items: VisitRecordingItem[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const rec = asRecord(rawList[i]);
    if (!rec) continue;
    const url = firstString(rec.url, rec.downloadUrl, rec.compositeUrl, rec.audioUrl);
    const audioUrl = firstString(rec.audioUrl);
    const key = firstString(rec.key, rec.compositeKey, rec.mixedAudioKey, rec.audioKey);
    const keyLeaf = key ? key.split('/').pop() ?? null : null;
    const fileName =
      firstString(rec.fileName, rec.name, keyLeaf) ?? `recording-${i + 1}`;
    const mimeType = firstString(rec.mimeType, rec.contentType);
    const kind = detectRecordingKind(firstString(rec.kind), mimeType, fileName);
    const label =
      firstString(rec.label) ??
      (kind === 'video'
        ? 'Consultation Video Recording'
        : kind === 'audio'
          ? 'Consultation Audio Recording'
          : fileName);
    const id = firstString(rec.id, rec.recordingId, key) ?? `rec-${i}`;
    const durationMs =
      typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs)
        ? rec.durationMs
        : undefined;
    const rawSize = typeof rec.size === 'number' ? rec.size : rec.sizeBytes;
    const size = typeof rawSize === 'number' && Number.isFinite(rawSize) ? rawSize : undefined;
    const status = firstString(rec.status) ?? undefined;

    items.push({
      id,
      label,
      fileName,
      kind,
      ...(mimeType ? { mimeType } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(size !== undefined ? { size } : {}),
      url,
      ...(audioUrl ? { audioUrl } : {}),
      ...(status ? { status } : {}),
    });
  }
  return items;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function firstString(...values: readonly unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function extractSoapNote(value: unknown): VisitSoapNote | null {
  const obj = asRecord(value);
  if (!obj) return null;
  const subjective = firstString(obj.subjective);
  const objective = firstString(obj.objective);
  const assessment = firstString(obj.assessment);
  const plan = firstString(obj.plan);
  if (!subjective && !objective && !assessment && !plan) return null;
  return {
    subjective: subjective ?? '',
    objective: objective ?? '',
    assessment: assessment ?? '',
    plan: plan ?? '',
    ...(typeof obj.provider === 'string' ? { provider: obj.provider } : {}),
    ...(typeof obj.generatedAt === 'number' ? { generatedAt: obj.generatedAt } : {}),
  };
}

function extractTranscriptLines(
  rawSegments: unknown,
  fullText: string | null,
): readonly VisitTranscriptLine[] {
  if (Array.isArray(rawSegments)) {
    const lines: VisitTranscriptLine[] = [];
    for (let i = 0; i < rawSegments.length; i += 1) {
      const seg = asRecord(rawSegments[i]);
      const text = firstString(seg?.text);
      if (!seg || !text) continue;
      const role = typeof seg.role === 'string' ? seg.role : undefined;
      const speaker =
        firstString(seg.displayName, seg.speaker) ??
        (role === 'doctor' ? 'Doctor' : role === 'patient' ? 'Patient' : 'Speaker');
      lines.push({
        id: firstString(seg.id) ?? `seg-${i}`,
        speaker,
        ...(role ? { role } : {}),
        text,
      });
    }
    if (lines.length > 0) return lines;
  }

  if (!fullText) return [];
  return fullText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const colonIdx = line.indexOf(':');
      if (colonIdx > 0 && colonIdx < 48) {
        const speaker = line.slice(0, colonIdx).trim();
        const text = line.slice(colonIdx + 1).trim();
        if (speaker && text) {
          const lower = speaker.toLowerCase();
          const role =
            lower.startsWith('dr.') || lower.includes('doctor') || lower.includes('clinician')
              ? 'doctor'
              : undefined;
          return { id: `line-${index}`, speaker, ...(role ? { role } : {}), text };
        }
      }
      return { id: `line-${index}`, speaker: 'Transcript', text: line };
    });
}

export function parseVisitSummaryResponse(raw: unknown): LiveVisitSummarySnapshot {
  const root = asRecord(raw);
  const summaryObj = asRecord(root?.summary);
  const transcriptObj = asRecord(root?.transcript);
  const recordingObj = asRecord(root?.recording);
  const artifactObj = asRecord(root?.artifact);
  const soap = extractSoapNote(summaryObj) ?? extractSoapNote(root);

  const rawStatus = firstString(root?.status, summaryObj?.status);
  const status: VisitSummaryStatus =
    rawStatus && KNOWN_SUMMARY_STATUSES.has(rawStatus)
      ? (rawStatus as VisitSummaryStatus)
      : soap
        ? 'ready'
        : 'idle';

  const fullText = firstString(
    summaryObj?.transcriptFullText,
    transcriptObj?.fullText,
    root?.transcriptFullText,
  );
  const rawSegments =
    transcriptObj?.segments ??
    root?.segments ??
    summaryObj?.segments ??
    asRecord(summaryObj?.transcript)?.segments;
  const transcriptLines = extractTranscriptLines(rawSegments, fullText);

  const recordings = extractRecordings(root?.recordings ?? summaryObj?.recordings);

  const recordingUrl = firstString(
    root?.recordingUrl,
    recordingObj?.downloadUrl,
    recordingObj?.url,
    recordingObj?.artifactUrl,
    root?.artifactUrl,
    artifactObj?.downloadUrl,
    artifactObj?.url,
    summaryObj?.recordingUrl,
    summaryObj?.recordingDownloadUrl,
    summaryObj?.artifactUrl,
    recordings[0]?.url,
  );

  const errorMessage = firstString(
    root?.error,
    root?.errorMessage,
    root?.failReason,
    summaryObj?.error,
  );

  return {
    status,
    soap,
    transcriptLines,
    recordings,
    recordingUrl,
    errorMessage,
  };
}

function describeProcessingStatus(status: VisitSummaryStatus | null): string {
  switch (status) {
    case 'recording':
      return 'Finalizing visit recording…';
    case 'composing':
      return 'Composing recording & drafting clinical summary…';
    case 'transcribing':
    default:
      return 'Transcribing & drafting clinical summary…';
  }
}

/**
 * Post-call summary in the `postcall` slot.
 *
 * When `ctx.metadata.apiBaseUrl` is configured, polls `GET /api/visits/:visitId/summary`
 * (authenticated via `Bearer ${authToken}`) every 3s while processing (up to 60s) and renders:
 * - Live processing status
 * - Structured SOAP note (Subjective, Objective, Assessment, Plan)
 * - Collapsible Doctor / Patient transcript
 * - HTTPS-guarded "Open Recording" action when an artifact URL is available
 *
 * When `apiBaseUrl` is omitted, cleanly renders the local offline summary.
 */
export function createVisitSummaryPlugin(options: {
  readonly appointment: ScheduledVisitAppointment;
  readonly log: PrescriptionLog;
  readonly pollIntervalMs?: number;
  readonly maxPollMs?: number;
}): MeetingPlugin {
  const { appointment, log } = options;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_SUMMARY_POLL_MS;
  const maxPollMs = options.maxPollMs ?? DEFAULT_SUMMARY_MAX_POLL_MS;

  function VisitSummary({ ctx }: PluginComponentProps): ReactNode {
    const styles = useStyles();
    const { tokens } = useMobileMeetTheme();
    const primitives = useRNPrimitives();
    const { messages } = useChat();
    const prescriptions = useSyncExternalStore(log.subscribe, log.getSnapshot, log.getSnapshot);
    const files = messages.flatMap((message) => message.attachments);

    const apiBaseUrl =
      typeof ctx.metadata.apiBaseUrl === 'string'
        ? ctx.metadata.apiBaseUrl.trim().replace(/\/+$/, '')
        : '';
    const visitId =
      typeof ctx.metadata.visitId === 'string' && ctx.metadata.visitId.trim()
        ? ctx.metadata.visitId.trim()
        : appointment.visitId;
    const authToken =
      typeof ctx.metadata.authToken === 'string' && ctx.metadata.authToken.trim()
        ? ctx.metadata.authToken.trim()
        : undefined;

    const [liveData, setLiveData] = useState<LiveVisitSummarySnapshot | null>(null);
    const [loading, setLoading] = useState<boolean>(Boolean(apiBaseUrl));
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [pollTimedOut, setPollTimedOut] = useState(false);
    const [pollCycle, setPollCycle] = useState(0);
    const [transcriptOpen, setTranscriptOpen] = useState(false);
    const [openingRecordingId, setOpeningRecordingId] = useState<string | null>(null);
    const [recordingError, setRecordingError] = useState<string | null>(null);
    const ctxRef = useRef(ctx);
    ctxRef.current = ctx;

    useEffect(() => {
      if (!apiBaseUrl) {
        setLiveData(null);
        setLoading(false);
        setFetchError(null);
        setPollTimedOut(false);
        return;
      }

      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let controller: AbortController | null = null;
      const startedAt = Date.now();
      const hadRecordingAtStart = ctxRef.current.state.recording.status !== 'idle';

      setLoading(true);
      setFetchError(null);
      setPollTimedOut(false);

      const scheduleNext = () => {
        if (cancelled) return;
        const elapsed = Date.now() - startedAt;
        if (elapsed + pollIntervalMs > maxPollMs) {
          setPollTimedOut(true);
          return;
        }
        timer = setTimeout(() => {
          void pollOnce();
        }, pollIntervalMs);
      };

      const pollOnce = async () => {
        if (cancelled) return;
        controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        try {
          const headers: Record<string, string> = { Accept: 'application/json' };
          if (authToken) headers.Authorization = `Bearer ${authToken}`;
          const res = await fetch(
            `${apiBaseUrl}/api/visits/${encodeURIComponent(visitId)}/summary`,
            {
              method: 'GET',
              headers,
              ...(controller ? { signal: controller.signal } : {}),
            },
          );
          if (cancelled) return;

          if (res.status === 404) {
            const hadRecording =
              hadRecordingAtStart || ctxRef.current.state.recording.status !== 'idle';
            if (hadRecording) {
              setLiveData({
                status: 'transcribing',
                soap: null,
                transcriptLines: [],
                recordings: [],
                recordingUrl: null,
                errorMessage: null,
              });
              setLoading(false);
              scheduleNext();
            } else {
              setLiveData({
                status: 'idle',
                soap: null,
                transcriptLines: [],
                recordings: [],
                recordingUrl: null,
                errorMessage: null,
              });
              setLoading(false);
            }
            return;
          }

          if (!res.ok) {
            setFetchError(`Unable to load clinical summary (HTTP ${res.status}).`);
            setLoading(false);
            return;
          }

          const payload: unknown = await res.json();
          if (cancelled) return;
          const parsed = parseVisitSummaryResponse(payload);
          setLiveData(parsed);
          setFetchError(parsed.errorMessage);
          setLoading(false);

          if (PROCESSING_STATUSES.has(parsed.status)) {
            scheduleNext();
          }
        } catch (err) {
          if (cancelled || (err instanceof Error && err.name === 'AbortError')) return;
          setFetchError(
            err instanceof Error && err.message
              ? err.message
              : 'Unable to reach clinical summary service.',
          );
          setLoading(false);
        }
      };

      void pollOnce();

      return () => {
        cancelled = true;
        if (timer !== null) clearTimeout(timer);
        controller?.abort();
      };
    }, [apiBaseUrl, visitId, authToken, pollCycle]);

    const isProcessing =
      Boolean(apiBaseUrl) &&
      (loading || (liveData !== null && PROCESSING_STATUSES.has(liveData.status)));
    const playableRecordings = (liveData?.recordings ?? [])
      .map((item) => ({
        item,
        safeUrl: resolveSafeRecordingUrl(item.url, apiBaseUrl),
      }))
      .filter(
        (entry): entry is { readonly item: VisitRecordingItem; readonly safeUrl: string } =>
          entry.safeUrl !== null,
      );
    const safeRecordingUrl = resolveSafeRecordingUrl(liveData?.recordingUrl, apiBaseUrl);

    const handleOpenRecordingUrl = async (targetUrl: string | null, itemId: string) => {
      const safeUrl = resolveSafeRecordingUrl(targetUrl, apiBaseUrl);
      if (!safeUrl) {
        setRecordingError('Blocked unsafe recording link. Only HTTPS URLs are allowed.');
        return;
      }
      setOpeningRecordingId(itemId);
      setRecordingError(null);
      try {
        const linking = primitives.Linking;
        if (linking?.openURL) {
          await linking.openURL(safeUrl);
        } else {
          const opened = await openExternalUrl(safeUrl);
          if (!opened) {
            setRecordingError('Unable to open recording on this device.');
          }
        }
      } catch {
        setRecordingError('Could not open the recording link. Try again.');
      } finally {
        setOpeningRecordingId(null);
      }
    };

    const restartPolling = () => setPollCycle((count) => count + 1);

    return (
      <View style={styles.summary} testID="telemed-visit-summary">
        <Text style={styles.summaryPeople}>
          {appointment.patientName} with {appointment.clinicianName}
        </Text>

        {apiBaseUrl !== '' && (
          <View style={styles.section} testID="telemed-live-summary">
            {isProcessing && (
              <View
                style={styles.processingCard}
                accessibilityLiveRegion="polite"
                testID="telemed-summary-processing"
              >
                <ActivityIndicator size="small" color={tokens.colors.accent} />
                <View style={styles.grow}>
                  <Text style={styles.processingTitle}>
                    {describeProcessingStatus(liveData?.status ?? null)}
                  </Text>
                  <Text style={styles.rowDetail}>
                    {pollTimedOut
                      ? 'Still processing on the server. Tap refresh to check again.'
                      : 'Updates automatically as soon as your clinical note is ready.'}
                  </Text>
                </View>
                {pollTimedOut && (
                  <Pressable
                    onPress={restartPolling}
                    style={({ pressed }) => [styles.inlineBtn, pressed && styles.pressed]}
                    accessibilityRole="button"
                    accessibilityLabel="Refresh clinical summary"
                    testID="telemed-summary-refresh-btn"
                  >
                    <Text style={styles.inlineBtnText}>Refresh</Text>
                  </Pressable>
                )}
              </View>
            )}

            {fetchError && !isProcessing && (
              <View style={[styles.status, styles.statusFailed]} testID="telemed-summary-error">
                <Text style={[styles.statusText, styles.statusTextFailed]}>{fetchError}</Text>
                <Pressable
                  onPress={restartPolling}
                  style={({ pressed }) => [styles.retryLink, pressed && styles.pressed]}
                  accessibilityRole="button"
                  accessibilityLabel="Retry loading clinical summary"
                  testID="telemed-summary-retry-btn"
                >
                  <Text style={[styles.statusText, styles.statusTextFailed]}>Try again</Text>
                </Pressable>
              </View>
            )}

            {liveData?.soap && (
              <View style={styles.section} testID="telemed-soap-note">
                <Text style={styles.sectionTitle}>Clinical SOAP note</Text>
                <View style={styles.group}>
                  {SOAP_SECTIONS.map(([label, key], index) => (
                    <View
                      key={key}
                      style={[styles.groupRow, index > 0 && styles.groupDivider]}
                      testID={`telemed-soap-${key}`}
                    >
                      <Text style={styles.soapHeading}>{label}</Text>
                      <Text style={styles.soapBody}>{liveData.soap![key]}</Text>
                    </View>
                  ))}
                </View>
                <Text style={styles.rowDetail}>
                  Drafted from the visit transcript. Review before signing.
                </Text>
              </View>
            )}

            {liveData && liveData.transcriptLines.length > 0 && (
              <View style={styles.section} testID="telemed-transcript-section">
                <Pressable
                  onPress={() => setTranscriptOpen((open) => !open)}
                  style={({ pressed }) => [styles.transcriptHeader, pressed && styles.pressed]}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: transcriptOpen }}
                  accessibilityLabel={
                    transcriptOpen ? 'Hide visit transcript' : 'Show visit transcript'
                  }
                  testID="telemed-transcript-toggle"
                >
                  <Text style={styles.sectionTitle}>
                    Visit transcript ({liveData.transcriptLines.length})
                  </Text>
                  <Text style={styles.transcriptToggleText}>
                    {transcriptOpen ? 'Hide' : 'Show'}
                  </Text>
                </Pressable>
                {transcriptOpen && (
                  <View style={styles.group} testID="telemed-transcript-body">
                    {liveData.transcriptLines.map((line, index) => (
                      <View
                        key={line.id}
                        style={[styles.groupRow, index > 0 && styles.groupDivider]}
                      >
                        <Text
                          style={[
                            styles.transcriptSpeaker,
                            line.role === 'doctor' && styles.transcriptDoctor,
                          ]}
                        >
                          {line.speaker}
                        </Text>
                        <Text style={styles.soapBody}>{line.text}</Text>
                      </View>
                    ))}
                  </View>
                )}
              </View>
            )}

            {/* Recordings become playable/openable immediately — even while status === 'transcribing'. */}
            {playableRecordings.length > 0 ? (
              <View style={styles.section} testID="telemed-recordings-section">
                <Text style={styles.sectionTitle}>Visit recordings</Text>
                <View style={styles.group}>
                  {playableRecordings.map(({ item, safeUrl }, index) => {
                    const opening = openingRecordingId === item.id;
                    const meta = [
                      item.kind === 'video' ? 'Video' : item.kind === 'audio' ? 'Audio' : 'Recording',
                      formatRecordingDuration(item.durationMs),
                      formatRecordingSize(item.size),
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <View
                        key={item.id}
                        style={[
                          styles.groupRow,
                          styles.recordingRow,
                          index > 0 && styles.groupDivider,
                        ]}
                        testID={`telemed-recording-item-${item.id}`}
                      >
                        <View style={styles.recordingIcon}>
                          <MeetIcon
                            name={
                              item.kind === 'video'
                                ? 'camera'
                                : item.kind === 'audio'
                                  ? 'speaker'
                                  : 'file'
                            }
                            size={18}
                            color={tokens.colors.accentText}
                          />
                        </View>
                        <View style={styles.grow}>
                          <Text style={styles.rowTitle} numberOfLines={1}>
                            {item.label}
                          </Text>
                          {meta !== '' && <Text style={styles.rowDetail}>{meta}</Text>}
                        </View>
                        <Pressable
                          disabled={opening}
                          onPress={() => void handleOpenRecordingUrl(safeUrl, item.id)}
                          accessibilityRole="button"
                          accessibilityLabel={`Play or open ${item.label}`}
                          testID={`telemed-recording-open-${item.id}`}
                          style={({ pressed }) => [styles.inlineBtn, pressed && styles.pressed]}
                        >
                          <Text style={styles.inlineBtnText}>
                            {opening ? 'Opening…' : 'Play'}
                          </Text>
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
                {recordingError && (
                  <Text
                    style={[styles.rowDetail, styles.statusTextFailed]}
                    testID="telemed-recording-error"
                  >
                    {recordingError}
                  </Text>
                )}
              </View>
            ) : (
              safeRecordingUrl && (
                <View style={styles.section}>
                  <Button
                    tone="secondary"
                    label={
                      openingRecordingId === 'legacy' ? 'Opening recording…' : 'Open Recording'
                    }
                    disabled={openingRecordingId === 'legacy'}
                    onPress={() => void handleOpenRecordingUrl(safeRecordingUrl, 'legacy')}
                    testID="telemed-open-recording-btn"
                  />
                  {recordingError && (
                    <Text
                      style={[styles.rowDetail, styles.statusTextFailed]}
                      testID="telemed-recording-error"
                    >
                      {recordingError}
                    </Text>
                  )}
                </View>
              )
            )}
          </View>
        )}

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
  processingCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: radii.medium,
    backgroundColor: colors.accentSoft,
  },
  processingTitle: { ...typography.label, color: colors.accentText },
  inlineBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
  },
  inlineBtnText: { ...typography.caption, fontWeight: '700', color: colors.accentText },
  retryLink: { marginTop: 6, alignSelf: 'flex-start' },
  soapHeading: { ...typography.label, color: colors.accentText, marginBottom: 2 },
  soapBody: { ...typography.body, color: colors.text },
  transcriptHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 4,
  },
  transcriptToggleText: { ...typography.label, color: colors.accentText },
  transcriptSpeaker: { ...typography.label, color: colors.textMuted, marginBottom: 2 },
  transcriptDoctor: { color: colors.accentText },
  recordingRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  recordingIcon: {
    width: 36,
    height: 36,
    borderRadius: radii.small,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accentSoft,
  },
}));
