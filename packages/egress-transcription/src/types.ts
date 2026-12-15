import type { SttProvider } from '@scriptechn/meet-protocol';

export interface TranscriptionLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface TranscriptionPipelineConfig {
  /** Pluggable Speech-to-Text provider (OpenAI Whisper, Deepgram, Mock, or custom) */
  sttProvider: SttProvider;
  /** Maximum concurrent per-track STT requests (default 4) */
  concurrency?: number;
  /** Default language hint (ISO-639-1, e.g. 'en', 'ar') when caller does not specify one */
  defaultLanguageHint?: string;
  logger?: TranscriptionLogger;
}

export interface ManifestPeer {
  peerId: string;
  participantId?: string;
  displayName?: string;
  role?: string;
}

export interface ManifestTrack {
  trackId: string;
  peerId: string;
  kind?: 'audio' | 'video' | string;
  source?: string;
  file?: string;
  path?: string;
  key?: string;
  mimeType?: string;
  startedAt?: number | string;
  offsetMs?: number;
}

export interface RecordingManifest {
  recordingId?: string;
  roomId?: string;
  startedAt?: number | string;
  peers?: ManifestPeer[] | Record<string, Omit<ManifestPeer, 'peerId'> & { peerId?: string }>;
  tracks?: ManifestTrack[];
}

export interface RecordingEventLine {
  type?: string;
  event?: string;
  timestamp?: number | string;
  ts?: number | string;
  startedAt?: number | string;
  offsetMs?: number;
  trackOffsetMs?: number;
  peerId?: string;
  participantId?: string;
  displayName?: string;
  role?: string;
  trackId?: string;
  kind?: string;
  source?: string;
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
