import {
  MeetProtocolError,
  RecordingArtifactSchema,
  RecordingStatusSchema,
  RecordingStopReasonSchema,
  type RecordingArtifact,
  type RecordingStatus,
  type RecordingStopReason,
} from '@scriptechn/meet-protocol';
import type {
  RecorderEgressConfig,
  RecorderEndpoint,
  RecorderRedisCommandClientLike,
} from './types.js';

export const DEFAULT_RECORDERS_HASH_KEY = 'recorders:';
export const DEFAULT_RECORDING_EVENTS_CHANNEL = 'recording-events';

interface RawRecorderEntry {
  id?: string;
  host?: string;
  port?: number | string;
  tls?: boolean;
  load?: number | string;
}

/**
 * Discovers the best recorder endpoint:
 * - Direct `config.recorderUrl` if configured.
 * - Otherwise queries Redis hash `recorders:` (`{ id, host, port, tls, load }`)
 *   and selects the healthy recorder with the lowest `load`.
 */
export async function discoverRecorderEndpoint(
  config: RecorderEgressConfig,
  cmdRedis?: RecorderRedisCommandClientLike,
): Promise<RecorderEndpoint> {
  if (config.recorderUrl?.trim()) {
    const parsed = new URL(config.recorderUrl.trim());
    const tls = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
    const port = parsed.port ? Number(parsed.port) : tls ? 443 : 80;
    return {
      id: config.recorderId?.trim() || 'direct',
      host: parsed.hostname,
      port,
      tls,
      load: 0,
      url: config.recorderUrl.trim().replace(/\/+$/, ''),
    };
  }

  if (!cmdRedis) {
    throw new MeetProtocolError(
      'RECORDING_NOT_CONFIGURED',
      'Recorder discovery requires either recorderUrl or a Redis client',
    );
  }

  const hashKey = config.recordersHashKey ?? DEFAULT_RECORDERS_HASH_KEY;
  const entries = await cmdRedis.hgetall(hashKey);
  const candidates: RecorderEndpoint[] = [];

  for (const [fieldKey, rawJson] of Object.entries(entries)) {
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as RawRecorderEntry;
      const host = parsed.host?.trim();
      const port = Number(parsed.port);
      if (!host || !Number.isFinite(port) || port <= 0) continue;

      const id = parsed.id?.trim() || fieldKey;
      const tls = Boolean(parsed.tls);
      const load = Number.isFinite(Number(parsed.load)) ? Number(parsed.load) : 0;
      const scheme = tls ? 'https' : 'http';
      candidates.push({
        id,
        host,
        port,
        tls,
        load,
        url: `${scheme}://${host}:${port}`,
      });
    } catch {
      // Skip malformed recorder entry
    }
  }

  if (candidates.length === 0) {
    throw new MeetProtocolError(
      'RECORDING_NOT_CONFIGURED',
      `No recorder instances discovered in Redis hash "${hashKey}"`,
    );
  }

  candidates.sort((a, b) => {
    if (a.load !== b.load) return a.load - b.load;
    return a.id.localeCompare(b.id);
  });

  return candidates[0]!;
}

function normalizeStatus(raw: unknown, hasFailure: boolean): RecordingStatus {
  if (typeof raw === 'string') {
    const lower = raw.toLowerCase().trim();
    const direct = RecordingStatusSchema.safeParse(lower);
    if (direct.success) return direct.data;
    if (lower === 'capture_ended' || lower === 'capture.ended' || lower === 'ended') {
      return hasFailure ? 'failed' : 'captured';
    }
    if (lower === 'completed' || lower === 'done' || lower === 'composed') {
      return 'ready';
    }
    if (lower === 'error') {
      return 'failed';
    }
  }
  return hasFailure ? 'failed' : 'captured';
}

function normalizeStopReason(raw: unknown): RecordingStopReason | undefined {
  if (typeof raw !== 'string') return undefined;
  const parsed = RecordingStopReasonSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function findArtifactKey(artifacts: string[], suffix: string): string | undefined {
  return artifacts.find((a) => a === suffix || a.endsWith(`/${suffix}`));
}

/**
 * Normalizes raw `recording-events` Redis messages or Socket.IO `captureEnded` payloads
 * into a strict `RecordingArtifact` matching `@scriptechn/meet-protocol`.
 */
export function normalizeRecordingArtifact(
  raw: Record<string, unknown>,
  fallback?: {
    recordingId?: string;
    roomId?: string;
    prefix?: string;
    startedAt?: number;
  },
): RecordingArtifact | null {
  const recordingId = String(raw.recordingId ?? raw.recording_id ?? fallback?.recordingId ?? '').trim();
  if (!recordingId) return null;

  const roomId = String(raw.roomId ?? raw.room_id ?? fallback?.roomId ?? '').trim() || 'unknown';
  const prefix = String(raw.prefix ?? fallback?.prefix ?? '').replace(/\/+$/, '');
  const artifacts = Array.isArray(raw.artifacts)
    ? raw.artifacts.filter((a): a is string => typeof a === 'string')
    : [];

  const failReason =
    typeof raw.failReason === 'string'
      ? raw.failReason
      : typeof raw.fail_reason === 'string'
        ? raw.fail_reason
        : typeof raw.error === 'string'
          ? raw.error
          : undefined;

  const status = normalizeStatus(raw.status ?? raw.event ?? raw.state, Boolean(failReason));
  const stopReason = normalizeStopReason(raw.stopReason ?? raw.stop_reason ?? raw.reason);

  const startedAtRaw = Number(raw.startedAt ?? raw.started_at ?? fallback?.startedAt ?? Date.now());
  const startedAt = Number.isFinite(startedAtRaw) ? Math.round(startedAtRaw) : Date.now();

  const completedAtRaw = raw.completedAt ?? raw.completed_at ?? raw.endedAt ?? raw.ended_at;
  const completedAt =
    completedAtRaw !== undefined && Number.isFinite(Number(completedAtRaw))
      ? Math.round(Number(completedAtRaw))
      : status === 'captured' || status === 'ready' || status === 'failed'
        ? Date.now()
        : undefined;

  const durationRaw = raw.durationMs ?? raw.duration_ms;
  const durationMs =
    durationRaw !== undefined && Number.isFinite(Number(durationRaw)) && Number(durationRaw) >= 0
      ? Math.round(Number(durationRaw))
      : completedAt !== undefined
        ? Math.max(0, completedAt - startedAt)
        : undefined;

  const manifestKey =
    (typeof raw.manifestKey === 'string' ? raw.manifestKey : undefined) ??
    (typeof raw.manifest_key === 'string' ? raw.manifest_key : undefined) ??
    findArtifactKey(artifacts, 'manifest.json');

  const eventsKey =
    (typeof raw.eventsKey === 'string' ? raw.eventsKey : undefined) ??
    (typeof raw.events_key === 'string' ? raw.events_key : undefined) ??
    findArtifactKey(artifacts, 'events.jsonl');

  const compositeKey =
    (typeof raw.compositeKey === 'string' ? raw.compositeKey : undefined) ??
    (typeof raw.composite_key === 'string' ? raw.composite_key : undefined) ??
    findArtifactKey(artifacts, 'composite.mp4') ??
    findArtifactKey(artifacts, 'composite.webm');

  const mixedAudioKey =
    (typeof raw.mixedAudioKey === 'string' ? raw.mixedAudioKey : undefined) ??
    (typeof raw.mixed_audio_key === 'string' ? raw.mixed_audio_key : undefined) ??
    findArtifactKey(artifacts, 'mixed.ogg') ??
    findArtifactKey(artifacts, 'mixed.mp3') ??
    findArtifactKey(artifacts, 'mixed.webm');

  const thumbnailKey =
    (typeof raw.thumbnailKey === 'string' ? raw.thumbnailKey : undefined) ??
    (typeof raw.thumbnail_key === 'string' ? raw.thumbnail_key : undefined) ??
    findArtifactKey(artifacts, 'thumbnail.jpg') ??
    findArtifactKey(artifacts, 'thumbnail.png');

  const parsed = RecordingArtifactSchema.safeParse({
    recordingId,
    roomId,
    status,
    prefix,
    artifacts,
    ...(manifestKey ? { manifestKey } : {}),
    ...(eventsKey ? { eventsKey } : {}),
    ...(compositeKey ? { compositeKey } : {}),
    ...(mixedAudioKey ? { mixedAudioKey } : {}),
    ...(thumbnailKey ? { thumbnailKey } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(failReason ? { failReason } : {}),
    startedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
  });

  return parsed.success ? parsed.data : null;
}
