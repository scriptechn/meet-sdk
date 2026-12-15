import { useEffect, useState, type ReactNode } from 'react';
import {
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  createStyleSheet,
  type MeetingPlugin,
  type MobileTileSlotExtra,
  type PluginComponentProps,
} from '@scriptechn/meet-react-native';

export interface PatientVitalsSnapshot {
  readonly heartRateBpm: number;
  readonly bloodPressure: string;
  readonly spo2Percent: number;
  readonly temperatureC: number;
  readonly recordedAtLabel?: string;
}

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

export interface EPrescriptionPluginOptions {
  /** Optional host backend hook invoked when the doctor signs and sends a prescription. */
  readonly onPrescriptionIssued?: (rx: IssuedPrescriptionPayload) => void | Promise<void>;
}

/**
 * Doctor-only e-Prescription bottom sheet plugin (`keepMounted: true`).
 *
 * Because `keepMounted: true` is set, the doctor's in-progress medication, dosage,
 * frequency, and pharmacy notes remain mounted and intact when collapsing the bottom
 * sheet to inspect the patient's camera or opening Chat/Participants.
 *
 * When issued, broadcasts the signed e-Prescription over the session's AES-256-GCM
 * encrypted plugin message channel (`ctx.messages.send('telemed.rx', 'prescription.issued', ...)`),
 * surfacing a live confirmation toast in the patient's `floating` slot.
 */
export function createEPrescriptionMobilePlugin(
  options: EPrescriptionPluginOptions = {},
): MeetingPlugin {
  function EPrescriptionSheet({ ctx }: PluginComponentProps): ReactNode {
    const [medication, setMedication] = useState('Amoxicillin');
    const [dosage, setDosage] = useState('500 mg');
    const [frequency, setFrequency] = useState('3 times daily after meals');
    const [durationDays, setDurationDays] = useState('7 days');
    const [pharmacyNote, setPharmacyNote] = useState('Send electronically to preferred pharmacy');
    const [submitting, setSubmitting] = useState(false);
    const [issuedHistory, setIssuedHistory] = useState<readonly IssuedPrescriptionPayload[]>([]);
    const [statusMessage, setStatusMessage] = useState<string | null>(null);

    const handleIssue = async () => {
      const med = medication.trim();
      const dose = dosage.trim();
      if (!med || !dose || submitting) return;

      setSubmitting(true);
      setStatusMessage(null);
      try {
        const payload: IssuedPrescriptionPayload = {
          prescriptionId: `rx_${Date.now().toString(36)}`,
          medication: med,
          dosage: dose,
          frequency: frequency.trim() || 'As directed',
          durationDays: durationDays.trim() || '7 days',
          pharmacyNote: pharmacyNote.trim(),
          issuedBy: ctx.state.me?.displayName ?? 'Clinician',
          issuedAt: Date.now(),
        };

        await options.onPrescriptionIssued?.(payload);
        await ctx.messages.send('telemed.rx', 'prescription.issued', payload);
        setIssuedHistory((prev) => [payload, ...prev]);
        setStatusMessage(`Issued ${payload.medication} ${payload.dosage} to patient chart.`);
      } catch (err) {
        setStatusMessage(err instanceof Error ? err.message : 'Unable to send prescription');
      } finally {
        setSubmitting(false);
      }
    };

    return (
      <ScrollView style={styles.rxContainer} contentContainerStyle={styles.rxContent}>
        <Text style={styles.rxHint}>
          Draft stays preserved when you collapse this sheet to view the patient.
        </Text>

        <View style={styles.fieldGroup}>
          <Text style={styles.fieldLabel}>Medication</Text>
          <TextInput
            value={medication}
            onChangeText={setMedication}
            placeholder="e.g. Amoxicillin"
            placeholderTextColor="#64748b"
            style={styles.input}
            testID="telemed-rx-medication"
          />
        </View>

        <View style={styles.fieldRow}>
          <View style={styles.fieldHalf}>
            <Text style={styles.fieldLabel}>Dosage</Text>
            <TextInput
              value={dosage}
              onChangeText={setDosage}
              placeholder="500 mg"
              placeholderTextColor="#64748b"
              style={styles.input}
              testID="telemed-rx-dosage"
            />
          </View>
          <View style={styles.fieldHalf}>
            <Text style={styles.fieldLabel}>Duration</Text>
            <TextInput
              value={durationDays}
              onChangeText={setDurationDays}
              placeholder="7 days"
              placeholderTextColor="#64748b"
              style={styles.input}
              testID="telemed-rx-duration"
            />
          </View>
        </View>

        <View style={styles.fieldGroup}>
          <Text style={styles.fieldLabel}>Instructions / Frequency</Text>
          <TextInput
            value={frequency}
            onChangeText={setFrequency}
            placeholder="Take 1 capsule every 8 hours"
            placeholderTextColor="#64748b"
            style={styles.input}
            testID="telemed-rx-frequency"
          />
        </View>

        <View style={styles.fieldGroup}>
          <Text style={styles.fieldLabel}>Pharmacy Notes</Text>
          <TextInput
            value={pharmacyNote}
            onChangeText={setPharmacyNote}
            multiline
            numberOfLines={2}
            placeholder="Optional pharmacist instructions"
            placeholderTextColor="#64748b"
            style={[styles.input, styles.multilineInput]}
            testID="telemed-rx-notes"
          />
        </View>

        {statusMessage && (
          <View style={styles.statusBanner} testID="telemed-rx-status">
            <Text style={styles.statusBannerText}>{statusMessage}</Text>
          </View>
        )}

        <Pressable
          disabled={submitting || !medication.trim() || !dosage.trim()}
          onPress={() => {
            void handleIssue();
          }}
          style={[styles.issueBtn, submitting && styles.issueBtnDisabled]}
          testID="telemed-rx-issue-btn"
        >
          <Text style={styles.issueBtnText}>
            {submitting ? 'Signing & Sending...' : 'Sign & Send e-Prescription'}
          </Text>
        </Pressable>

        {issuedHistory.length > 0 && (
          <View style={styles.historyBlock}>
            <Text style={styles.fieldLabel}>ISSUED THIS VISIT ({issuedHistory.length})</Text>
            {issuedHistory.map((item) => (
              <View key={item.prescriptionId} style={styles.historyCard}>
                <Text style={styles.historyTitle}>
                  {item.medication} • {item.dosage}
                </Text>
                <Text style={styles.historySub}>
                  {item.frequency} ({item.durationDays})
                </Text>
              </View>
            ))}
          </View>
        )}
      </ScrollView>
    );
  }

  function PatientRxReceivedToast({ ctx }: PluginComponentProps): ReactNode {
    const [latestRx, setLatestRx] = useState<IssuedPrescriptionPayload | null>(null);

    useEffect(() => {
      return ctx.messages.on<IssuedPrescriptionPayload>(
        'telemed.rx',
        'prescription.issued',
        (event) => {
          setLatestRx(event.payload);
        },
      );
    }, [ctx.messages]);

    if (!latestRx) {
      return null;
    }

    return (
      <View style={styles.rxToast} testID="telemed-rx-received-toast">
        <View style={styles.rxToastCopy}>
          <Text style={styles.rxToastTitle}>New e-Prescription Issued</Text>
          <Text style={styles.rxToastBody}>
            {latestRx.medication} {latestRx.dosage} — {latestRx.frequency}
          </Text>
        </View>
        <Pressable onPress={() => setLatestRx(null)} style={styles.rxToastDismiss}>
          <Text style={styles.rxToastDismissText}>OK</Text>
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
        order: 5,
        keepMounted: true, // Preserves draft prescription across sheet collapse!
        visible: (ctx) => ctx.state.me?.role === 'doctor',
        component: EPrescriptionSheet,
      },
    ],
    toolbar: [
      {
        id: 'telemed-rx-btn',
        label: 'Rx',
        placement: 'primary',
        order: 5,
        visible: (ctx) => ctx.state.me?.role === 'doctor',
        active: (ctx) => ctx.commands.activePanelId === 'telemed-rx',
        onPress: (ctx) => ctx.commands.togglePanel('telemed-rx'),
      },
    ],
    slots: {
      floating: [
        {
          id: 'patient-rx-toast',
          order: 1,
          component: PatientRxReceivedToast,
        },
      ],
    },
  };
}

/**
 * Renders live patient vitals (Heart Rate, Blood Pressure, SpO2, Temperature) inside the
 * `tile.badge` slot on the patient's mobile video tile for the clinician.
 */
export function createPatientVitalsBadgePlugin(options?: {
  readonly defaultVitals?: PatientVitalsSnapshot;
  readonly visibleToPatient?: boolean;
}): MeetingPlugin {
  function PatientVitalsTileBadge({ ctx, extra }: PluginComponentProps): ReactNode {
    const tileExtra = extra as MobileTileSlotExtra | undefined;
    const peer = tileExtra?.peer;
    if (!peer || peer.role !== 'patient') {
      return null;
    }

    const fromPeerMeta = peer.publicMetadata?.vitals as PatientVitalsSnapshot | undefined;
    const fromMeetingMeta = ctx.metadata.patientVitals as PatientVitalsSnapshot | undefined;
    const vitals = fromPeerMeta ?? fromMeetingMeta ?? options?.defaultVitals;
    if (!vitals) {
      return null;
    }

    return (
      <View style={styles.vitalsBadge} testID={`telemed-vitals-badge-${peer.peerId}`}>
        <Text style={styles.vitalsLine}>
          HR {vitals.heartRateBpm} • BP {vitals.bloodPressure}
        </Text>
        <Text style={styles.vitalsSubLine}>
          SpO2 {vitals.spo2Percent}% • {vitals.temperatureC.toFixed(1)}°C
        </Text>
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
 * - Renders an interactive consent checkbox in the `prejoin.content` slot.
 * - Enforces an async `guards.beforeJoin` guard blocking `commands.join()` until the
 *   participant confirms telehealth consent.
 * - Also provides a `guards.beforeRecordingStart` check ensuring consent is acknowledged
 *   before clinical recording begins.
 */
export function createTelemedConsentGuardPlugin(
  controller: TelemedConsentGuardController = createTelemedConsentController(false),
): MeetingPlugin {
  function PreJoinConsentCard(_props: PluginComponentProps): ReactNode {
    const [accepted, setAccepted] = useState(() => controller.isConsentAccepted());

    useEffect(() => {
      return controller.subscribe(() => {
        setAccepted(controller.isConsentAccepted());
      });
    }, []);

    const toggle = () => {
      controller.setConsentAccepted(!accepted);
    };

    return (
      <View style={styles.consentCard} testID="telemed-prejoin-consent-card">
        <Text style={styles.consentHeading}>Telehealth Informed Consent</Text>
        <Text style={styles.consentBody}>
          I understand this visit is conducted over encrypted live audio and video, and that
          I may decline session recording at any time.
        </Text>
        <Pressable
          onPress={toggle}
          style={[styles.consentToggleRow, accepted && styles.consentToggleRowChecked]}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: accepted }}
          testID="telemed-prejoin-consent-checkbox"
        >
          <View style={[styles.checkboxBox, accepted && styles.checkboxBoxChecked]}>
            <Text style={styles.checkboxMark}>{accepted ? '✓' : ''}</Text>
          </View>
          <Text style={styles.consentToggleLabel}>
            I agree to the Telehealth Informed Consent & Privacy Notice
          </Text>
        </Pressable>
      </View>
    );
  }

  return {
    id: 'telemed.mobile.consent',
    slots: {
      'prejoin.content': [
        {
          id: 'telehealth-consent-form',
          order: 1,
          component: PreJoinConsentCard,
        },
      ],
    },
    guards: {
      beforeJoin: async () => {
        if (!controller.isConsentAccepted()) {
          return {
            allow: false,
            reason: 'Please accept the Telehealth Informed Consent before joining the visit.',
          };
        }
        return { allow: true };
      },
      beforeRecordingStart: async () => {
        if (!controller.isConsentAccepted()) {
          return {
            allow: false,
            reason: 'Telehealth Informed Consent must be accepted before starting a recording.',
          };
        }
        return { allow: true };
      },
    },
  };
}

const styles = createStyleSheet({
  rxContainer: {
    flex: 1,
  },
  rxContent: {
    gap: 12,
    paddingBottom: 16,
  },
  rxHint: {
    color: '#7dd3fc',
    fontSize: 12,
    backgroundColor: '#132436',
    borderRadius: 8,
    padding: 8,
  },
  fieldGroup: {
    gap: 4,
  },
  fieldRow: {
    flexDirection: 'row',
    gap: 10,
  },
  fieldHalf: {
    flex: 1,
    gap: 4,
  },
  fieldLabel: {
    color: '#94a3b8',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  input: {
    backgroundColor: '#1e293b',
    color: '#f8fafc',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    borderWidth: 1,
    borderColor: '#334155',
  },
  multilineInput: {
    minHeight: 62,
  },
  statusBanner: {
    backgroundColor: '#14532d',
    borderRadius: 8,
    padding: 10,
  },
  statusBannerText: {
    color: '#dcfce7',
    fontSize: 12,
    fontWeight: '600',
  },
  issueBtn: {
    backgroundColor: '#0284c7',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  issueBtnDisabled: {
    opacity: 0.5,
  },
  issueBtnText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
  },
  historyBlock: {
    gap: 8,
    marginTop: 4,
  },
  historyCard: {
    backgroundColor: '#1e293b',
    borderRadius: 10,
    padding: 10,
    gap: 2,
  },
  historyTitle: {
    color: '#f8fafc',
    fontSize: 13,
    fontWeight: '700',
  },
  historySub: {
    color: '#94a3b8',
    fontSize: 12,
  },
  rxToast: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#0c4a6e',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#38bdf8',
    gap: 10,
  },
  rxToastCopy: {
    flex: 1,
    gap: 2,
  },
  rxToastTitle: {
    color: '#e0f2fe',
    fontSize: 12,
    fontWeight: '800',
  },
  rxToastBody: {
    color: '#f8fafc',
    fontSize: 12,
  },
  rxToastDismiss: {
    backgroundColor: '#0284c7',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  rxToastDismissText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700',
  },
  vitalsBadge: {
    backgroundColor: 'rgba(15, 23, 42, 0.85)',
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: '#0ea5e9',
  },
  vitalsLine: {
    color: '#e0f2fe',
    fontSize: 10,
    fontWeight: '800',
  },
  vitalsSubLine: {
    color: '#7dd3fc',
    fontSize: 10,
    fontWeight: '600',
  },
  consentCard: {
    backgroundColor: '#0f172a',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#1e293b',
    gap: 10,
  },
  consentHeading: {
    color: '#f8fafc',
    fontSize: 15,
    fontWeight: '700',
  },
  consentBody: {
    color: '#cbd5e1',
    fontSize: 13,
    lineHeight: 18,
  },
  consentToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#1e293b',
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: '#334155',
  },
  consentToggleRowChecked: {
    borderColor: '#22c55e',
    backgroundColor: '#052e16',
  },
  checkboxBox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: '#64748b',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxBoxChecked: {
    backgroundColor: '#16a34a',
    borderColor: '#22c55e',
  },
  checkboxMark: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '800',
  },
  consentToggleLabel: {
    color: '#f8fafc',
    fontSize: 13,
    fontWeight: '600',
    flex: 1,
  },
});
