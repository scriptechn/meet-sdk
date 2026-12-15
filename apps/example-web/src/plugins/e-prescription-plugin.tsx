import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  AlertTriangleIcon,
  CheckIcon,
  ShieldLockIcon,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-web';
import {
  fetchPrescriptions,
  submitPrescription,
  type PatientChart,
  type PrescriptionRecord,
} from '../api.js';
import { PillIcon } from '../icons.js';

export const E_PRESCRIPTION_PLUGIN_ID = 'telemed:e-prescription';
export const PRESCRIPTION_ISSUED_TOPIC = 'prescription.issued';

const FREQUENCIES = [
  'Once daily',
  'Twice daily',
  'Three times daily',
  'Every 8 hours',
  'At bedtime',
  'As needed',
];

interface IncomingPrescriptionNotice {
  readonly prescription: PrescriptionRecord;
  readonly encrypted: boolean;
  readonly senderName: string;
}

function EPrescriptionPanel({ ctx }: PluginComponentProps): ReactNode {
  // Component state persists across tab switches because `keepMounted: true`
  const [medication, setMedication] = useState('');
  const [dosage, setDosage] = useState('');
  const [frequency, setFrequency] = useState('Once daily');
  const [duration, setDuration] = useState('14 days');
  const [instructions, setInstructions] = useState('Take with food and water.');
  const [issuedList, setIssuedList] = useState<PrescriptionRecord[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const apiBaseUrl = String(ctx.metadata.apiBaseUrl ?? '');
  const visitId = String(ctx.metadata.visitId ?? ctx.state.roomId ?? '');
  const authToken = typeof ctx.metadata.authToken === 'string' ? ctx.metadata.authToken : undefined;
  const allergies = (ctx.metadata.patientChart as PatientChart | undefined)?.allergies ?? [];

  useEffect(() => {
    let active = true;
    void fetchPrescriptions(apiBaseUrl, visitId, authToken)
      .then((items) => {
        if (active) setIssuedList(items);
      })
      .catch(() => {
        // The list starts empty; issuing reports its own errors
      });
    return () => {
      active = false;
    };
  }, [apiBaseUrl, visitId, authToken]);

  const handleIssue = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!medication.trim() || !dosage.trim() || submitting) return;

    setSubmitting(true);
    setErrorMessage(null);
    setStatusMessage(null);

    const payload = {
      medication: medication.trim(),
      dosage: dosage.trim(),
      frequency: frequency.trim() || 'Once daily',
      duration: duration.trim() || '14 days',
      instructions: instructions.trim() || 'Take as directed.',
      prescribedBy: ctx.state.me?.displayName ?? 'Attending Physician',
    };

    let record: PrescriptionRecord;
    try {
      record = await submitPrescription(apiBaseUrl, visitId, payload, authToken);
    } catch {
      setErrorMessage('Not issued: the clinic server did not save it. Your draft is still here.');
      setSubmitting(false);
      return;
    }

    setIssuedList((prev) => [record, ...prev]);
    setMedication('');
    setDosage('');

    const patient = Object.values(ctx.state.participants).find((p) => p.role === 'patient');
    const issued = `${record.medication} ${record.dosage} issued.`;
    try {
      if (patient) {
        await ctx.messages.send(
          E_PRESCRIPTION_PLUGIN_ID,
          PRESCRIPTION_ISSUED_TOPIC,
          record,
          patient.peerId,
        );
      }
      setStatusMessage(
        patient
          ? `${issued} ${patient.displayName} was notified.`
          : `${issued} The patient is not in the visit, so they were not notified.`,
      );
    } catch {
      setStatusMessage(`${issued} The patient could not be notified.`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="tm-panel" data-telemed-panel="e-prescription">
      {allergies.length > 0 && (
        <p className="tm-allergy-alert">
          <AlertTriangleIcon size={18} />
          <span>
            Allergic to{' '}
            <strong>{allergies.map((allergy) => allergy.substance.toLowerCase()).join(', ')}</strong>
          </span>
        </p>
      )}

      <form className="tm-form" onSubmit={(ev) => void handleIssue(ev)}>
        <label className="tm-field">
          <span>Medication</span>
          <input
            type="text"
            className="meet-input"
            placeholder="Lisinopril"
            value={medication}
            autoComplete="off"
            onChange={(ev) => setMedication(ev.target.value)}
            required
          />
        </label>

        <div className="tm-form__row">
          <label className="tm-field">
            <span>Dosage</span>
            <input
              type="text"
              className="meet-input"
              placeholder="10 mg"
              value={dosage}
              autoComplete="off"
              onChange={(ev) => setDosage(ev.target.value)}
              required
            />
          </label>
          <label className="tm-field">
            <span>Duration</span>
            <input
              type="text"
              className="meet-input"
              value={duration}
              onChange={(ev) => setDuration(ev.target.value)}
            />
          </label>
        </div>

        <label className="tm-field">
          <span>How often</span>
          <select
            className="meet-select"
            value={frequency}
            onChange={(ev) => setFrequency(ev.target.value)}
          >
            {FREQUENCIES.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </label>

        <label className="tm-field">
          <span>Instructions for the patient</span>
          <textarea
            className="meet-textarea"
            rows={3}
            value={instructions}
            onChange={(ev) => setInstructions(ev.target.value)}
          />
        </label>

        {errorMessage && (
          <div className="meet-inline-error" role="alert">
            {errorMessage}
          </div>
        )}
        {statusMessage && (
          <p className="tm-success" role="status">
            <CheckIcon size={18} />
            {statusMessage}
          </p>
        )}

        <button
          type="submit"
          className="meet-btn meet-btn--primary"
          disabled={submitting || !medication.trim() || !dosage.trim()}
        >
          {submitting ? 'Issuing…' : 'Issue prescription'}
        </button>
      </form>

      <section className="tm-section">
        <h4>Issued in this visit</h4>
        {issuedList.length === 0 ? (
          <p className="tm-note">Nothing yet.</p>
        ) : (
          <ul className="tm-rows">
            {issuedList.map((rx) => (
              <li key={rx.prescriptionId}>
                <div>
                  <strong>{rx.medication}</strong> {rx.dosage}
                </div>
                <span className="tm-note">
                  {rx.frequency} for {rx.duration}. {rx.instructions}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function PrescriptionReceivedToast({ ctx }: PluginComponentProps): ReactNode {
  const [notices, setNotices] = useState<IncomingPrescriptionNotice[]>([]);

  useEffect(() => {
    return ctx.messages.on<PrescriptionRecord>(
      E_PRESCRIPTION_PLUGIN_ID,
      PRESCRIPTION_ISSUED_TOPIC,
      (ev) => {
        if (!ev.payload || typeof ev.payload !== 'object') return;
        setNotices((prev) => [
          {
            prescription: ev.payload,
            encrypted: ev.encrypted,
            senderName: ev.senderDisplayName || ev.payload.prescribedBy || 'Your Doctor',
          },
          ...prev,
        ]);
      },
    );
  }, [ctx.messages]);

  if (notices.length === 0) {
    return null;
  }

  const dismiss = (prescriptionId: string) =>
    setNotices((prev) => prev.filter((n) => n.prescription.prescriptionId !== prescriptionId));

  return (
    <div className="tm-toasts" aria-live="polite">
      {notices.map(({ prescription, encrypted, senderName }) => (
        <article key={prescription.prescriptionId} className="tm-toast" data-telemed-toast="rx">
          <span className="tm-toast__icon">
            <PillIcon />
          </span>
          <div className="tm-toast__body">
            <h3>{senderName} sent you a prescription</h3>
            <p className="tm-toast__med">
              {prescription.medication} {prescription.dosage}
            </p>
            <p className="tm-note">
              {prescription.frequency} for {prescription.duration}. {prescription.instructions}
            </p>
            <div className="tm-toast__footer">
              <button
                type="button"
                className="meet-btn meet-btn--subtle meet-btn--sm"
                onClick={() => dismiss(prescription.prescriptionId)}
              >
                Got it
              </button>
              {encrypted && (
                <span className="meet-encryption">
                  <ShieldLockIcon size={14} />
                  Sent encrypted
                </span>
              )}
            </div>
          </div>
        </article>
      ))}
    </div>
  );
}

/**
 * Custom Telemedicine Plugin #1: Doctor-only `e-Prescription` side panel with
 * `keepMounted: true` + encrypted real-time `prescription.issued` push to Patient.
 */
export const ePrescriptionPlugin: MeetingPlugin = {
  id: E_PRESCRIPTION_PLUGIN_ID,
  panels: [
    {
      id: 'e-prescription',
      title: 'Prescribe',
      width: 380,
      keepMounted: true,
      order: 25,
      visible: (ctx) => ctx.state.me?.role === 'doctor',
      component: EPrescriptionPanel,
    },
  ],
  toolbar: [
    {
      id: 'e-prescription',
      label: 'e-Prescription',
      icon: () => <PillIcon />,
      placement: 'primary',
      order: 40,
      visible: (ctx) => ctx.state.me?.role === 'doctor',
      active: (ctx) => ctx.commands.activePanelId === 'e-prescription',
      onPress: (ctx) => ctx.commands.togglePanel('e-prescription'),
    },
  ],
  slots: {
    floating: [
      {
        id: 'prescription-received-toast',
        order: 10,
        component: PrescriptionReceivedToast,
      },
    ],
  },
};
