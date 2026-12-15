export type VisitRole = 'doctor' | 'patient';

export interface PatientVitalsSnapshot {
  readonly heartRateBpm: number;
  readonly bloodPressure: string;
  readonly spo2Percent: number;
  readonly temperatureC: number;
  readonly recordedAtLabel?: string;
}

export interface ScheduledVisitAppointment {
  readonly visitId: string;
  readonly roomId: string;
  /** Signed visit token. The role inside it decides what the server allows, not the app. */
  readonly token: string;
  /** Per-role tokens for the demo's role switch. Falls back to `token`. */
  readonly tokens?: Partial<Readonly<Record<VisitRole, string>>>;
  readonly clinicianName: string;
  readonly patientName: string;
  readonly specialty: string;
  readonly reason?: string;
  readonly scheduledTimeLabel: string;
  readonly patientVitals: PatientVitalsSnapshot;
}

export const DEMO_APPOINTMENT: ScheduledVisitAppointment = {
  visitId: 'visit-2026-0419',
  roomId: 'room-telemed-0419',
  token: 'demo-signed-visit-jwt',
  clinicianName: 'Dr. Nadia Mansour',
  patientName: 'Layla Hassan',
  specialty: 'Cardiology follow-up',
  reason: 'Blood pressure review after starting a new medication',
  scheduledTimeLabel: 'Today, 14:30',
  patientVitals: {
    heartRateBpm: 72,
    bloodPressure: '118/76',
    spo2Percent: 99,
    temperatureC: 36.7,
    recordedAtLabel: '2 min ago',
  },
};

export function isVitalsSnapshot(value: unknown): value is PatientVitalsSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const vitals = value as Partial<Record<keyof PatientVitalsSnapshot, unknown>>;
  return (
    typeof vitals.heartRateBpm === 'number' &&
    typeof vitals.bloodPressure === 'string' &&
    typeof vitals.spo2Percent === 'number' &&
    typeof vitals.temperatureC === 'number'
  );
}

export interface VitalReading {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

export function vitalReadings(vitals: PatientVitalsSnapshot): readonly VitalReading[] {
  return [
    { key: 'hr', label: 'Pulse', value: String(vitals.heartRateBpm) },
    { key: 'bp', label: 'Pressure', value: vitals.bloodPressure },
    { key: 'spo2', label: 'Oxygen', value: `${vitals.spo2Percent}%` },
    { key: 'temp', label: 'Temp', value: `${vitals.temperatureC.toFixed(1)}°` },
  ];
}
