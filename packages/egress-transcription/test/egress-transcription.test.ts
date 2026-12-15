import { describe, expect, test } from 'bun:test';
import {
  MeetProtocolError,
  type RecordingArtifact,
  type StorageAdapter,
  type TranscriptDocument,
} from '@scriptechn/meet-protocol';
import {
  DeepgramSttProvider,
  MockSttProvider,
  OpenAIWhisperSttProvider,
  createTranscriptionPipeline,
  formatTimestampMs,
} from '../src/index.js';

/**
 * Self-contained in-memory StorageAdapter for unit tests.
 */
function createTestMemoryStorage(): StorageAdapter & { keys(): string[] } {
  const store = new Map<string, { body: Uint8Array; contentType: string }>();
  return {
    async createPresignedUpload() {
      return { uploadUrl: 'memory://upload', headers: {}, expiresAt: Date.now() + 60_000 };
    },
    async headObject(key) {
      const entry = store.get(key);
      if (!entry) return { exists: false };
      return { exists: true, size: entry.body.byteLength, contentType: entry.contentType };
    },
    async createPresignedDownload() {
      return { downloadUrl: 'memory://download', expiresAt: Date.now() + 60_000 };
    },
    async putObject({ key, body, contentType }) {
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
      store.set(key, { body: bytes, contentType });
    },
    async getObject(key) {
      const entry = store.get(key);
      if (!entry) throw new MeetProtocolError('FILE_NOT_FOUND', `Missing object: ${key}`);
      return new Uint8Array(entry.body);
    },
    async deleteObject(key) {
      store.delete(key);
    },
    keys() {
      return Array.from(store.keys()).sort();
    },
  };
}

describe('TranscriptionPipelineDriver', () => {
  test('merges Doctor + Patient per-peer audio tracks with offsets chronologically, persists transcript.json, and triggers onTranscriptReady', async () => {
    const storage = createTestMemoryStorage();
    const prefix = 'recordings/room-telemed/rec-501';
    const recordingStartedAt = 1_730_000_000_000;

    // Persist manifest.json with 2 audio tracks + 1 video track (video must be skipped!)
    await storage.putObject({
      key: `${prefix}/manifest.json`,
      contentType: 'application/json',
      body: JSON.stringify({
        recordingId: 'rec-501',
        roomId: 'room-telemed',
        startedAt: recordingStartedAt,
        peers: [
          {
            peerId: 'peer-doc',
            participantId: 'user-doc-1',
            displayName: 'Dr. Sarah',
            role: 'doctor',
          },
        ],
        tracks: [
          {
            trackId: 'trk-doc-audio',
            peerId: 'peer-doc',
            kind: 'audio',
            source: 'mic',
            file: 'tracks/peer-doc/trk-doc-audio.webm',
          },
          {
            trackId: 'trk-doc-video',
            peerId: 'peer-doc',
            kind: 'video',
            source: 'webcam',
            file: 'tracks/peer-doc/trk-doc-video.webm',
          },
          {
            trackId: 'trk-pat-audio',
            peerId: 'peer-pat',
            kind: 'audio',
            source: 'mic',
            file: 'tracks/peer-pat/trk-pat-audio.webm',
          },
        ],
      }),
    });

    // Persist events.jsonl: patient joins late and track starts at +15,000ms offset!
    const eventsJsonl = [
      JSON.stringify({
        type: 'track.started',
        trackId: 'trk-doc-audio',
        peerId: 'peer-doc',
        kind: 'audio',
        source: 'mic',
        offsetMs: 0,
      }),
      JSON.stringify({
        type: 'peer.joined',
        peerId: 'peer-pat',
        participantId: 'user-pat-9',
        displayName: 'John Doe',
        role: 'patient',
        timestamp: recordingStartedAt + 12_000,
      }),
      JSON.stringify({
        type: 'track.started',
        trackId: 'trk-pat-audio',
        peerId: 'peer-pat',
        kind: 'audio',
        source: 'mic',
        timestamp: recordingStartedAt + 15_000, // 15s offset from recordingStartedAt
      }),
    ].join('\n');

    await storage.putObject({
      key: `${prefix}/events.jsonl`,
      contentType: 'application/x-ndjson',
      body: eventsJsonl,
    });

    // Store raw per-peer Opus WebM track payloads
    await storage.putObject({
      key: `${prefix}/tracks/peer-doc/trk-doc-audio.webm`,
      contentType: 'audio/webm',
      body: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01]),
    });
    await storage.putObject({
      key: `${prefix}/tracks/peer-pat/trk-pat-audio.webm`,
      contentType: 'audio/webm',
      body: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x02]),
    });

    const mockProvider = new MockSttProvider({
      segmentsByPeer: {
        'peer-doc': [
          { startMs: 2_000, endMs: 5_500, text: 'Hello John, how are you feeling today?', confidence: 0.98, language: 'en' },
          { startMs: 72_000, endMs: 76_000, text: 'Let us adjust your blood pressure medication.', confidence: 0.96, language: 'en' },
        ],
        'peer-pat': [
          // Track offset is +15,000ms -> becomes 18,000ms - 23,000ms (between Doctor's two utterances!)
          { startMs: 3_000, endMs: 8_000, text: 'Much better, though I had mild dizziness yesterday.', confidence: 0.94, language: 'en' },
        ],
      },
    });

    const pipeline = createTranscriptionPipeline({
      sttProvider: mockProvider,
      concurrency: 4,
    });

    const readyDocs: TranscriptDocument[] = [];
    const unsubscribe = pipeline.onTranscriptReady((doc) => readyDocs.push(doc));

    const artifact: RecordingArtifact = {
      recordingId: 'rec-501',
      roomId: 'room-telemed',
      status: 'ready',
      prefix,
      artifacts: [
        `${prefix}/manifest.json`,
        `${prefix}/events.jsonl`,
        `${prefix}/tracks/peer-doc/trk-doc-audio.webm`,
        `${prefix}/tracks/peer-doc/trk-doc-video.webm`,
        `${prefix}/tracks/peer-pat/trk-pat-audio.webm`,
      ],
      startedAt: recordingStartedAt,
    };

    const doc = await pipeline.transcribeRecording({
      artifact,
      storage,
      languageHint: 'en',
    });

    // Only the 2 audio tracks were sent to STT (video webcam skipped!)
    expect(mockProvider.calls).toHaveLength(2);
    expect(mockProvider.calls.find((c) => c.peerId === 'peer-pat')?.trackOffsetMs).toBe(15_000);

    // Segments merged chronologically with 100% accurate speaker attribution
    expect(doc.segments).toHaveLength(3);
    expect(doc.segments.map((s) => ({
      speaker: s.displayName,
      role: s.role,
      participantId: s.participantId,
      startMs: s.startMs,
      endMs: s.endMs,
      text: s.text,
    }))).toEqual([
      {
        speaker: 'Dr. Sarah',
        role: 'doctor',
        participantId: 'user-doc-1',
        startMs: 2_000,
        endMs: 5_500,
        text: 'Hello John, how are you feeling today?',
      },
      {
        speaker: 'John Doe',
        role: 'patient',
        participantId: 'user-pat-9',
        startMs: 18_000,
        endMs: 23_000,
        text: 'Much better, though I had mild dizziness yesterday.',
      },
      {
        speaker: 'Dr. Sarah',
        role: 'doctor',
        participantId: 'user-doc-1',
        startMs: 72_000,
        endMs: 76_000,
        text: 'Let us adjust your blood pressure medication.',
      },
    ]);

    // Formatted fullText uses [HH:MM:SS] DisplayName (role): text
    expect(formatTimestampMs(72_000)).toBe('00:01:12');
    expect(doc.fullText).toBe(
      [
        '[00:00:02] Dr. Sarah (doctor): Hello John, how are you feeling today?',
        '[00:00:18] John Doe (patient): Much better, though I had mild dizziness yesterday.',
        '[00:01:12] Dr. Sarah (doctor): Let us adjust your blood pressure medication.',
      ].join('\n'),
    );

    // Persisted cleanly at {prefix}/transcript.json
    expect(doc.storageKey).toBe(`${prefix}/transcript.json`);
    const savedBytes = await storage.getObject(`${prefix}/transcript.json`);
    const savedDoc = JSON.parse(new TextDecoder().decode(savedBytes)) as TranscriptDocument;
    expect(savedDoc.recordingId).toBe('rec-501');
    expect(savedDoc.segments).toHaveLength(3);
    expect(savedDoc.fullText).toBe(doc.fullText);

    // onTranscriptReady handler fired
    expect(readyDocs).toHaveLength(1);
    expect(readyDocs[0]?.storageKey).toBe(`${prefix}/transcript.json`);

    unsubscribe();
    await pipeline.close();
  });

  test('enforces bounded STT concurrency across many participant tracks', async () => {
    const storage = createTestMemoryStorage();
    const prefix = 'recordings/room-group/rec-conc';
    const tracks = Array.from({ length: 6 }, (_, i) => ({
      trackId: `t-${i}`,
      peerId: `peer-${i}`,
      kind: 'audio',
      source: 'mic',
      file: `tracks/peer-${i}/t-${i}.webm`,
      offsetMs: i * 1000,
    }));

    await storage.putObject({
      key: `${prefix}/manifest.json`,
      contentType: 'application/json',
      body: JSON.stringify({
        recordingId: 'rec-conc',
        roomId: 'room-group',
        startedAt: Date.now(),
        peers: tracks.map((t) => ({ peerId: t.peerId, displayName: `Speaker ${t.peerId}` })),
        tracks,
      }),
    });
    for (const t of tracks) {
      await storage.putObject({
        key: `${prefix}/${t.file}`,
        contentType: 'audio/webm',
        body: new Uint8Array([1, 2, 3]),
      });
    }

    let inFlight = 0;
    let maxInFlight = 0;

    const provider = new MockSttProvider({
      handler: async (input) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return [{ startMs: 0, endMs: 500, text: `Hi from ${input.peerId}` }];
      },
    });

    const pipeline = createTranscriptionPipeline({ sttProvider: provider, concurrency: 2 });
    const doc = await pipeline.transcribeRecording({
      artifact: {
        recordingId: 'rec-conc',
        roomId: 'room-group',
        status: 'ready',
        prefix,
        artifacts: [],
        startedAt: Date.now(),
      },
      storage,
    });

    expect(doc.segments).toHaveLength(6);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBe(2);
    await pipeline.close();
  });
});

describe('Built-in STT Providers', () => {
  test('OpenAIWhisperSttProvider sends multipart verbose_json request and supports custom baseUrl', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedForm: FormData | undefined;

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedForm = init?.body as FormData;
      return new Response(
        JSON.stringify({
          language: 'en',
          segments: [
            { start: 0.5, end: 2.25, text: ' Take 500mg amoxicillin twice daily. ', avg_logprob: -0.05 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const provider = new OpenAIWhisperSttProvider({
      apiKey: 'sk-test-whisper',
      baseUrl: 'https://whisper.local:8080',
      model: 'whisper-large-v3',
      fetchImpl: fakeFetch,
    });

    const segments = await provider.transcribeTrack({
      recordingId: 'rec-1',
      roomId: 'room-1',
      peerId: 'p1',
      participantId: 'u1',
      displayName: 'Dr. Sarah',
      role: 'doctor',
      trackOffsetMs: 0,
      mimeType: 'audio/webm',
      audioBytes: new Uint8Array([1, 2, 3, 4]),
      languageHint: 'en',
    });

    expect(capturedUrl).toBe('https://whisper.local:8080/v1/audio/transcriptions');
    expect(capturedHeaders.Authorization).toBe('Bearer sk-test-whisper');
    expect(capturedForm?.get('model')).toBe('whisper-large-v3');
    expect(capturedForm?.get('response_format')).toBe('verbose_json');
    expect(capturedForm?.get('language')).toBe('en');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.startMs).toBe(500);
    expect(segments[0]?.endMs).toBe(2250);
    expect(segments[0]?.text).toBe('Take 500mg amoxicillin twice daily.');
    expect(segments[0]?.confidence).toBeGreaterThan(0.9);
  });

  test('DeepgramSttProvider sends nova-3-medical listen request with utterances', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          results: {
            utterances: [
              { start: 1.2, end: 4.8, transcript: 'Blood pressure is 120 over 80.', confidence: 0.99 },
            ],
            channels: [{ detected_language: 'en' }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const provider = new DeepgramSttProvider({
      apiKey: 'dg-test-key',
      model: 'nova-3-medical',
      fetchImpl: fakeFetch,
    });

    const segments = await provider.transcribeTrack({
      recordingId: 'rec-1',
      roomId: 'room-1',
      peerId: 'p1',
      participantId: 'u1',
      displayName: 'Dr. Sarah',
      trackOffsetMs: 0,
      mimeType: 'audio/webm',
      audioBytes: new Uint8Array([9, 8, 7]),
      languageHint: 'en',
    });

    const parsed = new URL(capturedUrl);
    expect(parsed.origin).toBe('https://api.deepgram.com');
    expect(parsed.pathname).toBe('/v1/listen');
    expect(parsed.searchParams.get('model')).toBe('nova-3-medical');
    expect(parsed.searchParams.get('utterances')).toBe('true');
    expect(parsed.searchParams.get('language')).toBe('en');
    expect(capturedHeaders.Authorization).toBe('Token dg-test-key');
    expect(capturedHeaders['Content-Type']).toBe('audio/webm');
    expect(segments).toEqual([
      {
        startMs: 1200,
        endMs: 4800,
        text: 'Blood pressure is 120 over 80.',
        confidence: 0.99,
        language: 'en',
      },
    ]);
  });
});
