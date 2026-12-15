import { Inject, Module, type OnModuleDestroy } from '@nestjs/common';
import type { IceServer } from '@scriptechn/meet-protocol';
import { MeetingModule, type MeetingModuleOptions } from '@scriptechn/meet-nestjs';
import { createRecorderEgressDriver } from '@scriptechn/meet-egress-recorder';
import {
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
        const recorder =
          process.env.RECORDER_CLIENT_ID && process.env.RECORDER_SECRET
            ? createRecorderEgressDriver({
                clientId: process.env.RECORDER_CLIENT_ID,
                secret: process.env.RECORDER_SECRET,
                recorderUrl: process.env.RECORDER_URL || undefined,
                redisUrl: process.env.REDIS_URL || undefined,
              })
            : undefined;

        const sttProvider = process.env.OPENAI_API_KEY
          ? createOpenAIWhisperSttProvider({ apiKey: process.env.OPENAI_API_KEY })
          : createMockSttProvider();

        const transcription = createTranscriptionPipeline({
          sttProvider,
          defaultLanguageHint: 'en',
        });

        if (recorder) {
          egressCleanup.hooks.push(() => recorder.close());
        }
        egressCleanup.hooks.push(() => transcription.close());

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
            requireConsentByDefault: true,
            autoTranscribe: true,
          },
          auth: {
            authorizeJoin: (ctx) => visitsService.authorizeJoin(ctx),
          },
          ice: {
            async getIceServers() {
              return iceServers;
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
            onTranscriptReady: (transcript) => {
              visitsService.handleTranscriptReady(transcript);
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
