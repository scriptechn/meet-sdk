import type { TelemedRole } from './api.js';

export interface Appointment {
  readonly visitId: string;
  readonly time: string;
  readonly minutes: number;
  readonly title: string;
  readonly doctorName: string;
  readonly patientName: string;
  readonly reason: string;
}

/** Demo schedule. The API creates a visit record for any ID it has not seen yet. */
export const APPOINTMENTS: readonly Appointment[] = [
  {
    visitId: 'visit-101',
    time: '09:00',
    minutes: 20,
    title: 'Cardiology Follow-up',
    doctorName: 'Dr. Sarah Chen',
    patientName: 'Alex Rivera',
    reason: 'Blood pressure follow-up and occasional morning headaches',
  },
  {
    visitId: 'visit-204',
    time: '10:30',
    minutes: 15,
    title: 'Dermatology Consult',
    doctorName: 'Dr. Lena Ortiz',
    patientName: 'Alex Rivera',
    reason: 'New itchy patch on the left forearm, first noticed three weeks ago',
  },
  {
    visitId: 'visit-102',
    time: '13:15',
    minutes: 30,
    title: 'Pulmonology Follow-up',
    doctorName: 'Dr. Marcus Vance',
    patientName: 'Jordan Patel',
    reason: 'Mild seasonal wheezing and inhaler refill review',
  },
];

export const nameForRole = (appointment: Appointment, role: TelemedRole): string =>
  role === 'doctor' ? appointment.doctorName : appointment.patientName;
