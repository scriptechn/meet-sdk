import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  ALL_PERMISSIONS,
  type ChatMessage,
  type Permission,
  type TranscriptDocument,
} from '@scriptechn/meet-protocol';
import type {
  AuditEvent,
  AuthorizeJoinContext,
  AuthorizeJoinResult,
  MeetingAuthProvider,
} from '@scriptechn/meet-nestjs';
import type {
  CreatePrescriptionInput,
  MintedVisitToken,
  PrescriptionRecord,
  SoapNoteSummary,
  TelemedRole,
  VisitRecord,
  VisitTokenPayload,
} from './types.js';

const DOCTOR_PERMISSIONS: readonly Permission[] = [...ALL_PERMISSIONS];

const PATIENT_PERMISSIONS: readonly Permission[] = [
  'media:audio',
  'media:video',
  'chat:send',
  'chat:file',
  'plugin:message',
];

const DEFAULT_TOKEN_TTL_SECONDS = 15 * 60;

function createSeededVisit(visitId: string): VisitRecord {
  if (visitId === 'visit-102') {
    return {
      visitId: 'visit-102',
      title: 'Pulmonology Follow-Up',
      department: 'Pulmonology',
      scheduledAt: new Date().toISOString(),
      doctorName: 'Dr. Marcus Vance',
      patientName: 'Jordan Patel',
      patientChart: {
        mrn: 'MRN-88412',
        patientName: 'Jordan Patel',
        age: 34,
        sex: 'F',
        chiefComplaint: 'Mild seasonal wheezing and inhaler refill review',
        allergies: [
          { substance: 'Sulfa drugs', reaction: 'Urticaria / rash', severity: 'moderate' },
        ],
        medications: [
          {
            name: 'Albuterol HFA 90mcg',
            dosage: '2 puffs',
            frequency: 'PRN shortness of breath',
            startedAt: '2025-03-11',
          },
          {
            name: 'Fluticasone Propionate',
            dosage: '110mcg',
            frequency: 'BID inhaled',
            startedAt: '2025-06-02',
          },
        ],
        recentLabs: [
          {
            testName: 'FEV1 / FVC Ratio',
            value: '78%',
            referenceRange: '> 75%',
            collectedAt: '2026-10-18',
            flag: 'normal',
          },
          {
            testName: 'Peak Expiratory Flow',
            value: '460 L/min',
            referenceRange: '400–520 L/min',
            collectedAt: '2026-11-29',
            flag: 'normal',
          },
        ],
      },
    };
  }

  return {
    visitId,
    title: 'Cardiology & Primary Telehealth Consult',
    department: 'Internal Medicine',
    scheduledAt: new Date().toISOString(),
    doctorName: 'Dr. Sarah Chen',
    patientName: 'Alex Rivera',
    patientChart: {
      mrn: 'MRN-40291',
      patientName: 'Alex Rivera',
      age: 46,
      sex: 'M',
      chiefComplaint: 'Blood pressure follow-up and occasional morning headaches',
      allergies: [
        { substance: 'Penicillin', reaction: 'Anaphylaxis / hives', severity: 'severe' },
        { substance: 'Latex', reaction: 'Contact dermatitis', severity: 'mild' },
      ],
      medications: [
        {
          name: 'Lisinopril',
          dosage: '10 mg',
          frequency: 'Once daily (AM)',
          startedAt: '2025-08-14',
        },
        {
          name: 'Atorvastatin',
          dosage: '20 mg',
          frequency: 'Once daily (PM)',
          startedAt: '2025-09-01',
        },
      ],
      recentLabs: [
        {
          testName: 'HbA1c',
          value: '5.9%',
          referenceRange: '4.0–5.6%',
          collectedAt: '2026-11-12',
          flag: 'high',
        },
        {
          testName: 'LDL Cholesterol',
          value: '96 mg/dL',
          referenceRange: '< 100 mg/dL',
          collectedAt: '2026-11-12',
          flag: 'normal',
        },
        {
          testName: 'Serum Potassium',
          value: '4.3 mEq/L',
          referenceRange: '3.5–5.1 mEq/L',
          collectedAt: '2026-11-12',
          flag: 'normal',
        },
        {
          testName: 'eGFR',
          value: '92 mL/min',
          referenceRange: '> 60 mL/min',
          collectedAt: '2026-11-12',
          flag: 'normal',
        },
      ],
    },
  };
}

@Injectable()
export class VisitsService implements MeetingAuthProvider {
  private readonly secret: string;
  private readonly visits = new Map<string, VisitRecord>();
  private readonly messagesByVisit = new Map<string, ChatMessage[]>();
  private readonly prescriptionsByVisit = new Map<string, PrescriptionRecord[]>();
  private readonly summariesByVisit = new Map<string, SoapNoteSummary>();
  private readonly auditEvents: AuditEvent[] = [];

  constructor() {
    const envSecret = process.env.VISIT_TOKEN_SECRET?.trim();
    if (!envSecret && process.env.NODE_ENV === 'production') {
      throw new Error('VISIT_TOKEN_SECRET must be set in production');
    }
    this.secret = envSecret || crypto.randomBytes(32).toString('hex');

    // Seed default demo appointments
    this.visits.set('visit-101', createSeededVisit('visit-101'));
    this.visits.set('visit-102', createSeededVisit('visit-102'));
  }

  listVisits(): VisitRecord[] {
    return Array.from(this.visits.values());
  }

  getOrCreateVisit(visitId: string): VisitRecord {
    const cleanId = visitId.trim() || 'visit-101';
    let visit = this.visits.get(cleanId);
    if (!visit) {
      visit = createSeededVisit(cleanId);
      this.visits.set(cleanId, visit);
    }
    return visit;
  }

  /**
   * Mints a short-lived HMAC-SHA256 signed visit token scoped to a single `visitId` and role.
   */
  mintVisitToken(
    visitId: string,
    params: {
      role: TelemedRole;
      displayName?: string;
      participantId?: string;
      ttlSeconds?: number;
    },
  ): MintedVisitToken {
    const visit = this.getOrCreateVisit(visitId);
    const nowSec = Math.floor(Date.now() / 1000);
    const ttl = params.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
    const defaultName = params.role === 'doctor' ? visit.doctorName : visit.patientName;
    const displayName = params.displayName?.trim() || defaultName;
    const participantId =
      params.participantId?.trim() ||
      `${params.role}-${crypto.createHash('sha256').update(`${visit.visitId}:${displayName}`).digest('hex').slice(0, 10)}`;

    const payload: VisitTokenPayload = {
      visitId: visit.visitId,
      participantId,
      displayName,
      role: params.role,
      iat: nowSec,
      exp: nowSec + ttl,
    };

    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = this.sign(encodedPayload);
    const token = `${encodedPayload}.${signature}`;

    return {
      token,
      visitId: visit.visitId,
      participantId,
      displayName,
      role: params.role,
      expiresAt: payload.exp * 1000,
      wsPath: '/meet-ws',
    };
  }

  /**
   * Authorizes WebSocket `session.join` / `session.resume` calls by verifying the HMAC signature,
   * expiration, and `visitId` binding, then mapping the domain role to SDK capabilities.
   */
  async authorizeJoin(ctx: AuthorizeJoinContext): Promise<AuthorizeJoinResult> {
    const payload = this.verifyVisitToken(ctx.token);
    if (!payload) {
      return { denied: true, reason: 'Invalid or expired visit token' };
    }

    if (payload.visitId !== ctx.roomId) {
      return {
        denied: true,
        reason: `Token is scoped to visit "${payload.visitId}", not "${ctx.roomId}"`,
      };
    }

    const visit = this.getOrCreateVisit(payload.visitId);
    const permissions =
      payload.role === 'doctor' ? [...DOCTOR_PERMISSIONS] : [...PATIENT_PERMISSIONS];

    return {
      participantId: payload.participantId,
      displayName: payload.displayName,
      role: payload.role,
      permissions,
      // Keep sensitive PHI (MRN, visitId) strictly in server-side opaqueMetadata (never broadcast to peers!)
      opaqueMetadata: {
        visitId: visit.visitId,
        department: visit.department,
        mrn: visit.patientChart.mrn,
      },
      publicMetadata: {
        department: visit.department,
      },
    };
  }

  verifyVisitToken(token: string): VisitTokenPayload | null {
    const parts = token.split('.');
    if (parts.length !== 2) {
      return null;
    }

    const [encodedPayload, providedSig] = parts;
    if (!encodedPayload || !providedSig) {
      return null;
    }

    const expectedSig = this.sign(encodedPayload);
    const providedBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return null;
    }

    try {
      const parsed = JSON.parse(
        Buffer.from(encodedPayload, 'base64url').toString('utf8'),
      ) as Partial<VisitTokenPayload>;

      if (
        typeof parsed.visitId !== 'string' ||
        typeof parsed.participantId !== 'string' ||
        typeof parsed.displayName !== 'string' ||
        (parsed.role !== 'doctor' && parsed.role !== 'patient') ||
        typeof parsed.exp !== 'number'
      ) {
        return null;
      }

      if (parsed.exp * 1000 < Date.now()) {
        return null;
      }

      return parsed as VisitTokenPayload;
    } catch {
      return null;
    }
  }

  // --- Option B: Host-Persisted Visit Chat ---

  saveVisitMessage(visitId: string, message: ChatMessage): void {
    this.getOrCreateVisit(visitId);
    const list = this.messagesByVisit.get(visitId) ?? [];
    if (!list.some((m) => m.messageId === message.messageId)) {
      list.push(message);
      list.sort((a, b) => a.createdAt - b.createdAt);
      this.messagesByVisit.set(visitId, list);
    }
  }

  loadVisitMessages(
    visitId: string,
    opts?: { limit?: number; before?: number },
  ): ChatMessage[] {
    const list = this.messagesByVisit.get(visitId) ?? [];
    const filtered =
      opts?.before !== undefined
        ? list.filter((m) => m.createdAt < opts.before!)
        : list;
    const limit = opts?.limit ?? 100;
    return filtered.slice(-limit);
  }

  // --- E-Prescriptions ---

  createPrescription(visitId: string, input: CreatePrescriptionInput): PrescriptionRecord {
    const visit = this.getOrCreateVisit(visitId);
    const record: PrescriptionRecord = {
      prescriptionId: `rx_${crypto.randomUUID().slice(0, 12)}`,
      visitId: visit.visitId,
      medication: input.medication.trim(),
      dosage: input.dosage.trim(),
      frequency: input.frequency.trim(),
      duration: input.duration?.trim() || '14 days',
      instructions: input.instructions?.trim() || 'Take as directed with water.',
      prescribedBy: input.prescribedBy?.trim() || visit.doctorName,
      issuedAt: Date.now(),
    };

    const existing = this.prescriptionsByVisit.get(visit.visitId) ?? [];
    existing.unshift(record);
    this.prescriptionsByVisit.set(visit.visitId, existing);
    return record;
  }

  listPrescriptions(visitId: string): PrescriptionRecord[] {
    return [...(this.prescriptionsByVisit.get(visitId) ?? [])];
  }

  // --- Clinical SOAP Note Summary (powered by `onTranscriptReady`) ---

  handleTranscriptReady(transcript: TranscriptDocument): SoapNoteSummary {
    const visit = this.getOrCreateVisit(transcript.roomId);
    const patientLines = transcript.segments
      .filter((s) => s.role === 'patient')
      .map((s) => s.text);
    const doctorLines = transcript.segments
      .filter((s) => s.role === 'doctor')
      .map((s) => s.text);
    const prescriptions = this.listPrescriptions(visit.visitId);

    const subjective =
      patientLines.length > 0
        ? `Patient (${visit.patientName}) reports: ${patientLines.join(' ')}`
        : `Chief complaint: ${visit.patientChart.chiefComplaint}.`;

    const objective = [
      `Telehealth audio/video encounter (${visit.department}).`,
      `Known allergies: ${visit.patientChart.allergies.map((a) => `${a.substance} (${a.severity})`).join(', ') || 'NKDA'}.`,
      `Recent labs reviewed: ${visit.patientChart.recentLabs.map((l) => `${l.testName} ${l.value}`).join('; ')}.`,
    ].join(' ');

    const assessment =
      doctorLines.length > 0
        ? `Clinician observations: ${doctorLines.join(' ')}`
        : `Clinical evaluation completed for ${visit.patientChart.chiefComplaint.toLowerCase()}.`;

    const planItems: string[] = [];
    if (prescriptions.length > 0) {
      planItems.push(
        `Issued e-prescriptions: ${prescriptions
          .map((rx) => `${rx.medication} ${rx.dosage} (${rx.frequency}, ${rx.duration})`)
          .join('; ')}.`,
      );
    }
    planItems.push(
      'Continue home vitals monitoring and follow up in 2 weeks or sooner if symptoms worsen.',
    );

    const summary: SoapNoteSummary = {
      visitId: visit.visitId,
      recordingId: transcript.recordingId,
      generatedAt: Date.now(),
      provider: transcript.provider,
      ...(transcript.language ? { language: transcript.language } : {}),
      segmentCount: transcript.segments.length,
      subjective,
      objective,
      assessment,
      plan: planItems.join(' '),
      transcriptFullText: transcript.fullText,
    };

    this.summariesByVisit.set(visit.visitId, summary);
    return summary;
  }

  getVisitSummary(visitId: string): SoapNoteSummary | null {
    return this.summariesByVisit.get(visitId) ?? null;
  }

  recordAuditEvent(event: AuditEvent): void {
    this.auditEvents.push(event);
    if (this.auditEvents.length > 500) {
      this.auditEvents.shift();
    }
  }

  listAuditEvents(visitId?: string): AuditEvent[] {
    if (!visitId) return [...this.auditEvents];
    return this.auditEvents.filter((e) => e.roomId === visitId);
  }

  private sign(encodedPayload: string): string {
    return crypto
      .createHmac('sha256', this.secret)
      .update(encodedPayload)
      .digest('base64url');
  }
}
