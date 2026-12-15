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

export interface SoapNoteSummary {
  readonly visitId: string;
  readonly recordingId: string;
  readonly generatedAt: number;
  readonly provider: string;
  readonly segmentCount: number;
  readonly subjective: string;
  readonly objective: string;
  readonly assessment: string;
  readonly plan: string;
  readonly transcriptFullText: string;
}

function normalizeBase(apiBaseUrl: string): string {
  return apiBaseUrl.trim().replace(/\/+$/, '');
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
  params: { role: TelemedRole; displayName?: string },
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

export async function fetchOrSimulateSummary(
  apiBaseUrl: string,
  visitId: string,
  simulateIfMissing = false,
  authToken?: string,
): Promise<SoapNoteSummary | null> {
  const base = normalizeBase(apiBaseUrl);
  const res = await fetch(`${base}/api/visits/${encodeURIComponent(visitId)}/summary`, {
    headers: buildAuthHeaders(authToken),
  });
  if (res.ok) {
    const data = (await res.json()) as { summary: SoapNoteSummary };
    return data.summary;
  }
  if (simulateIfMissing && res.status === 404) {
    const simRes = await fetch(
      `${base}/api/visits/${encodeURIComponent(visitId)}/simulate-transcript`,
      {
        method: 'POST',
        headers: buildAuthHeaders(authToken),
      },
    );
    if (simRes.ok) {
      const data = (await simRes.json()) as { summary: SoapNoteSummary };
      return data.summary;
    }
  }
  return null;
}
