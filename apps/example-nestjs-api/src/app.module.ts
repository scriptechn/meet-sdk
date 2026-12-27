import crypto from 'node:crypto';
import { Inject, Logger, Module, type OnModuleDestroy } from '@nestjs/common';
import type {
  IceServer,
  RecorderEgressDriver,
  SttProvider,
  TranscriptionPipelineDriver,
} from '@scriptechn/meet-protocol';
import { MeetingModule, type MeetingModuleOptions } from '@scriptechn/meet-nestjs';
import { createRecorderEgressDriver } from '@scriptechn/meet-egress-recorder';
import {
  createDeepgramSttProvider,
  createElevenLabsScribeSttProvider,
  createMockSttProvider,
  createOpenAIWhisperSttProvider,
  createTranscriptionPipeline,
} from '@scriptechn/meet-egress-transcription';
import {
  createConfiguredMediaPlane,
  type ResolvedMediaPlane,
} from './media-driver.factory.js';
import { LocalStorageService } from './storage.service.js';
import { VisitsModule } from './visits.module.js';
import { VisitsService } from './visits.service.js';

const TELEMED_MEDIA_PLANE = Symbol.for('TELEMED_MEDIA_PLANE');
const TELEMED_EGRESS_CLEANUP = Symbol.for('TELEMED_EGRESS_CLEANUP');

export function resolveDefaultLanguageHint(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = env.STT_LANGUAGE_HINT?.trim();
  if (!raw || raw.toLowerCase() === 'auto') {
    return undefined;
  }
  return raw;
}

function parseCsv(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/**
 * Resolves the configured Speech-to-Text provider in priority order:
 * 1. `ELEVENLABS_API_KEY` -> ElevenLabs Scribe (`scribe_v2` by default, Arabic + medical keyterms)
 * 2. `DEEPGRAM_API_KEY` -> Deepgram (`nova-3-medical` by default)
 * 3. `OPENAI_API_KEY` or `WHISPER_BASE_URL` -> OpenAI Cloud Whisper or Self-Hosted Whisper (`faster-whisper-server` / `speaches`)
 * 4. Fallback -> built-in `MockSttProvider` for zero-key local development
 */
export function createConfiguredSttProvider(
  env: Record<string, string | undefined> = process.env,
): SttProvider {
  const elevenLabsKey = env.ELEVENLABS_API_KEY?.trim();
  if (elevenLabsKey) {
    const modelId = env.ELEVENLABS_MODEL?.trim();
    const keyterms = parseCsv(env.ELEVENLABS_KEYTERMS);
    return createElevenLabsScribeSttProvider({
      apiKey: elevenLabsKey,
      ...(modelId ? { modelId } : {}),
      ...(keyterms ? { keyterms } : {}),
    });
  }

  const deepgramKey = env.DEEPGRAM_API_KEY?.trim();
  if (deepgramKey) {
    return createDeepgramSttProvider({
      apiKey: deepgramKey,
      ...(env.DEEPGRAM_MODEL?.trim() ? { model: env.DEEPGRAM_MODEL.trim() } : {}),
    });
  }

  const openAiKey = env.OPENAI_API_KEY?.trim();
  const whisperBaseUrl = env.WHISPER_BASE_URL?.trim();
  if (openAiKey || whisperBaseUrl) {
    const parsedTimeout = Number.parseInt(env.WHISPER_TIMEOUT_MS?.trim() ?? '', 10);
    const timeoutMs =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? parsedTimeout
        : whisperBaseUrl
          ? 300_000
          : 120_000;
    return createOpenAIWhisperSttProvider({
      apiKey: openAiKey || 'local',
      baseUrl: whisperBaseUrl || 'https://api.openai.com/v1',
      model:
        env.WHISPER_MODEL?.trim() ||
        (whisperBaseUrl ? 'Systran/faster-whisper-small' : 'whisper-1'),
      timeoutMs,
    });
  }

  return createMockSttProvider();
}

function parseIceServersFromEnv(): IceServer[] {
  const raw = process.env.ICE_SERVERS_JSON?.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as IceServer[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    } catch {
      // Fallback to default public STUN
    }
  }
  return [{ urls: 'stun:stun.l.google.com:19302' }];
}

/**
 * Mints ephemeral HMAC-SHA1 TURN credentials compatible with coturn `use-auth-secret`
 * (draft-uberti-behave-turn-rest-00). Never uses static TURN passwords.
 */
function mintEphemeralTurnIceServer(participantId: string): IceServer | null {
  const turnSecret = process.env.TURN_SECRET?.trim();
  if (!turnSecret) {
    return null;
  }

  const configuredUrls = process.env.TURN_URLS?.split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  const turnHost = process.env.TURN_HOST?.trim() || process.env.MEET_DOMAIN?.trim();

  const urls =
    configuredUrls && configuredUrls.length > 0
      ? configuredUrls
      : turnHost
        ? [
            `turn:${turnHost}:3478?transport=udp`,
            `turn:${turnHost}:3478?transport=tcp`,
            `turns:${turnHost}:5349?transport=tcp`,
          ]
        : [];

  if (urls.length === 0) {
    return null;
  }

  const ttlSeconds = Math.max(
    60,
    Number.parseInt(process.env.TURN_CREDENTIAL_TTL_SECONDS ?? '3600', 10) || 3600,
  );
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const safeParticipant = participantId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'peer';
  const username = `${expiry}:${safeParticipant}`;
  const credential = crypto.createHmac('sha1', turnSecret).update(username).digest('base64');

  return {
    urls,
    username,
    credential,
  };
}

@Module({
  providers: [
    {
      provide: TELEMED_MEDIA_PLANE,
      useFactory: async () => createConfiguredMediaPlane(),
    },
    {
      provide: TELEMED_EGRESS_CLEANUP,
      useValue: { hooks: [] as Array<() => Promise<void>> },
    },
  ],
  exports: [TELEMED_MEDIA_PLANE, TELEMED_EGRESS_CLEANUP],
})
class MediaPlaneModule implements OnModuleDestroy {
  constructor(
    @Inject(TELEMED_MEDIA_PLANE) private readonly mediaPlane: ResolvedMediaPlane,
    @Inject(TELEMED_EGRESS_CLEANUP)
    private readonly egressCleanup: { hooks: Array<() => Promise<void>> },
  ) {}

  async onModuleDestroy(): Promise<void> {
    for (const hook of this.egressCleanup.hooks.splice(0)) {
      await hook().catch(() => {});
    }
    await this.mediaPlane.close();
  }
}

@Module({
  imports: [
    VisitsModule,
    MediaPlaneModule,
    MeetingModule.forRootAsync({
      global: true,
      imports: [VisitsModule, MediaPlaneModule],
      inject: [VisitsService, LocalStorageService, TELEMED_MEDIA_PLANE, TELEMED_EGRESS_CLEANUP],
      useFactory: async (
        visitsService: VisitsService,
        storageService: LocalStorageService,
        mediaPlane: ResolvedMediaPlane,
        egressCleanup: { hooks: Array<() => Promise<void>> },
      ): Promise<MeetingModuleOptions> => {
        const rawRecorder =
          process.env.RECORDER_CLIENT_ID && process.env.RECORDER_SECRET
            ? createRecorderEgressDriver({
                clientId: process.env.RECORDER_CLIENT_ID,
                secret: process.env.RECORDER_SECRET,
                recorderUrl: process.env.RECORDER_URL || undefined,
                redisUrl: process.env.REDIS_URL || undefined,
              })
            : undefined;

        let recorder: RecorderEgressDriver | undefined;
        if (rawRecorder) {
          const unsubRecorderArtifacts = rawRecorder.onArtifactEvent((artifact) => {
            if (artifact.status === 'starting' || artifact.status === 'recording') {
              visitsService.onRecordingStarted(
                artifact.roomId,
                artifact.recordingId,
                artifact.prefix,
                artifact.startedAt,
              );
            } else if (
              artifact.status === 'stopping' ||
              artifact.status === 'captured' ||
              artifact.status === 'composing'
            ) {
              visitsService.onRecordingComposing(artifact);
            } else if (artifact.status === 'ready') {
              visitsService.onRecordingComplete(artifact, { expectingTranscription: true });
            } else if (artifact.status === 'failed') {
              visitsService.onRecordingFailed(artifact);
            }
          });

          recorder = {
            ...rawRecorder,
            async startRecording(params, mediaDriver) {
              const res = await rawRecorder.startRecording(params, mediaDriver);
              visitsService.onRecordingStarted(
                params.roomId,
                params.recordingId,
                params.prefix ?? '',
              );
              return res;
            },
            async stopRecording(recordingId, reason) {
              visitsService.onRecordingComposing({ recordingId });
              await rawRecorder.stopRecording(recordingId, reason);
            },
          };

          egressCleanup.hooks.push(async () => {
            unsubRecorderArtifacts();
            await rawRecorder.close();
          });
        }

        const sttProvider = createConfiguredSttProvider();
        const defaultLanguageHint = resolveDefaultLanguageHint();
        const rawTranscription = createTranscriptionPipeline({
          sttProvider,
          ...(defaultLanguageHint ? { defaultLanguageHint } : {}),
        });

        const transcription: TranscriptionPipelineDriver = {
          ...rawTranscription,
          async transcribeRecording(params) {
            visitsService.onRecordingComplete(params.artifact, {
              expectingTranscription: true,
            });
            try {
              return await rawTranscription.transcribeRecording(params);
            } catch (err) {
              visitsService.onTranscriptionFailed({
                recordingId: params.artifact.recordingId,
                roomId: params.artifact.roomId,
                prefix: params.artifact.prefix,
                startedAt: params.artifact.startedAt,
                failReason:
                  err instanceof Error ? `transcription_failed: ${err.message}` : 'transcription_failed',
              });
              throw err;
            }
          },
        };

        egressCleanup.hooks.push(() => rawTranscription.close());

        const iceServers = parseIceServersFromEnv();

        return {
          path: '/meet-ws',
          media: mediaPlane.driver,
          ...(mediaPlane.redis ? { redis: mediaPlane.redis } : {}),
          storage: storageService.getAdapter(),
          ...(recorder ? { recorder } : {}),
          transcription,
          encryption: {
            mode: 'optional',
          },
          recording: {
            // `AUTOMATIC_RECORDING=true` records every visit without anyone pressing a button
            automatic: Boolean(recorder) && process.env.AUTOMATIC_RECORDING === 'true',
            requireConsentByDefault: true,
            autoTranscribe: true,
          },
          auth: {
            authorizeJoin: (ctx) => visitsService.authorizeJoin(ctx),
          },
          ice: {
            async getIceServers(participant) {
              const turnServer = mintEphemeralTurnIceServer(participant.participantId);
              return turnServer ? [...iceServers, turnServer] : iceServers;
            },
          },
          chat: {
            onMessage: (roomId, message) => {
              visitsService.saveVisitMessage(roomId, message);
            },
            loadHistory: async (roomId, opts) =>
              visitsService.loadVisitMessages(roomId, opts),
          },
          events: {
            onRecordingReady: (artifact) => {
              visitsService.onRecordingComplete(artifact, { expectingTranscription: true });
            },
            onRecordingFailed: (artifact) => {
              visitsService.onRecordingFailed(artifact);
            },
            onRecordingInterrupted: ({ roomId, recordingId, reason, error }) => {
              Logger.warn(
                `Visit ${roomId} is not being recorded (${recordingId}: ${error ?? reason})`,
                'Recording',
              );
            },
            onTranscriptReady: async (transcript) => {
              await visitsService.handleTranscriptReady(transcript);
            },
            onAuditEvent: (event) => {
              visitsService.recordAuditEvent(event);
            },
          },
        };
      },
    }),
  ],
})
export class AppModule {}
