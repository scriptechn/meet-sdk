import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  ALL_PERMISSIONS,
  type ChatMessage,
  type Permission,
  type RecordingArtifact,
  type TranscriptDocument,
  type TranscriptSegment,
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
  VisitRecordingRecord,
  VisitRecordingStatus,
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
const PLAN_SENTENCE_PATTERN =
  /\b(continue|keep|start|stop|increase|decrease|adjust|prescribe|refill|follow[\s-]?up|monitor|track|schedule|take|hydrate|hydration|return|recheck|avoid|labs?|check)\b/i;

function formatDurationHuman(durationMs?: number): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins === 0) return `${secs}s`;
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveChatCompletionsUrl(baseUrl?: string): string {
  const base = (baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (base.endsWith('/chat/completions')) return base;
  if (base.endsWith('/v1')) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

function resolveKeyUnderPrefix(prefix: string, fileName: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const cleanFile = fileName.replace(/^\/+/, '');
  if (!cleanPrefix) return cleanFile;
  if (cleanFile === cleanPrefix || cleanFile.startsWith(`${cleanPrefix}/`)) {
    return cleanFile;
  }
  return `${cleanPrefix}/${cleanFile}`;
}

function findArtifactKey(
  artifacts: readonly string[] | undefined,
  prefix: string,
  candidates: readonly string[],
): string | undefined {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return undefined;
  for (const candidate of candidates) {
    const lowerCandidate = candidate.toLowerCase();
    const matched = artifacts.find((entry) => {
      const lower = entry.trim().toLowerCase();
      return lower === lowerCandidate || lower.endsWith(`/${lowerCandidate}`);
    });
    if (matched) {
      return resolveKeyUnderPrefix(prefix, matched.trim());
    }
  }
  return undefined;
}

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
  private readonly segmentsByVisit = new Map<string, TranscriptSegment[]>();
  private readonly recordingStatusByVisit = new Map<string, VisitRecordingStatus>();
  private readonly recordingFailureByVisit = new Map<string, string>();
  private readonly recordingsByVisit = new Map<string, VisitRecordingRecord[]>();
  private readonly visitIdByRecordingId = new Map<string, string>();
  private readonly auditEvents: AuditEvent[] = [];
  private llmFetchImpl: typeof fetch = fetch;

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

  /** Overrides the `fetch` implementation used for external LLM SOAP refinement (primarily for tests). */
  setLlmFetch(fetchImpl?: typeof fetch): void {
    this.llmFetchImpl = fetchImpl ?? fetch;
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
      lobby?: boolean;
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
      ...(params.lobby && params.role === 'patient' ? { lobby: true } : {}),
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

    const authorizedParticipant = {
      // Stable per person, so joining from a second device replaces the first
      peerId: `peer-${payload.participantId}`,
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

    if (payload.lobby && !ctx.isResume) {
      return {
        lobby: true,
        participant: authorizedParticipant,
      };
    }

    return authorizedParticipant;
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

  // --- Recording & Transcription Lifecycle Tracking ---

  getRecordingStatus(visitId: string): VisitRecordingStatus {
    const existing = this.recordingStatusByVisit.get(visitId);
    if (existing) return existing;
    return this.summariesByVisit.has(visitId) ? 'ready' : 'idle';
  }

  getRecordingFailure(visitId: string): string | undefined {
    return this.recordingFailureByVisit.get(visitId);
  }

  listVisitRecordings(visitId: string): VisitRecordingRecord[] {
    return [...(this.recordingsByVisit.get(visitId) ?? [])];
  }

  getVisitSegments(visitId: string): TranscriptSegment[] {
    return [...(this.segmentsByVisit.get(visitId) ?? [])];
  }

  private resolveVisitId(roomId?: string, recordingId?: string): string | null {
    const cleanRoom = roomId?.trim();
    if (cleanRoom && cleanRoom !== 'unknown') return cleanRoom;
    if (recordingId) {
      const mapped = this.visitIdByRecordingId.get(recordingId);
      if (mapped) return mapped;
    }
    return null;
  }

  private upsertRecordingRecord(record: VisitRecordingRecord): VisitRecordingRecord {
    this.visitIdByRecordingId.set(record.recordingId, record.visitId);
    const list = this.recordingsByVisit.get(record.visitId) ?? [];
    const idx = list.findIndex((r) => r.recordingId === record.recordingId);
    const normalizedAudioKey = record.mixedAudioKey ?? record.audioKey;
    const normalizedRecord: VisitRecordingRecord = {
      ...record,
      ...(normalizedAudioKey
        ? { mixedAudioKey: normalizedAudioKey, audioKey: normalizedAudioKey }
        : {}),
    };
    if (idx >= 0) {
      const prev = list[idx]!;
      const mergedAudioKey =
        normalizedRecord.mixedAudioKey ??
        normalizedRecord.audioKey ??
        prev.mixedAudioKey ??
        prev.audioKey;
      const merged: VisitRecordingRecord = {
        ...prev,
        ...normalizedRecord,
        prefix: normalizedRecord.prefix || prev.prefix,
        compositeKey: normalizedRecord.compositeKey ?? prev.compositeKey,
        ...(mergedAudioKey
          ? { mixedAudioKey: mergedAudioKey, audioKey: mergedAudioKey }
          : {}),
        thumbnailKey: normalizedRecord.thumbnailKey ?? prev.thumbnailKey,
        manifestKey: normalizedRecord.manifestKey ?? prev.manifestKey,
        eventsKey: normalizedRecord.eventsKey ?? prev.eventsKey,
        transcriptKey: normalizedRecord.transcriptKey ?? prev.transcriptKey,
        durationMs: normalizedRecord.durationMs ?? prev.durationMs,
        sizeBytes: normalizedRecord.sizeBytes ?? prev.sizeBytes,
        completedAt: normalizedRecord.completedAt ?? prev.completedAt,
      };
      list[idx] = merged;
      this.recordingsByVisit.set(record.visitId, list);
      return merged;
    }
    list.unshift(normalizedRecord);
    this.recordingsByVisit.set(record.visitId, list);
    return normalizedRecord;
  }

  onRecordingStarted(visitId: string, recordingId: string, prefix = '', startedAt = Date.now()): void {
    const visit = this.getOrCreateVisit(visitId);
    this.recordingFailureByVisit.delete(visit.visitId);
    this.recordingStatusByVisit.set(visit.visitId, 'recording');
    this.upsertRecordingRecord({
      recordingId,
      visitId: visit.visitId,
      status: 'recording',
      prefix,
      startedAt,
    });
  }

  onRecordingComposing(input: {
    recordingId: string;
    roomId?: string;
    prefix?: string;
    startedAt?: number;
    durationMs?: number;
    manifestKey?: string;
    eventsKey?: string;
  }): void {
    const visitId = this.resolveVisitId(input.roomId, input.recordingId);
    if (!visitId) return;
    const visit = this.getOrCreateVisit(visitId);
    const existing = (this.recordingsByVisit.get(visit.visitId) ?? []).find(
      (r) => r.recordingId === input.recordingId,
    );
    if (existing?.status === 'ready') {
      // Never regress an already-composed ready recording back to 'composing'
      return;
    }
    this.recordingStatusByVisit.set(visit.visitId, 'composing');
    this.upsertRecordingRecord({
      recordingId: input.recordingId,
      visitId: visit.visitId,
      status: 'composing',
      prefix: input.prefix ?? '',
      startedAt: input.startedAt ?? Date.now(),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.manifestKey ? { manifestKey: input.manifestKey } : {}),
      ...(input.eventsKey ? { eventsKey: input.eventsKey } : {}),
    });
  }

  onRecordingComplete(
    artifact: RecordingArtifact & { audioKey?: string; sizeBytes?: number },
    options?: { expectingTranscription?: boolean },
  ): VisitRecordingRecord | null {
    const visitId = this.resolveVisitId(artifact.roomId, artifact.recordingId);
    if (!visitId) return null;
    const visit = this.getOrCreateVisit(visitId);
    const expectingTranscription = options?.expectingTranscription ?? true;
    const existingSummary = this.summariesByVisit.get(visit.visitId);
    const alreadyTranscribedThisRecording =
      existingSummary?.recordingId === artifact.recordingId;
    const visitStatus: Exclude<VisitRecordingStatus, 'idle'> =
      expectingTranscription && !alreadyTranscribedThisRecording
        ? 'transcribing'
        : 'ready';

    this.recordingFailureByVisit.delete(visit.visitId);
    this.recordingStatusByVisit.set(visit.visitId, visitStatus);

    const compositeKey =
      artifact.compositeKey?.trim() ||
      findArtifactKey(artifact.artifacts, artifact.prefix, ['composite.mp4']);
    const resolvedAudioKey =
      artifact.mixedAudioKey?.trim() ||
      artifact.audioKey?.trim() ||
      findArtifactKey(artifact.artifacts, artifact.prefix, [
        'audio.m4a',
        'mixed_audio.m4a',
        'audio.ogg',
        'audio.webm',
      ]);
    const thumbnailKey =
      artifact.thumbnailKey?.trim() ||
      findArtifactKey(artifact.artifacts, artifact.prefix, ['thumbnail.jpg', 'thumbnail.png']);
    const manifestKey =
      artifact.manifestKey?.trim() ||
      findArtifactKey(artifact.artifacts, artifact.prefix, ['manifest.json']);
    const eventsKey =
      artifact.eventsKey?.trim() ||
      findArtifactKey(artifact.artifacts, artifact.prefix, ['events.jsonl']);

    // Recording playback is decoupled from transcription: mark the recording itself
    // immediately `'ready'` so clients can play/download composite.mp4 or audio.m4a
    // while the visit summary status is still `'transcribing'`.
    return this.upsertRecordingRecord({
      recordingId: artifact.recordingId,
      visitId: visit.visitId,
      status: 'ready',
      prefix: artifact.prefix,
      startedAt: artifact.startedAt,
      completedAt: artifact.completedAt ?? Date.now(),
      ...(artifact.durationMs !== undefined ? { durationMs: artifact.durationMs } : {}),
      ...(artifact.sizeBytes !== undefined ? { sizeBytes: artifact.sizeBytes } : {}),
      ...(compositeKey ? { compositeKey } : {}),
      ...(resolvedAudioKey ? { mixedAudioKey: resolvedAudioKey, audioKey: resolvedAudioKey } : {}),
      ...(thumbnailKey ? { thumbnailKey } : {}),
      ...(manifestKey ? { manifestKey } : {}),
      ...(eventsKey ? { eventsKey } : {}),
    });
  }

  onTranscriptionFailed(
    artifact: Pick<RecordingArtifact, 'recordingId'> & {
      roomId?: string;
      prefix?: string;
      startedAt?: number;
      completedAt?: number;
      failReason?: string;
    },
  ): void {
    const visitId = this.resolveVisitId(artifact.roomId, artifact.recordingId);
    if (!visitId) return;
    const visit = this.getOrCreateVisit(visitId);
    const reason = artifact.failReason?.trim() || 'Transcription failed';

    this.recordingFailureByVisit.set(visit.visitId, reason);
    this.recordingStatusByVisit.set(visit.visitId, 'failed');

    // Keep an already-ready recording playable/downloadable even if STT fails.
    const existing = (this.recordingsByVisit.get(visit.visitId) ?? []).find(
      (r) => r.recordingId === artifact.recordingId,
    );
    if (
      existing &&
      existing.status === 'ready' &&
      (existing.compositeKey || existing.mixedAudioKey || existing.audioKey)
    ) {
      return;
    }

    this.upsertRecordingRecord({
      recordingId: artifact.recordingId,
      visitId: visit.visitId,
      status: 'failed',
      prefix: artifact.prefix ?? '',
      startedAt: artifact.startedAt ?? Date.now(),
      completedAt: artifact.completedAt ?? Date.now(),
      failReason: reason,
    });
  }

  onRecordingFailed(
    artifact: Pick<RecordingArtifact, 'recordingId'> & {
      roomId?: string;
      prefix?: string;
      startedAt?: number;
      completedAt?: number;
      failReason?: string;
    },
  ): void {
    const visitId = this.resolveVisitId(artifact.roomId, artifact.recordingId);
    if (!visitId) return;
    const visit = this.getOrCreateVisit(visitId);
    const reason = artifact.failReason?.trim() || 'Recording or transcription failed';

    this.recordingFailureByVisit.set(visit.visitId, reason);
    this.recordingStatusByVisit.set(visit.visitId, 'failed');
    this.upsertRecordingRecord({
      recordingId: artifact.recordingId,
      visitId: visit.visitId,
      status: 'failed',
      prefix: artifact.prefix ?? '',
      startedAt: artifact.startedAt ?? Date.now(),
      completedAt: artifact.completedAt ?? Date.now(),
      failReason: reason,
    });
  }

  // --- Clinical SOAP Note Summary (powered by `onTranscriptReady` + optional LLM) ---

  private synthesizeSoapFromTranscript(
    visit: VisitRecord,
    transcript: TranscriptDocument,
    prescriptions: readonly PrescriptionRecord[],
  ): SoapNoteSummary {
    const patientLines: string[] = [];
    const doctorLines: string[] = [];
    const otherLines: string[] = [];

    for (const seg of transcript.segments) {
      const text = seg.text.trim();
      if (!text) continue;
      if (seg.role === 'patient') {
        patientLines.push(text);
      } else if (seg.role === 'doctor') {
        doctorLines.push(text);
      } else {
        otherLines.push(`${seg.displayName}: ${text}`);
      }
    }

    const matchingRecording = (this.recordingsByVisit.get(visit.visitId) ?? []).find(
      (r) => r.recordingId === transcript.recordingId,
    );
    const inferredDurationMs =
      matchingRecording?.durationMs ??
      (transcript.segments.length > 0
        ? Math.max(...transcript.segments.map((s) => s.endMs))
        : undefined);
    const durationText = formatDurationHuman(inferredDurationMs);

    const subjectiveParts: string[] = [];
    if (patientLines.length > 0) {
      subjectiveParts.push(`Patient (${visit.patientName}) reports: ${patientLines.join(' ')}`);
    } else if (otherLines.length > 0) {
      subjectiveParts.push(`Recorded consultation statements: ${otherLines.join(' ')}`);
    } else {
      subjectiveParts.push(`Chief complaint: ${visit.patientChart.chiefComplaint}.`);
    }
    if (patientLines.length > 0 && visit.patientChart.chiefComplaint) {
      subjectiveParts.push(`Scheduled chief complaint: ${visit.patientChart.chiefComplaint}.`);
    }

    const objectiveParts: string[] = [
      `Telehealth audio/video encounter (${visit.department}${durationText ? `, duration ${durationText}` : ''}, ${transcript.segments.length} transcribed segments via ${transcript.provider}).`,
      `Patient demographics: ${visit.patientChart.age}yo ${visit.patientChart.sex} (MRN ${visit.patientChart.mrn}).`,
      `Known allergies: ${visit.patientChart.allergies.map((a) => `${a.substance} (${a.severity})`).join(', ') || 'NKDA'}.`,
      `Active medications: ${visit.patientChart.medications.map((m) => `${m.name} ${m.dosage} ${m.frequency}`).join('; ') || 'None documented'}.`,
      `Recent labs reviewed: ${visit.patientChart.recentLabs.map((l) => `${l.testName} ${l.value}${l.flag && l.flag !== 'normal' ? ` [${l.flag}]` : ''}`).join('; ')}.`,
    ];

    const assessment =
      doctorLines.length > 0
        ? `Clinician (${visit.doctorName}) assessment: ${doctorLines.join(' ')}`
        : otherLines.length > 0
          ? `Clinical review completed based on recorded consultation (${visit.patientChart.chiefComplaint}).`
          : `Clinical evaluation completed for ${visit.patientChart.chiefComplaint.toLowerCase()}.`;

    // Extract doctor's spoken action/plan directives
    const spokenPlanSentences = doctorLines
      .flatMap((line) => splitSentences(line))
      .filter((sentence) => PLAN_SENTENCE_PATTERN.test(sentence));

    const planItems: string[] = [];
    if (spokenPlanSentences.length > 0) {
      planItems.push(`Clinician plan: ${spokenPlanSentences.join(' ')}`);
    }
    if (prescriptions.length > 0) {
      planItems.push(
        `Issued e-prescriptions: ${prescriptions
          .map((rx) => `${rx.medication} ${rx.dosage} (${rx.frequency}, ${rx.duration})`)
          .join('; ')}.`,
      );
    }
    if (!spokenPlanSentences.some((s) => /follow[\s-]?up|weeks?|return/i.test(s))) {
      planItems.push(
        'Continue home vitals monitoring and follow up in 2 weeks or sooner if symptoms worsen.',
      );
    }

    return {
      visitId: visit.visitId,
      recordingId: transcript.recordingId,
      generatedAt: Date.now(),
      provider: transcript.provider,
      ...(transcript.language ? { language: transcript.language } : {}),
      segmentCount: transcript.segments.length,
      subjective: subjectiveParts.join(' '),
      objective: objectiveParts.join(' '),
      assessment,
      plan: planItems.join(' '),
      transcriptFullText: transcript.fullText,
      segments: [...transcript.segments],
    };
  }

  private async refineSoapWithLlm(
    visit: VisitRecord,
    transcript: TranscriptDocument,
    prescriptions: readonly PrescriptionRecord[],
    fallback: SoapNoteSummary,
  ): Promise<SoapNoteSummary | null> {
    const apiKey = (process.env.LLM_API_KEY || process.env.OPENAI_API_KEY)?.trim();
    if (!apiKey || !transcript.fullText.trim()) {
      return null;
    }

    const model = process.env.LLM_MODEL?.trim() || 'gpt-4o-mini';
    const endpoint = resolveChatCompletionsUrl(process.env.LLM_API_BASE_URL);

    const chartContext = {
      department: visit.department,
      doctorName: visit.doctorName,
      patient: {
        name: visit.patientName,
        age: visit.patientChart.age,
        sex: visit.patientChart.sex,
        chiefComplaint: visit.patientChart.chiefComplaint,
        allergies: visit.patientChart.allergies,
        medications: visit.patientChart.medications,
        recentLabs: visit.patientChart.recentLabs,
      },
      issuedPrescriptions: prescriptions.map((rx) => ({
        medication: rx.medication,
        dosage: rx.dosage,
        frequency: rx.frequency,
        duration: rx.duration,
        instructions: rx.instructions,
      })),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      const response = await this.llmFetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content:
                'You are a clinical medical scribe. Generate a concise, accurate SOAP note grounded strictly in the provided telemedicine transcript, patient chart context, and issued prescriptions. Do not invent facts. Respond ONLY with a valid JSON object containing exactly four non-empty string keys: "subjective", "objective", "assessment", and "plan".',
            },
            {
              role: 'user',
              content: `Patient Chart & Prescriptions:\n${JSON.stringify(chartContext)}\n\nVerbatim Consultation Transcript:\n${transcript.fullText}`,
            },
          ],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        return null;
      }

      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const rawContent = payload.choices?.[0]?.message?.content?.trim();
      if (!rawContent) return null;

      // Strip accidental markdown code fences if a non-OpenAI compatible model wraps JSON
      const cleanJson = rawContent
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      const parsed = JSON.parse(cleanJson) as Partial<
        Record<'subjective' | 'objective' | 'assessment' | 'plan', unknown>
      >;

      if (
        typeof parsed.subjective !== 'string' ||
        !parsed.subjective.trim() ||
        typeof parsed.objective !== 'string' ||
        !parsed.objective.trim() ||
        typeof parsed.assessment !== 'string' ||
        !parsed.assessment.trim() ||
        typeof parsed.plan !== 'string' ||
        !parsed.plan.trim()
      ) {
        return null;
      }

      return {
        ...fallback,
        generatedAt: Date.now(),
        summarizerModel: model,
        subjective: parsed.subjective.trim(),
        objective: parsed.objective.trim(),
        assessment: parsed.assessment.trim(),
        plan: parsed.plan.trim(),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async handleTranscriptReady(transcript: TranscriptDocument): Promise<SoapNoteSummary> {
    const visit = this.getOrCreateVisit(transcript.roomId);
    const prescriptions = this.listPrescriptions(visit.visitId);

    // Synchronously persist the rich real-transcript SOAP synthesis BEFORE any async LLM call
    // so both sync callers and offline/fallback environments immediately have an accurate SOAP note.
    const synthesized = this.synthesizeSoapFromTranscript(visit, transcript, prescriptions);
    this.summariesByVisit.set(visit.visitId, synthesized);
    this.segmentsByVisit.set(visit.visitId, [...transcript.segments]);
    this.recordingFailureByVisit.delete(visit.visitId);
    this.recordingStatusByVisit.set(visit.visitId, 'ready');

    const existingRec = (this.recordingsByVisit.get(visit.visitId) ?? []).find(
      (r) => r.recordingId === transcript.recordingId,
    );
    if (existingRec) {
      this.upsertRecordingRecord({
        ...existingRec,
        status: 'ready',
        ...(transcript.storageKey ? { transcriptKey: transcript.storageKey } : {}),
      });
    }

    const refined = await this.refineSoapWithLlm(visit, transcript, prescriptions, synthesized);
    if (refined) {
      this.summariesByVisit.set(visit.visitId, refined);
      return refined;
    }

    return synthesized;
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
