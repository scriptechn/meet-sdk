import {
  MeetProtocolError,
  TranscriptDocumentSchema,
  type RecordingArtifact,
  type StorageAdapter,
  type TranscriptDocument,
  type TranscriptSegment,
  type TranscriptionPipelineDriver,
} from '@scriptechn/meet-protocol';
import { formatTranscriptFullText } from './format.js';
import {
  extractAudioTracks,
  parseEventsJsonl,
  parseRecordingManifest,
} from './parser.js';
import type {
  RecordingEventLine,
  RecordingManifest,
  ResolvedAudioTrack,
  TranscriptionPipelineConfig,
} from './types.js';

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function isFileNotFoundError(err: unknown): boolean {
  return err instanceof MeetProtocolError && err.code === 'FILE_NOT_FOUND';
}

function resolveKeyUnderPrefix(prefix: string, fileName: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const cleanFile = fileName.replace(/^\/+/, '');
  if (!cleanPrefix) return cleanFile;
  if (cleanFile === cleanPrefix || cleanFile.startsWith(`${cleanPrefix}/`)) {
    return cleanFile;
  }
  return `${cleanPrefix}/${cleanFile}`;
}

function detectDominantLanguage(
  segments: readonly TranscriptSegment[],
  hint?: string,
): string | undefined {
  const counts = new Map<string, number>();
  for (const seg of segments) {
    if (!seg.language) continue;
    counts.set(seg.language, (counts.get(seg.language) ?? 0) + 1);
  }
  let topLang: string | undefined;
  let topCount = 0;
  for (const [lang, count] of counts.entries()) {
    if (count > topCount) {
      topLang = lang;
      topCount = count;
    }
  }
  return topLang ?? hint;
}

/**
 * Creates a per-participant Opus/WebM track transcription pipeline implementing
 * `TranscriptionPipelineDriver` from `@scriptechn/meet-protocol`.
 *
 * Because each participant's audio is captured as an isolated track with an exact start
 * offset in `manifest.json` (`startT`) and `events.jsonl` (`t`), speaker attribution is
 * 100% accurate with zero diarization errors.
 */
export function createTranscriptionPipeline(
  config: TranscriptionPipelineConfig,
): TranscriptionPipelineDriver {
  const sttProvider = config.sttProvider;
  const concurrency = Math.max(1, config.concurrency ?? 4);
  const defaultLanguageHint = config.defaultLanguageHint;
  const logger = config.logger;

  const readyHandlers = new Set<(doc: TranscriptDocument) => void>();
  let closed = false;

  const readOptionalObject = async (
    storage: StorageAdapter,
    key: string,
  ): Promise<Uint8Array | null> => {
    try {
      return await storage.getObject(key);
    } catch (err) {
      if (isFileNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  };

  return {
    async transcribeRecording(params: {
      artifact: RecordingArtifact;
      storage: StorageAdapter;
      languageHint?: string;
    }): Promise<TranscriptDocument> {
      if (closed) {
        throw new MeetProtocolError('INTERNAL_ERROR', 'Transcription pipeline is closed');
      }

      const { artifact, storage } = params;
      const languageHint = params.languageHint ?? defaultLanguageHint;
      const prefix = artifact.prefix.replace(/^\/+|\/+$/g, '');

      const manifestKey = artifact.manifestKey
        ? resolveKeyUnderPrefix(prefix, artifact.manifestKey)
        : resolveKeyUnderPrefix(prefix, 'manifest.json');
      const eventsKey = artifact.eventsKey
        ? resolveKeyUnderPrefix(prefix, artifact.eventsKey)
        : resolveKeyUnderPrefix(prefix, 'events.jsonl');

      const [manifestBytes, eventsBytes] = await Promise.all([
        readOptionalObject(storage, manifestKey),
        readOptionalObject(storage, eventsKey),
      ]);

      const manifest: RecordingManifest = manifestBytes
        ? parseRecordingManifest(manifestBytes)
        : {};
      const events: RecordingEventLine[] = eventsBytes ? parseEventsJsonl(eventsBytes) : [];

      const audioTracks: ResolvedAudioTrack[] = extractAudioTracks({
        artifact,
        manifest,
        events,
      });

      const perTrackSegments = await mapWithConcurrency(
        audioTracks,
        concurrency,
        async (track): Promise<Array<Omit<TranscriptSegment, 'id'>>> => {
          const audioBytes = await storage.getObject(track.storageKey);
          if (audioBytes.byteLength === 0) {
            logger?.debug?.('Skipping empty audio track', {
              recordingId: artifact.recordingId,
              trackId: track.trackId,
              storageKey: track.storageKey,
            });
            return [];
          }

          const rawSegments = await sttProvider.transcribeTrack({
            recordingId: artifact.recordingId,
            roomId: artifact.roomId,
            peerId: track.peerId,
            participantId: track.participantId,
            displayName: track.displayName,
            ...(track.role ? { role: track.role } : {}),
            trackOffsetMs: track.trackOffsetMs,
            mimeType: track.mimeType,
            audioBytes,
            ...(languageHint ? { languageHint } : {}),
          });

          const shifted: Array<Omit<TranscriptSegment, 'id'>> = [];
          for (const seg of rawSegments) {
            const text = seg.text.trim();
            if (!text) continue;
            const startMs = Math.max(0, Math.round(track.trackOffsetMs + seg.startMs));
            const endMs = Math.max(startMs, Math.round(track.trackOffsetMs + seg.endMs));
            shifted.push({
              peerId: track.peerId,
              participantId: track.participantId,
              displayName: track.displayName,
              ...(track.role ? { role: track.role } : {}),
              startMs,
              endMs,
              text,
              ...(seg.confidence !== undefined
                ? { confidence: Math.min(1, Math.max(0, seg.confidence)) }
                : {}),
              ...(seg.language ? { language: seg.language } : {}),
            });
          }
          return shifted;
        },
      );

      // Merge all speaker segments chronologically
      const mergedUnsigned = perTrackSegments.flat().sort((a, b) => {
        if (a.startMs !== b.startMs) return a.startMs - b.startMs;
        if (a.endMs !== b.endMs) return a.endMs - b.endMs;
        return a.peerId.localeCompare(b.peerId);
      });

      const segments: TranscriptSegment[] = mergedUnsigned.map((seg, idx) => ({
        id: `seg-${idx + 1}`,
        ...seg,
      }));

      const fullText = formatTranscriptFullText(segments);
      const storageKey = resolveKeyUnderPrefix(prefix, 'transcript.json');
      const language = detectDominantLanguage(segments, languageHint);

      const doc: TranscriptDocument = TranscriptDocumentSchema.parse({
        recordingId: artifact.recordingId,
        roomId: artifact.roomId,
        generatedAt: Date.now(),
        provider: sttProvider.name,
        ...(language ? { language } : {}),
        segments,
        fullText,
        storageKey,
      });

      await storage.putObject({
        key: storageKey,
        body: JSON.stringify(doc, null, 2),
        contentType: 'application/json',
      });

      for (const handler of Array.from(readyHandlers)) {
        try {
          handler(doc);
        } catch (err) {
          logger?.error('onTranscriptReady handler threw', {
            recordingId: doc.recordingId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return doc;
    },

    onTranscriptReady(handler) {
      readyHandlers.add(handler);
      return () => {
        readyHandlers.delete(handler);
      };
    },

    async close() {
      closed = true;
      readyHandlers.clear();
    },
  };
}
