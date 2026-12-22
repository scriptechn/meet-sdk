import type { TranscriptSegment } from '@scriptechn/meet-protocol';

export type TelemedRole = 'doctor' | 'patient';

export type VisitRecordingStatus =
  | 'idle'
  | 'recording'
  | 'composing'
  | 'transcribing'
  | 'ready'
  | 'failed';

export interface PatientAllergy {
  readonly substance: string;
  readonly reaction: string;
  readonly severity: 'mild' | 'moderate' | 'severe';
}

export interface PatientMedication {
  readonly name: string;
  readonly dosage: string;
  readonly frequency: string;
  readonly startedAt: string;
}

export interface PatientLabResult {
  readonly testName: string;
  readonly value: string;
  readonly referenceRange: string;
  readonly collectedAt: string;
  readonly flag?: 'normal' | 'high' | 'low';
}

export interface PatientChart {
  readonly mrn: string;
  readonly patientName: string;
  readonly age: number;
  readonly sex: string;
  readonly chiefComplaint: string;
  readonly allergies: readonly PatientAllergy[];
  readonly medications: readonly PatientMedication[];
  readonly recentLabs: readonly PatientLabResult[];
}

export interface VisitRecord {
  readonly visitId: string;
  readonly title: string;
  readonly department: string;
  readonly scheduledAt: string;
  readonly doctorName: string;
  readonly patientName: string;
  readonly patientChart: PatientChart;
}

export interface VisitTokenPayload {
  readonly visitId: string;
  readonly participantId: string;
  readonly displayName: string;
  readonly role: TelemedRole;
  readonly lobby?: boolean;
  readonly iat: number;
  readonly exp: number;
}

export interface MintedVisitToken {
  readonly token: string;
  readonly visitId: string;
  readonly participantId: string;
  readonly displayName: string;
  readonly role: TelemedRole;
  readonly expiresAt: number;
  readonly wsPath: string;
}

export interface CreatePrescriptionInput {
  readonly medication: string;
  readonly dosage: string;
  readonly frequency: string;
  readonly duration?: string;
  readonly instructions?: string;
  readonly prescribedBy?: string;
}

export interface PrescriptionRecord {
  readonly prescriptionId: string;
  readonly visitId: string;
  readonly medication: string;
  readonly dosage: string;
  readonly frequency: string;
  readonly duration: string;
  readonly instructions: string;
  readonly prescribedBy: string;
  readonly issuedAt: number;
}

export interface VisitRecordingRecord {
  readonly recordingId: string;
  readonly visitId: string;
  readonly status: Exclude<VisitRecordingStatus, 'idle'>;
  readonly prefix: string;
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly durationMs?: number;
  readonly sizeBytes?: number;
  readonly failReason?: string;
  readonly compositeKey?: string;
  readonly mixedAudioKey?: string;
  readonly audioKey?: string;
  readonly thumbnailKey?: string;
  readonly manifestKey?: string;
  readonly eventsKey?: string;
  readonly transcriptKey?: string;
}

export interface VisitRecordingWithUrls extends VisitRecordingRecord {
  readonly id: string;
  readonly label: string;
  readonly fileName: string;
  readonly key?: string;
  readonly kind: 'video' | 'audio' | 'composite';
  readonly mimeType?: string;
  readonly size?: number;
  readonly url?: string;
  readonly downloadUrl?: string;
  readonly compositeUrl?: string;
  readonly audioUrl?: string;
  readonly thumbnailUrl?: string;
  readonly manifestUrl?: string;
  readonly transcriptUrl?: string;
  readonly urlsExpiresAt?: number;
}

export interface SoapNoteSummary {
  readonly visitId: string;
  readonly recordingId: string;
  readonly generatedAt: number;
  readonly provider: string;
  readonly summarizerModel?: string;
  readonly language?: string;
  readonly segmentCount: number;
  readonly subjective: string;
  readonly objective: string;
  readonly assessment: string;
  readonly plan: string;
  readonly transcriptFullText: string;
  readonly segments?: readonly TranscriptSegment[];
}

export interface VisitSummaryTranscript {
  readonly recordingId?: string;
  readonly provider?: string;
  readonly language?: string;
  readonly generatedAt?: number;
  readonly segments: readonly TranscriptSegment[];
  readonly fullText?: string;
}

export interface VisitSummaryResponse {
  readonly status: VisitRecordingStatus;
  readonly summary: SoapNoteSummary | null;
  readonly recordings: readonly VisitRecordingWithUrls[];
  readonly segments: readonly TranscriptSegment[];
  readonly transcript: VisitSummaryTranscript | null;
  readonly failReason?: string;
}
