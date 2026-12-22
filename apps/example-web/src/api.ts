export type TelemedRole = 'doctor' | 'patient';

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

export interface VisitTokenResponse {
  readonly token: string;
  readonly visitId: string;
  readonly participantId: string;
  readonly displayName: string;
  readonly role: TelemedRole;
  readonly expiresAt: number;
  readonly wsPath: string;
  readonly visit: VisitRecord;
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

export type VisitSummaryStatus =
  | 'idle'
  | 'none'
  | 'recording'
  | 'composing'
  | 'transcribing'
  | 'ready'
  | 'failed';

export interface VisitRecordingItem {
  readonly id?: string;
  readonly recordingId?: string;
  readonly label?: string;
  readonly name?: string;
  readonly fileName?: string;
  readonly key?: string;
  readonly kind?: 'video' | 'audio' | 'composite' | 'track' | string;
  readonly mimeType?: string;
  readonly contentType?: string;
  readonly size?: number;
  readonly durationMs?: number;
  readonly url?: string;
  readonly downloadUrl?: string;
}

export interface VisitTranscriptSegment {
  readonly id?: string;
  readonly peerId?: string;
  readonly participantId?: string;
  readonly displayName?: string;
  readonly speaker?: string;
  readonly role?: TelemedRole | string;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly text: string;
  readonly confidence?: number;
  readonly language?: string;
}

export interface VisitTranscript {
  readonly recordingId?: string;
  readonly provider?: string;
  readonly language?: string;
  readonly generatedAt?: number;
  readonly segments: readonly VisitTranscriptSegment[];
  readonly fullText?: string;
}

export interface SoapNoteSummary {
  readonly visitId: string;
  readonly recordingId: string;
  readonly generatedAt: number;
  readonly provider: string;
  readonly language?: string;
  readonly segmentCount: number;
  readonly subjective: string;
  readonly objective: string;
  readonly assessment: string;
  readonly plan: string;
  readonly transcriptFullText: string;
  readonly segments?: readonly VisitTranscriptSegment[];
}

export interface VisitSummaryResponse {
  readonly status: VisitSummaryStatus;
  readonly summary: SoapNoteSummary | null;
  readonly recordings: readonly VisitRecordingItem[];
  readonly transcript: VisitTranscript | null;
}

function normalizeBase(apiBaseUrl: string): string {
  return apiBaseUrl.trim().replace(/\/+$/, '');
}

/**
 * Validates that a recording URL is safe for inline preview and download links
 * (allows `https:`, relative `/api/...`, and local dev `http://localhost` / `127.0.0.1`).
 */
export function resolveSafeRecordingUrl(
  rawUrl: string | undefined,
  apiBaseUrl: string,
): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/api/')) {
    const base = normalizeBase(apiBaseUrl);
    return base ? `${base}${trimmed}` : trimmed;
  }
  try {
    const parsed = new URL(trimmed);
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

function normalizeTranscript(
  rawTranscript: unknown,
  summary: SoapNoteSummary | null,
): VisitTranscript | null {
  if (Array.isArray(rawTranscript)) {
    const segments = rawTranscript.filter(
      (item): item is VisitTranscriptSegment =>
        Boolean(item) && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string',
    );
    return segments.length > 0 ? { segments } : null;
  }

  if (rawTranscript && typeof rawTranscript === 'object') {
    const doc = rawTranscript as Partial<VisitTranscript>;
    const segments = Array.isArray(doc.segments) ? doc.segments : [];
    if (segments.length > 0 || (typeof doc.fullText === 'string' && doc.fullText.trim().length > 0)) {
      return {
        ...(doc.recordingId ? { recordingId: doc.recordingId } : {}),
        ...(doc.provider ? { provider: doc.provider } : {}),
        ...(doc.language ? { language: doc.language } : {}),
        ...(typeof doc.generatedAt === 'number' ? { generatedAt: doc.generatedAt } : {}),
        segments,
        ...(typeof doc.fullText === 'string' ? { fullText: doc.fullText } : {}),
      };
    }
  }

  if (summary?.segments && summary.segments.length > 0) {
    return {
      recordingId: summary.recordingId,
      provider: summary.provider,
      ...(summary.language ? { language: summary.language } : {}),
      generatedAt: summary.generatedAt,
      segments: summary.segments,
      fullText: summary.transcriptFullText,
    };
  }

  if (summary?.transcriptFullText?.trim()) {
    const parsedSegments: VisitTranscriptSegment[] = summary.transcriptFullText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, index) => {
        const sepIdx = line.indexOf(':');
        if (sepIdx > 0 && sepIdx < 60) {
          const speaker = line.slice(0, sepIdx).trim();
          const text = line.slice(sepIdx + 1).trim();
          const inferredRole: TelemedRole = /^dr\.?\s/i.test(speaker) ? 'doctor' : 'patient';
          return {
            id: `line-${index + 1}`,
            displayName: speaker,
            role: inferredRole,
            text,
          };
        }
        return {
          id: `line-${index + 1}`,
          text: line,
        };
      });

    if (parsedSegments.length > 0) {
      return {
        recordingId: summary.recordingId,
        provider: summary.provider,
        ...(summary.language ? { language: summary.language } : {}),
        generatedAt: summary.generatedAt,
        segments: parsedSegments,
        fullText: summary.transcriptFullText,
      };
    }
  }

  return null;
}

function normalizeSummaryPayload(raw: unknown): VisitSummaryResponse {
  if (!raw || typeof raw !== 'object') {
    return { status: 'none', summary: null, recordings: [], transcript: null };
  }
  const data = raw as {
    status?: VisitSummaryStatus;
    summary?: SoapNoteSummary | null;
    recordings?: readonly VisitRecordingItem[];
    transcript?: unknown;
  };
  const summary = data.summary ?? null;
  const recordings = Array.isArray(data.recordings) ? data.recordings : [];
  const transcript = normalizeTranscript(data.transcript, summary);
  const status: VisitSummaryStatus =
    data.status ?? (summary || recordings.length > 0 || transcript ? 'ready' : 'none');

  return {
    status,
    summary,
    recordings,
    transcript,
  };
}

export function resolveWsUrl(apiBaseUrl: string, wsPath = '/meet-ws'): string {
  const cleanBase = normalizeBase(apiBaseUrl);
  if (cleanBase) {
    return `${cleanBase.replace(/^http/i, 'ws')}${wsPath}`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${wsPath}`;
}

export async function requestVisitToken(
  apiBaseUrl: string,
  visitId: string,
  params: { role: TelemedRole; displayName?: string; lobby?: boolean },
): Promise<VisitTokenResponse> {
  const base = normalizeBase(apiBaseUrl);
  const res = await fetch(`${base}/api/visits/${encodeURIComponent(visitId)}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `Failed to obtain visit token (HTTP ${res.status})`);
  }
  return (await res.json()) as VisitTokenResponse;
}

function buildAuthHeaders(authToken?: string, extra?: Record<string, string>): Record<string, string> {
  return {
    ...(extra ?? {}),
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  };
}

export async function submitPrescription(
  apiBaseUrl: string,
  visitId: string,
  payload: {
    medication: string;
    dosage: string;
    frequency: string;
    duration?: string;
    instructions?: string;
    prescribedBy?: string;
  },
  authToken?: string,
): Promise<PrescriptionRecord> {
  const base = normalizeBase(apiBaseUrl);
  const res = await fetch(`${base}/api/visits/${encodeURIComponent(visitId)}/prescriptions`, {
    method: 'POST',
    headers: buildAuthHeaders(authToken, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Failed to persist prescription (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { prescription: PrescriptionRecord };
  return data.prescription;
}

export async function fetchPrescriptions(
  apiBaseUrl: string,
  visitId: string,
  authToken?: string,
): Promise<PrescriptionRecord[]> {
  const base = normalizeBase(apiBaseUrl);
  const res = await fetch(`${base}/api/visits/${encodeURIComponent(visitId)}/prescriptions`, {
    headers: buildAuthHeaders(authToken),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { prescriptions: PrescriptionRecord[] };
  return data.prescriptions ?? [];
}

export async function fetchVisitSummary(
  apiBaseUrl: string,
  visitId: string,
  authToken?: string,
): Promise<VisitSummaryResponse> {
  const base = normalizeBase(apiBaseUrl);
  const res = await fetch(`${base}/api/visits/${encodeURIComponent(visitId)}/summary`, {
    headers: buildAuthHeaders(authToken),
  });
  if (res.ok) {
    return normalizeSummaryPayload(await res.json());
  }
  if (res.status === 404) {
    return { status: 'none', summary: null, recordings: [], transcript: null };
  }
  throw new Error(`Failed to fetch visit summary (HTTP ${res.status})`);
}

export async function simulateVisitSummary(
  apiBaseUrl: string,
  visitId: string,
  authToken?: string,
): Promise<VisitSummaryResponse | null> {
  const base = normalizeBase(apiBaseUrl);
  const simRes = await fetch(
    `${base}/api/visits/${encodeURIComponent(visitId)}/simulate-transcript`,
    {
      method: 'POST',
      headers: buildAuthHeaders(authToken),
    },
  );
  if (!simRes.ok) {
    return null;
  }
  return normalizeSummaryPayload(await simRes.json());
}

export async function fetchOrSimulateSummary(
  apiBaseUrl: string,
  visitId: string,
  simulateIfMissing = false,
  authToken?: string,
): Promise<SoapNoteSummary | null> {
  const result = await fetchVisitSummary(apiBaseUrl, visitId, authToken).catch(() => null);
  if (result?.summary) {
    return result.summary;
  }
  if (simulateIfMissing) {
    const simulated = await simulateVisitSummary(apiBaseUrl, visitId, authToken);
    return simulated?.summary ?? null;
  }
  return null;
}
