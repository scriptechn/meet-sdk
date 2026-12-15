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
  const cleanPrefix = prefix.replace(/\/+$/, '');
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
        peerId: val.peerId ?? key,
        participantId: val.participantId,
        displayName: val.displayName,
        role: val.role,
      }));

  for (const p of list) {
    if (!p?.peerId) continue;
    map.set(p.peerId, {
      participantId: p.participantId ?? p.peerId,
      displayName: p.displayName ?? p.peerId,
      ...(p.role ? { role: p.role } : {}),
    });
  }
  return map;
}

function isAudioTrack(kind?: string, source?: string): boolean {
  const k = kind?.toLowerCase();
  const s = source?.toLowerCase();
  if (k === 'video' || s === 'webcam' || s === 'screen') {
    return false;
  }
  if (k === 'audio' || s === 'mic' || s === 'screen-audio') {
    return true;
  }
  return false;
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
 */
export function extractAudioTracks(params: {
  artifact: RecordingArtifact;
  manifest: RecordingManifest;
  events: RecordingEventLine[];
}): ResolvedAudioTrack[] {
  const { artifact, manifest, events } = params;
  const prefix = artifact.prefix.replace(/\/+$/, '');

  // Determine canonical recording start epoch
  let recordingStartedAt =
    toEpochMs(manifest.startedAt) ?? toEpochMs(artifact.startedAt) ?? 0;

  // Build speaker directory from manifest + events.jsonl
  const peerDir = normalizePeers(manifest.peers);

  // Track timing index from events.jsonl keyed by trackId
  const eventTrackTiming = new Map<
    string,
    {
      offsetMs?: number;
      startedAt?: number;
      peerId?: string;
      kind?: string;
      source?: string;
      path?: string;
      mimeType?: string;
    }
  >();

  for (const evt of events) {
    const evtName = String(evt.type ?? evt.event ?? '').toLowerCase();
    const evtTs = toEpochMs(evt.timestamp ?? evt.ts ?? evt.startedAt);

    if (
      (evtName === 'capture.started' || evtName === 'capture.start' || evtName === 'recording.started') &&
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
          peerDir.set(p.peerId, {
            participantId: p.participantId ?? prev?.participantId ?? p.peerId,
            displayName: p.displayName ?? prev?.displayName ?? p.peerId,
            ...((p.role ?? prev?.role) ? { role: p.role ?? prev?.role } : {}),
          });
        }
      }
      if (evt.peerId) {
        const prev = peerDir.get(evt.peerId);
        peerDir.set(evt.peerId, {
          participantId: evt.participantId ?? prev?.participantId ?? evt.peerId,
          displayName: evt.displayName ?? prev?.displayName ?? evt.peerId,
          ...((evt.role ?? prev?.role) ? { role: evt.role ?? prev?.role } : {}),
        });
      }
    }

    if (isTrackStartEvent(evt) && evt.trackId) {
      const explicitOffset =
        typeof evt.trackOffsetMs === 'number' && Number.isFinite(evt.trackOffsetMs)
          ? evt.trackOffsetMs
          : typeof evt.offsetMs === 'number' && Number.isFinite(evt.offsetMs)
            ? evt.offsetMs
            : undefined;

      const existing = eventTrackTiming.get(evt.trackId);
      eventTrackTiming.set(evt.trackId, {
        offsetMs: explicitOffset ?? existing?.offsetMs,
        startedAt: evtTs ?? existing?.startedAt,
        peerId: evt.peerId ?? existing?.peerId,
        kind: evt.kind ?? existing?.kind,
        source: evt.source ?? existing?.source,
        path: evt.key ?? evt.path ?? evt.file ?? existing?.path,
        mimeType: evt.mimeType ?? existing?.mimeType,
      });
    }
  }

  const resolvedByTrackId = new Map<string, ResolvedAudioTrack>();

  const computeOffsetMs = (
    eventInfo?: { offsetMs?: number; startedAt?: number },
    manifestOffset?: number,
    manifestStartedAt?: number | string,
  ): number => {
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
    if (!isAudioTrack(kind, source)) continue;

    const peer = peerDir.get(track.peerId);
    const rawRelPath =
      track.key ??
      track.path ??
      track.file ??
      evtInfo?.path ??
      `tracks/${track.peerId}/${track.trackId}.webm`;

    const storageKey = resolveKeyUnderPrefix(prefix, rawRelPath);
    const mimeType = track.mimeType ?? evtInfo?.mimeType ?? inferMimeTypeFromKey(storageKey);
    const trackOffsetMs = computeOffsetMs(evtInfo, track.offsetMs, track.startedAt);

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
    if (evtInfo?.kind && !isAudioTrack(evtInfo.kind, evtInfo.source)) {
      continue;
    }
    // If manifest listed it as video, skip it!
    const inManifest = (manifest.tracks ?? []).find((t) => t.trackId === trackId);
    if (inManifest && !isAudioTrack(inManifest.kind, inManifest.source)) {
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

  return Array.from(resolvedByTrackId.values()).sort((a, b) => {
    if (a.trackOffsetMs !== b.trackOffsetMs) return a.trackOffsetMs - b.trackOffsetMs;
    return a.trackId.localeCompare(b.trackId);
  });
}
