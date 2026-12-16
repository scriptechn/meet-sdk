import type { SttProvider } from '@scriptechn/meet-protocol';

export interface TranscriptionLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface TranscriptionPipelineConfig {
  /** Pluggable Speech-to-Text provider (ElevenLabs Scribe, Deepgram, OpenAI Whisper, Mock, or custom) */
  sttProvider: SttProvider;
  /** Maximum concurrent per-track STT requests (default 4) */
  concurrency?: number;
  /** Default language hint (ISO-639-1, e.g. 'en', 'ar') when caller does not specify one */
  defaultLanguageHint?: string;
  logger?: TranscriptionLogger;
}

export interface ManifestPeer {
  peerId: string;
  /** `@scriptechn/meet-sdk` participant id */
  participantId?: string;
  /** `scriptechn/mediasoup-recorder:1` user id */
  userId?: string;
  /** `@scriptechn/meet-sdk` display name */
  displayName?: string;
  /** `scriptechn/mediasoup-recorder:1` display name */
  name?: string | null;
  picture?: string | null;
  /** `@scriptechn/meet-sdk` role */
  role?: string;
  /** `scriptechn/mediasoup-recorder:1` free-form user type (mapped from role) */
  userType?: string | null;
}

export interface ManifestTrack {
  trackId: string;
  peerId: string;
  /** `'audio' | 'video'` or `mediasoup-recorder:1`'s `'mic' | 'webcam' | 'screen'` */
  kind?: 'audio' | 'video' | 'mic' | 'webcam' | 'screen' | string;
  source?: string;
  codec?: string;
  clockRate?: number;
  file?: string;
  path?: string;
  key?: string;
  mimeType?: string;
  startedAt?: number | string;
  offsetMs?: number;
  /** `mediasoup-recorder:1`: first written frame offset in ms since recording start */
  startT?: number;
  /** `mediasoup-recorder:1`: last written frame offset in ms since recording start */
  endT?: number;
  bytes?: number;
}

export interface RecordingManifest {
  version?: number;
  recordingId?: string;
  roomId?: string;
  scopeId?: string;
  prefix?: string;
  startedAt?: number | string;
  stoppedAt?: number | string;
  durationMs?: number;
  peers?: ManifestPeer[] | Record<string, Omit<ManifestPeer, 'peerId'> & { peerId?: string }>;
  tracks?: ManifestTrack[];
  audioMix?: { file?: string };
  composite?: { file?: string; durationMs?: number };
  thumbnail?: { file?: string };
}

export interface RecordingEventLine {
  type?: string;
  event?: string;
  /** `mediasoup-recorder:1` monotonic ms since `recording.started` */
  t?: number;
  /** `mediasoup-recorder:1` sender wall-clock epoch ms */
  at?: number | string;
  timestamp?: number | string;
  ts?: number | string;
  startedAt?: number | string;
  offsetMs?: number;
  trackOffsetMs?: number;
  peerId?: string;
  participantId?: string;
  userId?: string;
  displayName?: string;
  name?: string;
  role?: string;
  userType?: string;
  trackId?: string;
  kind?: string;
  source?: string;
  codec?: string;
  file?: string;
  path?: string;
  key?: string;
  mimeType?: string;
  peers?: ManifestPeer[];
  [key: string]: unknown;
}

export interface ResolvedAudioTrack {
  trackId: string;
  peerId: string;
  participantId: string;
  displayName: string;
  role?: string;
  storageKey: string;
  mimeType: string;
  trackOffsetMs: number;
}
