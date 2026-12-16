import { describe, expect, test } from 'bun:test';
import {
  MeetProtocolError,
  type RecordingArtifact,
  type StorageAdapter,
  type TranscriptDocument,
} from '@scriptechn/meet-protocol';
import {
  DeepgramSttProvider,
  ElevenLabsScribeSttProvider,
  MockSttProvider,
  OpenAIWhisperSttProvider,
  createElevenLabsScribeSttProvider,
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

  test('OpenAIWhisperSttProvider supports self-hosted Whisper baseUrl with /v1 suffix, optional apiKey, and .webm/.opus/.ogg/.m4a formats', async () => {
    const requests: Array<{
      url: string;
      headers: Record<string, string>;
      fileName: string;
      fileType: string;
      model: string;
      responseFormat: string;
    }> = [];

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData;
      const file = form.get('file') as File;
      requests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        fileName: file.name,
        fileType: file.type,
        model: String(form.get('model')),
        responseFormat: String(form.get('response_format')),
      });
      return new Response(
        JSON.stringify({
          language: 'en',
          segments: [{ start: 0.2, end: 1.8, text: 'Self hosted whisper output.' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const provider = new OpenAIWhisperSttProvider({
      baseUrl: 'http://whisper:8000/v1',
      model: 'Systran/faster-whisper-tiny',
      fetchImpl: fakeFetch,
    });

    const cases = [
      { mimeType: 'audio/webm', expectedExt: 'webm', expectedMime: 'audio/webm' },
      { mimeType: 'audio/opus', expectedExt: 'opus', expectedMime: 'audio/opus' },
      { mimeType: 'audio/ogg', expectedExt: 'ogg', expectedMime: 'audio/ogg' },
      { mimeType: 'audio/mp4', expectedExt: 'm4a', expectedMime: 'audio/mp4' },
    ];

    for (const c of cases) {
      const segs = await provider.transcribeTrack({
        recordingId: 'rec-wh',
        roomId: 'room-wh',
        peerId: 'peer-1',
        participantId: 'u-1',
        displayName: 'Patient',
        trackOffsetMs: 0,
        mimeType: c.mimeType,
        audioBytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
      });
      expect(segs).toHaveLength(1);
      expect(segs[0]?.text).toBe('Self hosted whisper output.');
    }

    expect(requests).toHaveLength(4);
    for (let i = 0; i < cases.length; i += 1) {
      expect(requests[i]?.url).toBe('http://whisper:8000/v1/audio/transcriptions');
      expect(requests[i]?.headers.Authorization).toBeUndefined();
      expect(requests[i]?.model).toBe('Systran/faster-whisper-tiny');
      expect(requests[i]?.responseFormat).toBe('verbose_json');
      expect(requests[i]?.fileName).toBe(`peer-1.${cases[i]!.expectedExt}`);
      expect(requests[i]?.fileType).toBe(cases[i]!.expectedMime);
    }
  });

  test('omits language on Whisper and enables detect_language on Deepgram for auto-detect (Arabic/multilingual)', async () => {
    const capturedForms: FormData[] = [];
    const whisper = new OpenAIWhisperSttProvider({
      baseUrl: 'http://whisper:8000/v1',
      model: 'Systran/faster-whisper-small',
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedForms.push(init?.body as FormData);
        return new Response(
          JSON.stringify({
            language: 'ar',
            segments: [{ start: 0.1, end: 2.3, text: 'مرحبا دكتور عندي صداع' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });

    const arSegs = await whisper.transcribeTrack({
      recordingId: 'rec-ar',
      roomId: 'room-ar',
      peerId: 'p-pat',
      participantId: 'u-pat',
      displayName: 'Patient',
      trackOffsetMs: 0,
      mimeType: 'audio/mp4',
      audioBytes: new Uint8Array([1, 2, 3]),
      languageHint: 'auto',
    });
    expect(capturedForms[0]?.get('language')).toBeNull();
    expect(arSegs[0]?.language).toBe('ar');
    expect(arSegs[0]?.text).toBe('مرحبا دكتور عندي صداع');

    let dgUrl = '';
    const dg = new DeepgramSttProvider({
      apiKey: 'dg-key',
      model: 'nova-3',
      fetchImpl: (async (input: RequestInfo | URL) => {
        dgUrl = String(input);
        return new Response(
          JSON.stringify({
            results: {
              utterances: [{ start: 0, end: 1.5, transcript: 'السلام عليكم', confidence: 0.95 }],
              channels: [{ detected_language: 'ar' }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });
    await dg.transcribeTrack({
      recordingId: 'rec-ar',
      roomId: 'room-ar',
      peerId: 'p-pat',
      participantId: 'u-pat',
      displayName: 'Patient',
      trackOffsetMs: 0,
      mimeType: 'audio/mp4',
      audioBytes: new Uint8Array([1, 2, 3]),
    });
    const parsed = new URL(dgUrl);
    expect(parsed.searchParams.get('language')).toBeNull();
    expect(parsed.searchParams.get('detect_language')).toBe('true');
  });

  test('parses real scriptechn/mediasoup-recorder:1 manifest.json (kind=mic, startT, userId/name/userType) and events.jsonl (t/at) with custom baseUrl Whisper STT', async () => {
    const storage = createTestMemoryStorage();
    const prefix = 'meet/visit-101/recordings/rec-real-v1';
    const startedAt = 1_789_420_000_000;

    // Exact manifest.json format produced by ghcr.io/scriptechn/mediasoup-recorder:1
    await storage.putObject({
      key: `${prefix}/manifest.json`,
      contentType: 'application/json',
      body: JSON.stringify({
        version: 1,
        recordingId: 'rec-real-v1',
        prefix,
        scopeId: 'visit-101',
        startedAt,
        stoppedAt: startedAt + 60_000,
        durationMs: 60_000,
        peers: [
          { peerId: 'p-doc', userId: 'doc-1', name: 'Dr. Sarah Chen', picture: null, userType: 'doctor' },
          { peerId: 'p-pat', userId: 'pat-1', name: 'Alex Rivera', picture: null, userType: 'patient' },
        ],
        tracks: [
          {
            trackId: 'c-doc-mic',
            peerId: 'p-doc',
            kind: 'mic',
            codec: 'audio/opus',
            clockRate: 48000,
            file: 'tracks/p-doc/c-doc-mic.webm',
            startT: 250,
            endT: 59_000,
            bytes: 12000,
          },
          {
            trackId: 'c-doc-cam',
            peerId: 'p-doc',
            kind: 'webcam',
            codec: 'video/VP8',
            clockRate: 90000,
            file: 'tracks/p-doc/c-doc-cam.webm',
            startT: 300,
            endT: 59_000,
            bytes: 450000,
          },
          {
            trackId: 'c-pat-mic',
            peerId: 'p-pat',
            kind: 'mic',
            codec: 'audio/opus',
            clockRate: 48000,
            file: 'tracks/p-pat/c-pat-mic.webm',
            startT: 8_000,
            endT: 59_500,
            bytes: 11000,
          },
          {
            trackId: 'c-pat-empty',
            peerId: 'p-pat',
            kind: 'mic',
            codec: 'audio/opus',
            clockRate: 48000,
            file: 'tracks/p-pat/c-pat-empty.webm',
            startT: 12_000,
            endT: 12_000,
            bytes: 0,
          },
        ],
        composite: { file: 'composite.mp4', durationMs: 60_000 },
        thumbnail: { file: 'thumbnail.jpg', atT: 0 },
        audioMix: { file: 'audio.m4a' },
      }),
    });

    await storage.putObject({
      key: `${prefix}/events.jsonl`,
      contentType: 'application/x-ndjson',
      body: [
        JSON.stringify({ t: 0, at: startedAt, type: 'recording.started', recordingId: 'rec-real-v1' }),
        JSON.stringify({ t: 10, at: startedAt + 10, type: 'peer.joined', peerId: 'p-doc', userId: 'doc-1', name: 'Dr. Sarah Chen', userType: 'doctor' }),
        JSON.stringify({ t: 20, at: startedAt + 20, type: 'track.allocated', trackId: 'c-doc-mic', peerId: 'p-doc', kind: 'mic', codec: 'audio/opus', file: 'tracks/p-doc/c-doc-mic.webm' }),
        JSON.stringify({ t: 250, at: startedAt + 250, type: 'track.started', trackId: 'c-doc-mic', consumerId: 'cons-1' }),
      ].join('\n'),
    });

    await storage.putObject({
      key: `${prefix}/tracks/p-doc/c-doc-mic.webm`,
      contentType: 'audio/webm',
      body: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x10]),
    });
    await storage.putObject({
      key: `${prefix}/tracks/p-pat/c-pat-mic.webm`,
      contentType: 'audio/webm',
      body: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x20]),
    });
    await storage.putObject({
      key: `${prefix}/tracks/p-pat/c-pat-empty.webm`,
      contentType: 'audio/webm',
      body: new Uint8Array(0),
    });

    const calledFiles: string[] = [];
    const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData;
      const file = form.get('file') as File;
      calledFiles.push(file.name);
      const isDoc = file.name.startsWith('p-doc');
      return new Response(
        JSON.stringify({
          language: 'en',
          segments: isDoc
            ? [{ start: 1.0, end: 3.5, text: 'How have your headaches been this week?' }]
            : [{ start: 1.5, end: 4.0, text: 'Much milder since starting the new dosage.' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const whisper = new OpenAIWhisperSttProvider({
      baseUrl: 'http://whisper:8000/v1',
      model: 'Systran/faster-whisper-tiny',
      fetchImpl: fakeFetch,
    });

    const pipeline = createTranscriptionPipeline({ sttProvider: whisper });
    const doc = await pipeline.transcribeRecording({
      artifact: {
        recordingId: 'rec-real-v1',
        roomId: 'visit-101',
        status: 'ready',
        prefix,
        manifestKey: `${prefix}/manifest.json`,
        eventsKey: `${prefix}/events.jsonl`,
        compositeKey: `${prefix}/composite.mp4`,
        mixedAudioKey: `${prefix}/audio.m4a`,
        thumbnailKey: `${prefix}/thumbnail.jpg`,
        artifacts: [
          `${prefix}/tracks/p-doc/c-doc-mic.webm`,
          `${prefix}/tracks/p-doc/c-doc-cam.webm`,
          `${prefix}/tracks/p-pat/c-pat-mic.webm`,
          `${prefix}/manifest.json`,
          `${prefix}/events.jsonl`,
          `${prefix}/composite.mp4`,
          `${prefix}/audio.m4a`,
          `${prefix}/thumbnail.jpg`,
        ],
        startedAt,
      },
      storage,
    });

    // Webcam and 0-byte track were skipped; only the 2 non-empty mic tracks hit Whisper
    expect(calledFiles.sort()).toEqual(['p-doc.webm', 'p-pat.webm']);
    expect(doc.segments).toHaveLength(2);
    expect(doc.segments[0]).toMatchObject({
      displayName: 'Dr. Sarah Chen',
      participantId: 'doc-1',
      role: 'doctor',
      startMs: 1250, // 250ms startT + 1000ms segment start
      endMs: 3750,
      text: 'How have your headaches been this week?',
    });
    expect(doc.segments[1]).toMatchObject({
      displayName: 'Alex Rivera',
      participantId: 'pat-1',
      role: 'patient',
      startMs: 9500, // 8000ms startT + 1500ms segment start
      endMs: 12000,
      text: 'Much milder since starting the new dosage.',
    });
    await pipeline.close();
  });

  test('ElevenLabsScribeSttProvider groups Arabic word-level timestamps into timed segments (punctuation ؟/., pauses > 1.2s, > 22 words) and computes confidence', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedForm: FormData | undefined;

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedForm = init?.body as FormData;
      return new Response(
        JSON.stringify({
          language_code: 'ar',
          text: 'السلام عليكم دكتور، هل أستمر على الدواء؟ عندي صداع خفيف منذ أمس بعد الظهر',
          words: [
            // Sentence 1: split on Arabic question mark `؟`
            { text: 'السلام', start: 0.2, end: 0.6, type: 'word', logprob: -0.02 },
            { text: ' ', start: 0.6, end: 0.65, type: 'spacing', logprob: 0.0 },
            { text: 'عليكم', start: 0.65, end: 1.0, type: 'word', logprob: -0.04 },
            { text: ' ', start: 1.0, end: 1.05, type: 'spacing', logprob: 0.0 },
            { text: 'دكتور،', start: 1.05, end: 1.5, type: 'word', logprob: -0.01 },
            { text: ' ', start: 1.5, end: 1.55, type: 'spacing' },
            { text: 'هل', start: 1.55, end: 1.8, type: 'word', logprob: -0.02 },
            { text: ' ', start: 1.8, end: 1.85, type: 'spacing' },
            { text: 'أستمر', start: 1.85, end: 2.3, type: 'word', logprob: -0.03 },
            { text: ' ', start: 2.3, end: 2.35, type: 'spacing' },
            { text: 'على', start: 2.35, end: 2.6, type: 'word', logprob: -0.02 },
            { text: ' ', start: 2.6, end: 2.65, type: 'spacing' },
            { text: 'الدواء؟', start: 2.65, end: 3.1, type: 'word', logprob: -0.02 },
            { text: '(cough)', start: 3.1, end: 3.25, type: 'audio_event' },
            { text: ' ', start: 3.25, end: 3.4, type: 'spacing' },
            // Sentence 2: ends right before a 1.5s pause (4.3s -> 5.8s)
            { text: 'عندي', start: 3.4, end: 3.8, type: 'word', logprob: -0.05 },
            { text: ' ', start: 3.8, end: 3.85, type: 'spacing' },
            { text: 'صداع', start: 3.85, end: 4.3, type: 'word', logprob: -0.05 },
            { text: ' ', start: 4.3, end: 5.8, type: 'spacing' },
            // Sentence 3: after pause > 1.2s
            { text: 'خفيف', start: 5.8, end: 6.2, type: 'word', logprob: -0.01 },
            { text: ' ', start: 6.2, end: 6.25, type: 'spacing' },
            { text: 'منذ', start: 6.25, end: 6.5, type: 'word', logprob: -0.01 },
            { text: ' ', start: 6.5, end: 6.55, type: 'spacing' },
            { text: 'أمس.', start: 6.55, end: 7.0, type: 'word', logprob: -0.01 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const provider = createElevenLabsScribeSttProvider({
      apiKey: 'el-secret-key',
      fetchImpl: fakeFetch,
    });
    expect(provider.name).toBe('elevenlabs-scribe');

    const segments = await provider.transcribeTrack({
      recordingId: 'rec-ar-1',
      roomId: 'visit-ar',
      peerId: 'peer-patient',
      participantId: 'pat-1',
      displayName: 'Patient',
      trackOffsetMs: 0,
      mimeType: 'audio/mp4',
      audioBytes: new Uint8Array([0, 0, 0, 24]),
      languageHint: 'ar',
    });

    expect(capturedUrl).toBe('https://api.elevenlabs.io/v1/speech-to-text');
    expect(capturedHeaders['xi-api-key']).toBe('el-secret-key');
    expect(capturedForm?.get('model_id')).toBe('scribe_v2');
    expect(capturedForm?.get('language_code')).toBe('ar');
    expect(capturedForm?.get('timestamps_granularity')).toBe('word');
    expect(capturedForm?.get('tag_audio_events')).toBe('false');
    const uploadedFile = capturedForm?.get('file') as File;
    expect(uploadedFile.name).toBe('peer-patient.m4a');
    expect(uploadedFile.type).toBe('audio/mp4');

    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({
      startMs: 200,
      endMs: 3100,
      text: 'السلام عليكم دكتور، هل أستمر على الدواء؟',
      language: 'ar',
    });
    expect(segments[0]?.confidence).toBeGreaterThan(0.95);
    expect(segments[0]?.confidence).toBeLessThanOrEqual(1);

    expect(segments[1]).toMatchObject({
      startMs: 3400,
      endMs: 4300,
      text: 'عندي صداع',
      language: 'ar',
    });
    expect(segments[1]?.confidence).toBeCloseTo(Math.exp(-0.05), 3);

    expect(segments[2]).toMatchObject({
      startMs: 5800,
      endMs: 7000,
      text: 'خفيف منذ أمس.',
      language: 'ar',
    });

    // Also verify long unpunctuated utterance (> 22 words) splits cleanly
    const manyWords = Array.from({ length: 26 }, (_, i) => [
      { text: `word${i + 1}`, start: i * 0.3, end: i * 0.3 + 0.25, type: 'word' },
      ...(i < 25 ? [{ text: ' ', start: i * 0.3 + 0.25, end: (i + 1) * 0.3, type: 'spacing' }] : []),
    ]).flat();

    const longProvider = new ElevenLabsScribeSttProvider({
      apiKey: 'el-long-key',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ language_code: 'en', words: manyWords }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    const longSegments = await longProvider.transcribeTrack({
      recordingId: 'rec-long',
      roomId: 'visit-long',
      peerId: 'peer-doc',
      participantId: 'doc-1',
      displayName: 'Doctor',
      trackOffsetMs: 0,
      mimeType: 'audio/webm;codecs=opus',
      audioBytes: new Uint8Array([1, 2, 3]),
    });
    expect(longSegments).toHaveLength(2);
    expect(longSegments[0]?.text.split(' ')).toHaveLength(22);
    expect(longSegments[1]?.text.split(' ')).toHaveLength(4);
  });

  test('ElevenLabsScribeSttProvider omits language_code for auto, forwards keyterms + xi-api-key, falls back to text, and handles errors safely', async () => {
    const capturedRequests: Array<{
      url: string;
      headers: Record<string, string>;
      languageCode: FormDataEntryValue | null;
      keyterms: FormDataEntryValue[];
      fileName: string;
      fileType: string;
    }> = [];

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData;
      const file = form.get('file') as File;
      capturedRequests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        languageCode: form.get('language_code'),
        keyterms: form.getAll('keyterms'),
        fileName: file.name,
        fileType: file.type,
      });
      return new Response(
        JSON.stringify({
          language_code: 'ar',
          text: 'المريض يأخذ ليسينوبريل عشرة ملغ يومياً',
          words: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const provider = new ElevenLabsScribeSttProvider({
      apiKey: 'el-super-secret-token',
      baseUrl: 'https://eu.elevenlabs.internal/',
      keyterms: ['  Lisinopril ', '', 'Atorvastatin', 'HbA1c  '],
      fetchImpl: fakeFetch,
    });

    const segments = await provider.transcribeTrack({
      recordingId: 'rec-2',
      roomId: 'visit-2',
      peerId: 'p-1',
      participantId: 'u-1',
      displayName: 'Doctor',
      trackOffsetMs: 0,
      mimeType: 'audio/ogg;codecs=opus',
      audioBytes: new Uint8Array([5, 6, 7]),
      languageHint: 'auto',
    });

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]?.url).toBe('https://eu.elevenlabs.internal/v1/speech-to-text');
    expect(capturedRequests[0]?.headers['xi-api-key']).toBe('el-super-secret-token');
    expect(capturedRequests[0]?.languageCode).toBeNull();
    expect(capturedRequests[0]?.keyterms).toEqual(['Lisinopril', 'Atorvastatin', 'HbA1c']);
    expect(capturedRequests[0]?.fileName).toBe('p-1.ogg');
    expect(capturedRequests[0]?.fileType).toBe('audio/ogg');

    // Falls back to single segment from `data.text` when `words` is empty
    expect(segments).toEqual([
      {
        startMs: 0,
        endMs: 0,
        text: 'المريض يأخذ ليسينوبريل عشرة ملغ يومياً',
        language: 'ar',
      },
    ]);

    // Constructor requires non-empty apiKey
    expect(() => new ElevenLabsScribeSttProvider({ apiKey: '   ' })).toThrow(
      'ElevenLabsScribeSttProvider requires an apiKey',
    );

    // Non-2xx response throws clean error without leaking apiKey
    const failingProvider = new ElevenLabsScribeSttProvider({
      apiKey: 'el-never-leak-me',
      fetchImpl: (async () =>
        new Response('{"detail":"quota_exceeded"}', {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    let caughtError: Error | null = null;
    try {
      await failingProvider.transcribeTrack({
        recordingId: 'rec-err',
        roomId: 'visit-err',
        peerId: 'p-err',
        participantId: 'u-err',
        displayName: 'Patient',
        trackOffsetMs: 0,
        mimeType: 'audio/wav',
        audioBytes: new Uint8Array([1, 2]),
      });
    } catch (err) {
      caughtError = err as Error;
    }
    expect(caughtError).not.toBeNull();
    expect(caughtError?.message).toContain('HTTP 429');
    expect(caughtError?.message).toContain('quota_exceeded');
    expect(caughtError?.message).not.toContain('el-never-leak-me');
  });
});
