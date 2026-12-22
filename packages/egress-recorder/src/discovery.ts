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
/**
 * `scriptechn/mediasoup-recorder:1` scopes Redis pub/sub channels by DB number: `<db>:recording-events`.
 * With default `REDIS_DB=0`, the channel is `0:recording-events`.
 */
export const DEFAULT_RECORDING_EVENTS_CHANNEL = '0:recording-events';
export const LEGACY_RECORDING_EVENTS_CHANNEL = 'recording-events';

interface RawRecorderEntry {
  id?: string;
  host?: string;
  port?: number | string;
  tls?: boolean;
  load?: number | string;
}

export function parseRedisDbFromUrl(redisUrl?: string): number {
  if (!redisUrl?.trim()) return 0;
  try {
    const parsed = new URL(redisUrl.trim());
    const dbPart = parsed.pathname.replace(/^\/+/, '').split('/')[0];
    if (dbPart && /^\d+$/.test(dbPart)) {
      return Number.parseInt(dbPart, 10);
    }
  } catch {
    // Ignore malformed URL and fall back to DB 0
  }
  return 0;
}

/**
 * Resolves the Redis Pub/Sub channels to subscribe to for recording status events.
 * By default subscribes to BOTH `<db>:recording-events` (real `mediasoup-recorder:1`)
 * and bare `recording-events` for backwards compatibility.
 */
export function resolveRecordingEventsChannels(
  config: Pick<RecorderEgressConfig, 'recordingEventsChannel' | 'redisDb' | 'redisUrl'>,
): string[] {
  if (config.recordingEventsChannel?.trim()) {
    return [config.recordingEventsChannel.trim()];
  }
  const db =
    typeof config.redisDb === 'number' && Number.isInteger(config.redisDb) && config.redisDb >= 0
      ? config.redisDb
      : parseRedisDbFromUrl(config.redisUrl);
  const scoped = `${db}:${LEGACY_RECORDING_EVENTS_CHANNEL}`;
  return scoped === LEGACY_RECORDING_EVENTS_CHANNEL
    ? [scoped]
    : [scoped, LEGACY_RECORDING_EVENTS_CHANNEL];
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
  const trimmed = raw.trim();
  if (trimmed === 'room_server_lost') return 'server_lost';
  if (trimmed === 'retention') return 'user';
  const parsed = RecordingStopReasonSchema.safeParse(trimmed);
  return parsed.success ? parsed.data : undefined;
}

function resolveKeyUnderPrefix(prefix: string, rawKey: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const cleanKey = rawKey.replace(/^\/+/, '');
  if (!cleanPrefix || !cleanKey) return cleanKey;
  if (cleanKey === cleanPrefix || cleanKey.startsWith(`${cleanPrefix}/`)) {
    return cleanKey;
  }
  return `${cleanPrefix}/${cleanKey}`;
}

function findArtifactKey(artifacts: string[], suffix: string): string | undefined {
  return artifacts.find((a) => a === suffix || a.endsWith(`/${suffix}`));
}

/**
 * Extracts `roomId` from standard recording key prefixes when a Redis recording event
 * omits explicit `roomId` / `scopeId` (e.g. on a pod that did not start the recording):
 * - `recordings/<roomId>/<recordingId>`
 * - `<base>/recordings/<roomId>/<recordingId>`
 * - `<base>/<roomId>/recordings/<recordingId>`
 * - `<roomId>/recordings/<recordingId>`
 */
export function extractRoomIdFromPrefix(prefix: string, recordingId: string): string | undefined {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  if (!cleanPrefix || !recordingId) return undefined;
  const segments = cleanPrefix.split('/').filter(Boolean);
  const len = segments.length;
  if (len < 3) return undefined;

  const last = segments[len - 1];
  if (last !== recordingId) return undefined;

  // Format: [..., roomId, 'recordings', recordingId]
  if (segments[len - 2] === 'recordings' && segments[len - 3] && segments[len - 3] !== 'recordings') {
    return segments[len - 3];
  }
  // Format: [..., 'recordings', roomId, recordingId]
  if (segments[len - 3] === 'recordings' && segments[len - 2] && segments[len - 2] !== 'recordings') {
    return segments[len - 2];
  }
  return undefined;
}

/**
 * Normalizes raw `<db>:recording-events` Redis messages or Socket.IO `captureEnded` notifications
 * from `scriptechn/mediasoup-recorder:1` into a strict `RecordingArtifact` matching
 * `@scriptechn/meet-protocol`.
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

  const prefix = String(raw.prefix ?? fallback?.prefix ?? '').replace(/^\/+|\/+$/g, '');
  const rawMetadata =
    raw.metadata && typeof raw.metadata === 'object'
      ? (raw.metadata as Record<string, unknown>)
      : undefined;
  const explicitRoomId = String(
    raw.roomId ??
      raw.room_id ??
      raw.scopeId ??
      raw.scope_id ??
      rawMetadata?.roomId ??
      rawMetadata?.room_id ??
      fallback?.roomId ??
      '',
  ).trim();
  const roomId =
    (explicitRoomId && explicitRoomId !== 'unknown' ? explicitRoomId : undefined) ??
    extractRoomIdFromPrefix(prefix, recordingId) ??
    'unknown';

  const rawArtifacts = Array.isArray(raw.artifacts)
    ? raw.artifacts.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
    : [];
  const artifacts = rawArtifacts.map((a) => resolveKeyUnderPrefix(prefix, a.trim()));

  const explicitFailReason =
    typeof raw.failReason === 'string' && raw.failReason.trim()
      ? raw.failReason.trim()
      : typeof raw.fail_reason === 'string' && raw.fail_reason.trim()
        ? raw.fail_reason.trim()
        : undefined;

  const rawError =
    typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim() : undefined;

  const failDetail =
    typeof raw.failDetail === 'string' && raw.failDetail.trim()
      ? raw.failDetail.trim()
      : typeof raw.fail_detail === 'string' && raw.fail_detail.trim()
        ? raw.fail_detail.trim()
        : undefined;

  const rawReason =
    typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : undefined;

  const status = normalizeStatus(
    raw.status ?? raw.event ?? raw.state,
    Boolean(explicitFailReason || rawError || failDetail),
  );
  const stopReason = normalizeStopReason(raw.stopReason ?? raw.stop_reason ?? rawReason);

  let baseFailReason = explicitFailReason;
  if (!baseFailReason) {
    if (status === 'failed' && rawReason && rawError && rawError !== rawReason) {
      baseFailReason = rawError.includes(rawReason) ? rawError : `${rawReason}: ${rawError}`;
    } else {
      baseFailReason = rawError ?? (status === 'failed' ? rawReason : undefined);
    }
  }

  const failReason =
    baseFailReason && failDetail && !baseFailReason.includes(failDetail)
      ? `${baseFailReason}: ${failDetail}`
      : (baseFailReason ?? failDetail);

  const startedAtRaw = Number(raw.startedAt ?? raw.started_at ?? fallback?.startedAt ?? Date.now());
  const startedAt = Number.isFinite(startedAtRaw) ? Math.round(startedAtRaw) : Date.now();

  const completedAtRaw =
    raw.completedAt ?? raw.completed_at ?? raw.endedAt ?? raw.ended_at ?? raw.at;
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

  const explicitOrFound = (
    camelKey: unknown,
    snakeKey: unknown,
    suffixes: readonly string[],
  ): string | undefined => {
    const explicit =
      typeof camelKey === 'string' && camelKey.trim()
        ? camelKey.trim()
        : typeof snakeKey === 'string' && snakeKey.trim()
          ? snakeKey.trim()
          : undefined;
    if (explicit) return resolveKeyUnderPrefix(prefix, explicit);
    for (const suffix of suffixes) {
      const found = findArtifactKey(artifacts, suffix);
      if (found) return found;
    }
    return undefined;
  };

  const manifestKey = explicitOrFound(raw.manifestKey, raw.manifest_key, ['manifest.json']);
  const eventsKey = explicitOrFound(raw.eventsKey, raw.events_key, ['events.jsonl']);
  const compositeKey = explicitOrFound(raw.compositeKey, raw.composite_key, [
    'composite.mp4',
    'composite.webm',
  ]);
  const mixedAudioKey = explicitOrFound(raw.mixedAudioKey, raw.mixed_audio_key, [
    'audio.m4a',
    'mixed.ogg',
    'mixed.mp3',
    'mixed.webm',
  ]);
  const thumbnailKey = explicitOrFound(raw.thumbnailKey, raw.thumbnail_key, [
    'thumbnail.jpg',
    'thumbnail.png',
  ]);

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
