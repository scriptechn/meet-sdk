import { z } from 'zod';

export const RecordingStatusSchema = z.enum([
  'idle',
  'consent_pending',
  'starting',
  'recording',
  'stopping',
  'captured',
  'composing',
  'ready',
  'failed',
]);

export type RecordingStatus = z.infer<typeof RecordingStatusSchema>;

export const RecordingStopReasonSchema = z.enum([
  'user',
  'room_closed',
  'consent_denied',
  'media_node_lost',
  'recorder_lost',
  'server_lost',
  'disk_full',
  'max_duration',
]);

export type RecordingStopReason = z.infer<typeof RecordingStopReasonSchema>;

export const RecordingConsentStateSchema = z.object({
  recordingId: z.string(),
  required: z.boolean(),
  requestedBy: z.string(),
  requestedAt: z.number().int(),
  responses: z.record(z.string(), z.enum(['accepted', 'declined'])),
});

export type RecordingConsentState = z.infer<typeof RecordingConsentStateSchema>;

export const RecordingArtifactSchema = z.object({
  recordingId: z.string(),
  roomId: z.string(),
  status: RecordingStatusSchema,
  prefix: z.string(),
  artifacts: z.array(z.string()),
  manifestKey: z.string().optional(),
  eventsKey: z.string().optional(),
  compositeKey: z.string().optional(),
  mixedAudioKey: z.string().optional(),
  thumbnailKey: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  stopReason: RecordingStopReasonSchema.optional(),
  failReason: z.string().optional(),
  startedAt: z.number().int(),
  completedAt: z.number().int().optional(),
});

export type RecordingArtifact = z.infer<typeof RecordingArtifactSchema>;

export const TranscriptSegmentSchema = z.object({
  id: z.string(),
  peerId: z.string(),
  participantId: z.string(),
  displayName: z.string(),
  role: z.string().optional(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string(),
  confidence: z.number().min(0).max(1).optional(),
  language: z.string().optional(),
});

export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;

export const TranscriptDocumentSchema = z.object({
  recordingId: z.string(),
  roomId: z.string(),
  generatedAt: z.number().int(),
  provider: z.string(),
  language: z.string().optional(),
  segments: z.array(TranscriptSegmentSchema),
  fullText: z.string(),
  storageKey: z.string().optional(),
});

export type TranscriptDocument = z.infer<typeof TranscriptDocumentSchema>;

export interface SttTrackInput {
  recordingId: string;
  roomId: string;
  peerId: string;
  participantId: string;
  displayName: string;
  role?: string;
  trackOffsetMs: number;
  mimeType: string;
  audioBytes: Uint8Array;
  languageHint?: string;
}

export interface SttProvider {
  readonly name: string;
  transcribeTrack(input: SttTrackInput): Promise<
    Array<{
      startMs: number;
      endMs: number;
      text: string;
      confidence?: number;
      language?: string;
    }>
  >;
}
