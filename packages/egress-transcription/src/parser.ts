import type { RecordingArtifact } from '@scriptechn/meet-protocol';
import type {
  ManifestPeer,
  RecordingEventLine,
  RecordingManifest,
  ResolvedAudioTrack,
} from './types.js';

const AUDIO_EXTENSIONS: Record<string, string> = {
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function toEpochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const asNum = Number(value);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function inferMimeTypeFromKey(key: string): string {
  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  return AUDIO_EXTENSIONS[ext] ?? 'audio/webm';
}

function resolveKeyUnderPrefix(prefix: string, rawPath: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const cleanPath = rawPath.replace(/^\/+/, '');
  if (!cleanPrefix) return cleanPath;
  if (cleanPath === cleanPrefix || cleanPath.startsWith(`${cleanPrefix}/`)) {
    return cleanPath;
  }
  return `${cleanPrefix}/${cleanPath}`;
}

export function parseRecordingManifest(bytes: Uint8Array): RecordingManifest {
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return {};
  return JSON.parse(text) as RecordingManifest;
}

export function parseEventsJsonl(bytes: Uint8Array): RecordingEventLine[] {
  const text = new TextDecoder().decode(bytes);
  const events: RecordingEventLine[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as RecordingEventLine;
      if (parsed && typeof parsed === 'object') {
        events.push(parsed);
      }
    } catch {
      // Skip malformed JSONL line gracefully
    }
  }
  return events;
}

function normalizePeers(
  peers: RecordingManifest['peers'],
): Map<string, { participantId: string; displayName: string; role?: string }> {
  const map = new Map<string, { participantId: string; displayName: string; role?: string }>();
  if (!peers) return map;

  const list: ManifestPeer[] = Array.isArray(peers)
    ? peers
    : Object.entries(peers).map(([key, val]) => ({
        ...val,
        peerId: val.peerId ?? key,
      }));

  for (const p of list) {
    if (!p?.peerId) continue;
    const participantId = nonEmptyString(p.participantId) ?? nonEmptyString(p.userId) ?? p.peerId;
    const displayName = nonEmptyString(p.displayName) ?? nonEmptyString(p.name) ?? p.peerId;
    const role = nonEmptyString(p.role) ?? nonEmptyString(p.userType);
    map.set(p.peerId, {
      participantId,
      displayName,
      ...(role ? { role } : {}),
    });
  }
  return map;
}

/**
 * Determines whether a manifest/event track represents audio.
 * Supports BOTH `@scriptechn/meet-sdk` (`kind: 'audio', source: 'mic'`)
 * AND real `scriptechn/mediasoup-recorder:1` (`kind: 'mic' | 'webcam' | 'screen', codec: 'audio/opus'`).
 */
function isAudioTrack(kind?: string, source?: string, codec?: string): boolean {
  const k = kind?.toLowerCase().trim();
  const s = source?.toLowerCase().trim();
  const c = codec?.toLowerCase().trim();

  if (
    k === 'video' ||
    k === 'webcam' ||
    k === 'screen' ||
    s === 'webcam' ||
    s === 'screen' ||
    c?.startsWith('video/')
  ) {
    return false;
  }
  if (
    k === 'audio' ||
    k === 'mic' ||
    k === 'screen-audio' ||
    s === 'mic' ||
    s === 'screen-audio' ||
    c?.startsWith('audio/')
  ) {
    return true;
  }
  return false;
}

function isTrackAllocatedEvent(evt: RecordingEventLine): boolean {
  const name = String(evt.type ?? evt.event ?? '').toLowerCase();
  return name === 'track.allocated' || name === 'trackallocated' || name === 'track_allocated';
}

function isTrackStartEvent(evt: RecordingEventLine): boolean {
  const name = String(evt.type ?? evt.event ?? '').toLowerCase();
  return (
    name === 'track.started' ||
    name === 'trackstarted' ||
    name === 'track.connected' ||
    name === 'trackconnected' ||
    name === 'track.added' ||
    name === 'track_started' ||
    name === 'track_connected'
  );
}

function isPeerMetadataEvent(evt: RecordingEventLine): boolean {
  const name = String(evt.type ?? evt.event ?? '').toLowerCase();
  return (
    name === 'peer.joined' ||
    name === 'peerjoined' ||
    name === 'peer.renamed' ||
    name === 'peer.updated' ||
    name === 'peerupdated' ||
    name === 'capture.started' ||
    name === 'capture.start' ||
    name === 'capture_started'
  );
}

/**
 * Extracts per-peer audio tracks from `manifest.json`, `events.jsonl`, and `artifact.artifacts`,
 * resolving each peer's `participantId`, `displayName`, `role`, and exact `trackOffsetMs`.
 *
 * Compatible with both legacy manifests and real `scriptechn/mediasoup-recorder:1`
 * manifests (`peers: [{ peerId, userId, name, userType }]`,
 * `tracks: [{ trackId, peerId, kind: 'mic' | 'audio', codec, file, startT, endT }]`,
 * and `events.jsonl` `{ t, at, type }`).
 */
export function extractAudioTracks(params: {
  artifact: RecordingArtifact;
  manifest: RecordingManifest;
  events: RecordingEventLine[];
}): ResolvedAudioTrack[] {
  const { artifact, manifest, events } = params;
  const prefix = (artifact.prefix || manifest.prefix || '').replace(/^\/+|\/+$/g, '');

  // Determine canonical recording start epoch
  let recordingStartedAt =
    toEpochMs(manifest.startedAt) ?? toEpochMs(artifact.startedAt) ?? 0;

  // Build speaker directory from manifest + events.jsonl
  const peerDir = normalizePeers(manifest.peers);

  // Track metadata & timing index from events.jsonl keyed by trackId
  const eventTrackTiming = new Map<
    string,
    {
      offsetMs?: number;
      startedAt?: number;
      peerId?: string;
      kind?: string;
      source?: string;
      codec?: string;
      path?: string;
      mimeType?: string;
    }
  >();

  for (const evt of events) {
    const evtName = String(evt.type ?? evt.event ?? '').toLowerCase();
    const evtTs = toEpochMs(evt.timestamp ?? evt.ts ?? evt.at ?? evt.startedAt);

    if (
      (evtName === 'capture.started' ||
        evtName === 'capture.start' ||
        evtName === 'recording.started') &&
      evtTs !== undefined &&
      !toEpochMs(manifest.startedAt)
    ) {
      recordingStartedAt = evtTs;
    }

    if (isPeerMetadataEvent(evt)) {
      if (Array.isArray(evt.peers)) {
        for (const p of evt.peers) {
          if (!p?.peerId) continue;
          const prev = peerDir.get(p.peerId);
          const role =
            nonEmptyString(p.role) ?? nonEmptyString(p.userType) ?? prev?.role;
          peerDir.set(p.peerId, {
            participantId:
              nonEmptyString(p.participantId) ??
              nonEmptyString(p.userId) ??
              prev?.participantId ??
              p.peerId,
            displayName:
              nonEmptyString(p.displayName) ??
              nonEmptyString(p.name) ??
              prev?.displayName ??
              p.peerId,
            ...(role ? { role } : {}),
          });
        }
      }
      if (evt.peerId) {
        const prev = peerDir.get(evt.peerId);
        const role =
          nonEmptyString(evt.role) ?? nonEmptyString(evt.userType) ?? prev?.role;
        peerDir.set(evt.peerId, {
          participantId:
            nonEmptyString(evt.participantId) ??
            nonEmptyString(evt.userId) ??
            prev?.participantId ??
            evt.peerId,
          displayName:
            nonEmptyString(evt.displayName) ??
            nonEmptyString(evt.name) ??
            prev?.displayName ??
            evt.peerId,
          ...(role ? { role } : {}),
        });
      }
    }

    if (isTrackAllocatedEvent(evt) && evt.trackId) {
      const existing = eventTrackTiming.get(evt.trackId);
      eventTrackTiming.set(evt.trackId, {
        ...existing,
        peerId: evt.peerId ?? existing?.peerId,
        kind: evt.kind ?? existing?.kind,
        source: evt.source ?? existing?.source,
        codec: evt.codec ?? existing?.codec,
        path: evt.key ?? evt.path ?? evt.file ?? existing?.path,
        mimeType: evt.mimeType ?? existing?.mimeType,
      });
    }

    if (isTrackStartEvent(evt) && evt.trackId) {
      const explicitOffset =
        typeof evt.trackOffsetMs === 'number' && Number.isFinite(evt.trackOffsetMs)
          ? evt.trackOffsetMs
          : typeof evt.offsetMs === 'number' && Number.isFinite(evt.offsetMs)
            ? evt.offsetMs
            : typeof evt.t === 'number' && Number.isFinite(evt.t)
              ? evt.t
              : undefined;

      const existing = eventTrackTiming.get(evt.trackId);
      eventTrackTiming.set(evt.trackId, {
        offsetMs: explicitOffset ?? existing?.offsetMs,
        startedAt: evtTs ?? existing?.startedAt,
        peerId: evt.peerId ?? existing?.peerId,
        kind: evt.kind ?? existing?.kind,
        source: evt.source ?? existing?.source,
        codec: evt.codec ?? existing?.codec,
        path: evt.key ?? evt.path ?? evt.file ?? existing?.path,
        mimeType: evt.mimeType ?? existing?.mimeType,
      });
    }
  }

  const resolvedByTrackId = new Map<string, ResolvedAudioTrack>();

  const computeOffsetMs = (
    eventInfo?: { offsetMs?: number; startedAt?: number },
    manifestStartT?: number,
    manifestOffset?: number,
    manifestStartedAt?: number | string,
  ): number => {
    if (manifestStartT !== undefined && Number.isFinite(manifestStartT)) {
      return Math.max(0, Math.round(manifestStartT));
    }
    if (eventInfo?.offsetMs !== undefined && Number.isFinite(eventInfo.offsetMs)) {
      return Math.max(0, Math.round(eventInfo.offsetMs));
    }
    if (eventInfo?.startedAt !== undefined && recordingStartedAt > 0) {
      return Math.max(0, Math.round(eventInfo.startedAt - recordingStartedAt));
    }
    if (manifestOffset !== undefined && Number.isFinite(manifestOffset)) {
      return Math.max(0, Math.round(manifestOffset));
    }
    const mStart = toEpochMs(manifestStartedAt);
    if (mStart !== undefined && recordingStartedAt > 0) {
      return Math.max(0, Math.round(mStart - recordingStartedAt));
    }
    return 0;
  };

  // 1. Primary source: manifest.tracks
  for (const track of manifest.tracks ?? []) {
    if (!track?.trackId || !track?.peerId) continue;
    const evtInfo = eventTrackTiming.get(track.trackId);
    const kind = track.kind ?? evtInfo?.kind;
    const source = track.source ?? evtInfo?.source;
    const codec = track.codec ?? evtInfo?.codec;
    if (!isAudioTrack(kind, source, codec)) continue;

    const peer = peerDir.get(track.peerId);
    const rawRelPath =
      track.key ??
      track.path ??
      track.file ??
      evtInfo?.path ??
      `tracks/${track.peerId}/${track.trackId}.webm`;

    const storageKey = resolveKeyUnderPrefix(prefix, rawRelPath);
    const mimeType = track.mimeType ?? evtInfo?.mimeType ?? inferMimeTypeFromKey(storageKey);
    const trackOffsetMs = computeOffsetMs(
      evtInfo,
      track.startT,
      track.offsetMs,
      track.startedAt,
    );

    resolvedByTrackId.set(track.trackId, {
      trackId: track.trackId,
      peerId: track.peerId,
      participantId: peer?.participantId ?? track.peerId,
      displayName: peer?.displayName ?? track.peerId,
      ...(peer?.role ? { role: peer.role } : {}),
      storageKey,
      mimeType,
      trackOffsetMs,
    });
  }

  // 2. Fallback/supplement: artifact.artifacts matching tracks/<peerId>/<trackId>.<ext>
  const trackPathRegex = /(?:^|\/)tracks\/([^/]+)\/([^/]+)\.([a-z0-9]+)$/i;
  for (const artKey of artifact.artifacts) {
    const match = trackPathRegex.exec(artKey);
    if (!match) continue;
    const peerId = match[1]!;
    const trackId = match[2]!;
    const ext = match[3]!.toLowerCase();
    if (!(ext in AUDIO_EXTENSIONS)) continue;
    if (resolvedByTrackId.has(trackId)) continue;

    const evtInfo = eventTrackTiming.get(trackId);
    // If we explicitly know this track was video, skip it!
    if (
      (evtInfo?.kind || evtInfo?.source || evtInfo?.codec) &&
      !isAudioTrack(evtInfo.kind, evtInfo.source, evtInfo.codec)
    ) {
      continue;
    }
    // If manifest listed it as video, skip it!
    const inManifest = (manifest.tracks ?? []).find((t) => t.trackId === trackId);
    if (inManifest && !isAudioTrack(inManifest.kind, inManifest.source, inManifest.codec)) {
      continue;
    }

    const peer = peerDir.get(peerId);
    const storageKey = resolveKeyUnderPrefix(prefix, artKey);
    const trackOffsetMs = computeOffsetMs(evtInfo);

    resolvedByTrackId.set(trackId, {
      trackId,
      peerId,
      participantId: peer?.participantId ?? peerId,
      displayName: peer?.displayName ?? peerId,
      ...(peer?.role ? { role: peer.role } : {}),
      storageKey,
      mimeType: evtInfo?.mimeType ?? inferMimeTypeFromKey(storageKey),
      trackOffsetMs,
    });
  }

  // 3. Final fallback: mixed audio (`audio.m4a`) if no per-peer audio tracks were recorded
  if (resolvedByTrackId.size === 0) {
    const mixRel = manifest.audioMix?.file ?? artifact.mixedAudioKey;
    if (mixRel) {
      const storageKey = resolveKeyUnderPrefix(prefix, mixRel);
      resolvedByTrackId.set('audio-mix', {
        trackId: 'audio-mix',
        peerId: 'mix',
        participantId: 'mix',
        displayName: 'Consultation Audio',
        storageKey,
        mimeType: inferMimeTypeFromKey(storageKey),
        trackOffsetMs: 0,
      });
    }
  }

  return Array.from(resolvedByTrackId.values()).sort((a, b) => {
    if (a.trackOffsetMs !== b.trackOffsetMs) return a.trackOffsetMs - b.trackOffsetMs;
    return a.trackId.localeCompare(b.trackId);
  });
}
