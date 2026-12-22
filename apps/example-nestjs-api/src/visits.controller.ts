import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import {
  MeetProtocolError,
  type TranscriptDocument,
} from '@scriptechn/meet-protocol';
import { LocalStorageService } from './storage.service.js';
import type {
  CreatePrescriptionInput,
  TelemedRole,
  VisitRecordingRecord,
  VisitRecordingWithUrls,
  VisitSummaryResponse,
  VisitTokenPayload,
} from './types.js';
import { VisitsService } from './visits.service.js';

const PRESIGNED_RECORDING_TTL_SECONDS = 3600;

async function readRequestBodyBytes(
  req: IncomingMessage & { rawBody?: Buffer; body?: unknown },
): Promise<Uint8Array> {
  if (Buffer.isBuffer(req.rawBody)) {
    return new Uint8Array(req.rawBody);
  }
  if (Buffer.isBuffer(req.body)) {
    return new Uint8Array(req.body);
  }
  if (typeof req.body === 'string') {
    return new TextEncoder().encode(req.body);
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length > 0) {
    return new Uint8Array(Buffer.concat(chunks));
  }

  if (req.body && typeof req.body === 'object' && Object.keys(req.body as object).length > 0) {
    return new TextEncoder().encode(JSON.stringify(req.body));
  }

  return new Uint8Array(0);
}

@Controller('api')
export class VisitsController {
  constructor(
    @Inject(VisitsService) private readonly visitsService: VisitsService,
    @Inject(LocalStorageService) private readonly storageService: LocalStorageService,
  ) {}

  @Get('health')
  health() {
    return {
      ok: true,
      service: 'telemedicine-nestjs-api',
      mediaMode: process.env.MEDIA_MODE === 'remote' ? 'remote' : 'embedded',
      storageMode: this.storageService.mode,
      wsPath: '/meet-ws',
    };
  }

  @Get('visits')
  listVisits() {
    return {
      visits: this.visitsService.listVisits(),
    };
  }

  @Get('visits/:visitId')
  getVisit(@Param('visitId') visitId: string) {
    const visit = this.visitsService.getOrCreateVisit(visitId);
    return {
      visit,
      prescriptions: this.visitsService.listPrescriptions(visit.visitId),
      hasSummary: this.visitsService.getVisitSummary(visit.visitId) !== null,
      recordingStatus: this.visitsService.getRecordingStatus(visit.visitId),
    };
  }

  @Post('visits/:visitId/token')
  createVisitToken(
    @Param('visitId') visitId: string,
    @Body()
    body: {
      role?: string;
      displayName?: string;
      lobby?: boolean;
    },
  ) {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_TOKEN_ENDPOINT !== 'true') {
      throw new ForbiddenException('Demo token endpoint is disabled in production');
    }
    const role = body?.role;
    if (role !== 'doctor' && role !== 'patient') {
      throw new BadRequestException('Field "role" must be either "doctor" or "patient"');
    }

    // Derive participantId strictly server-side (never accept client-supplied participantId impersonation)
    const minted = this.visitsService.mintVisitToken(visitId, {
      role: role as TelemedRole,
      displayName: body.displayName,
      ...(body.lobby === true && role === 'patient' ? { lobby: true } : {}),
    });
    const visit = this.visitsService.getOrCreateVisit(minted.visitId);

    return {
      ...minted,
      visit,
    };
  }

  /**
   * Verifies `Authorization: Bearer <visit-token>` on clinical visit endpoints:
   * - In production (`NODE_ENV === 'production'`), a valid Bearer token scoped to `visitId`
   *   (and matching `requiredRole` when specified) is strictly REQUIRED.
   * - In non-production (`NODE_ENV !== 'production'`), unauthenticated calls without an
   *   `Authorization` header are allowed for local dev convenience, while ANY provided
   *   `Authorization` header is still strictly validated and rejected if invalid/mismatched.
   */
  private verifyClinicalBearerAuth(
    visitId: string,
    authHeader: string | undefined,
    opts?: { requiredRole?: TelemedRole },
  ): VisitTokenPayload | null {
    const trimmedHeader = authHeader?.trim();
    if (!trimmedHeader) {
      if (process.env.NODE_ENV === 'production') {
        throw new UnauthorizedException(
          'Missing Authorization: Bearer <visit-token> header',
        );
      }
      return null;
    }

    const match = /^Bearer\s+(\S+)$/i.exec(trimmedHeader);
    if (!match?.[1]) {
      throw new UnauthorizedException(
        'Invalid Authorization header format; expected "Bearer <token>"',
      );
    }

    const payload = this.visitsService.verifyVisitToken(match[1]);
    if (!payload) {
      throw new UnauthorizedException('Invalid or expired visit token');
    }

    const targetVisitId = visitId.trim() || 'visit-101';
    if (payload.visitId !== targetVisitId) {
      throw new ForbiddenException(
        `Visit token is scoped to "${payload.visitId}", not "${targetVisitId}"`,
      );
    }

    if (opts?.requiredRole && payload.role !== opts.requiredRole) {
      throw new ForbiddenException(
        `Role "${payload.role}" is not permitted to perform this action (requires "${opts.requiredRole}")`,
      );
    }

    return payload;
  }

  @Get('visits/:visitId/messages')
  getVisitMessages(
    @Param('visitId') visitId: string,
    @Headers('authorization') authorization?: string,
    @Query('limit') limitRaw?: string,
    @Query('before') beforeRaw?: string,
  ) {
    this.verifyClinicalBearerAuth(visitId, authorization);
    const limit = limitRaw ? Math.max(1, Math.min(200, Number(limitRaw) || 100)) : 100;
    const before = beforeRaw ? Number(beforeRaw) : undefined;
    return {
      visitId,
      messages: this.visitsService.loadVisitMessages(visitId, {
        limit,
        ...(Number.isFinite(before) ? { before } : {}),
      }),
    };
  }

  @Post('visits/:visitId/prescriptions')
  createPrescription(
    @Param('visitId') visitId: string,
    @Body() body: Partial<CreatePrescriptionInput>,
    @Headers('authorization') authorization?: string,
  ) {
    const caller = this.verifyClinicalBearerAuth(visitId, authorization, {
      requiredRole: 'doctor',
    });

    if (!body?.medication?.trim() || !body?.dosage?.trim() || !body?.frequency?.trim()) {
      throw new BadRequestException('medication, dosage, and frequency are required');
    }

    const prescription = this.visitsService.createPrescription(visitId, {
      medication: body.medication,
      dosage: body.dosage,
      frequency: body.frequency,
      duration: body.duration,
      instructions: body.instructions,
      prescribedBy: body.prescribedBy || caller?.displayName,
    });

    return { prescription };
  }

  @Get('visits/:visitId/prescriptions')
  listPrescriptions(
    @Param('visitId') visitId: string,
    @Headers('authorization') authorization?: string,
  ) {
    this.verifyClinicalBearerAuth(visitId, authorization);
    return {
      visitId,
      prescriptions: this.visitsService.listPrescriptions(visitId),
    };
  }

  private async signRecordingArtifacts(
    rec: VisitRecordingRecord,
  ): Promise<VisitRecordingWithUrls> {
    const storage = this.storageService.getAdapter();
    const presignOptional = async (
      key: string | undefined,
      fileName: string,
    ): Promise<{ url?: string; expiresAt?: number }> => {
      if (!key) return {};
      try {
        const res = await storage.createPresignedDownload({
          key,
          fileName,
          expiresInSeconds: PRESIGNED_RECORDING_TTL_SECONDS,
        });
        return { url: res.downloadUrl, expiresAt: res.expiresAt };
      } catch {
        return {};
      }
    };

    const resolvedAudioKey = rec.mixedAudioKey ?? rec.audioKey;
    const primaryKey = rec.compositeKey ?? resolvedAudioKey ?? rec.manifestKey;

    const inferAudioFormat = (key?: string): { ext: string; mimeType: string } => {
      const lower = (key ?? '').toLowerCase();
      if (lower.endsWith('.webm')) return { ext: 'webm', mimeType: 'audio/webm' };
      if (lower.endsWith('.ogg')) return { ext: 'ogg', mimeType: 'audio/ogg' };
      if (lower.endsWith('.opus')) return { ext: 'opus', mimeType: 'audio/opus' };
      if (lower.endsWith('.mp3')) return { ext: 'mp3', mimeType: 'audio/mpeg' };
      if (lower.endsWith('.wav')) return { ext: 'wav', mimeType: 'audio/wav' };
      return { ext: 'm4a', mimeType: 'audio/mp4' };
    };
    const audioFmt = inferAudioFormat(resolvedAudioKey);

    const headOptionalSize = async (key: string | undefined): Promise<number | undefined> => {
      if (!key) return undefined;
      try {
        const head = await storage.headObject(key);
        return head.exists && typeof head.size === 'number' ? head.size : undefined;
      } catch {
        return undefined;
      }
    };

    const [composite, audio, thumbnail, manifest, transcript, headedSize] = await Promise.all([
      presignOptional(rec.compositeKey, `${rec.recordingId}-composite.mp4`),
      presignOptional(resolvedAudioKey, `${rec.recordingId}-audio.${audioFmt.ext}`),
      presignOptional(rec.thumbnailKey, `${rec.recordingId}-thumbnail.jpg`),
      presignOptional(rec.manifestKey, `${rec.recordingId}-manifest.json`),
      presignOptional(rec.transcriptKey, `${rec.recordingId}-transcript.json`),
      rec.sizeBytes !== undefined ? Promise.resolve(rec.sizeBytes) : headOptionalSize(primaryKey),
    ]);

    const urlsExpiresAt =
      composite.expiresAt ??
      audio.expiresAt ??
      thumbnail.expiresAt ??
      manifest.expiresAt ??
      transcript.expiresAt;

    const primaryUrl = composite.url ?? audio.url;
    const isVideo = Boolean(composite.url || rec.compositeKey);
    const isAudioOnly = !isVideo && Boolean(audio.url || resolvedAudioKey);
    const fileName = isVideo
      ? `${rec.recordingId}-composite.mp4`
      : isAudioOnly
        ? `${rec.recordingId}-audio.${audioFmt.ext}`
        : `${rec.recordingId}.mp4`;
    const kind = isVideo ? 'video' : isAudioOnly ? 'audio' : 'composite';
    const label = isVideo
      ? 'Consultation Video Recording'
      : isAudioOnly
        ? 'Consultation Audio Recording'
        : 'Consultation Recording';
    const mimeType = isVideo ? 'video/mp4' : isAudioOnly ? audioFmt.mimeType : undefined;
    const resolvedSize = rec.sizeBytes ?? headedSize;

    return {
      ...rec,
      ...(resolvedAudioKey ? { mixedAudioKey: resolvedAudioKey, audioKey: resolvedAudioKey } : {}),
      id: rec.recordingId,
      label,
      fileName,
      kind,
      ...(primaryKey ? { key: primaryKey } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(resolvedSize !== undefined ? { sizeBytes: resolvedSize, size: resolvedSize } : {}),
      ...(primaryUrl ? { url: primaryUrl, downloadUrl: primaryUrl } : {}),
      ...(composite.url ? { compositeUrl: composite.url } : {}),
      ...(audio.url ? { audioUrl: audio.url } : {}),
      ...(thumbnail.url ? { thumbnailUrl: thumbnail.url } : {}),
      ...(manifest.url ? { manifestUrl: manifest.url } : {}),
      ...(transcript.url ? { transcriptUrl: transcript.url } : {}),
      ...(urlsExpiresAt ? { urlsExpiresAt } : {}),
    };
  }

  @Get('visits/:visitId/summary')
  async getVisitSummary(
    @Param('visitId') visitId: string,
    @Headers('authorization') authorization?: string,
  ): Promise<VisitSummaryResponse> {
    this.verifyClinicalBearerAuth(visitId, authorization);
    const summary = this.visitsService.getVisitSummary(visitId);
    const status = this.visitsService.getRecordingStatus(visitId);
    const failReason = this.visitsService.getRecordingFailure(visitId);
    const rawRecordings = this.visitsService.listVisitRecordings(visitId);
    const segments = this.visitsService.getVisitSegments(visitId);

    if (!summary && status === 'idle') {
      throw new NotFoundException(
        `No clinical SOAP summary available yet for visit "${visitId}"`,
      );
    }

    const recordings = await Promise.all(
      rawRecordings.map((rec) => this.signRecordingArtifacts(rec)),
    );

    const transcript =
      summary || segments.length > 0
        ? {
            ...(summary?.recordingId ? { recordingId: summary.recordingId } : {}),
            ...(summary?.provider ? { provider: summary.provider } : {}),
            ...(summary?.language ? { language: summary.language } : {}),
            ...(summary?.generatedAt ? { generatedAt: summary.generatedAt } : {}),
            segments,
            ...(summary?.transcriptFullText ? { fullText: summary.transcriptFullText } : {}),
          }
        : null;

    if (summary) {
      return {
        status: 'ready',
        summary,
        recordings,
        segments,
        transcript,
      };
    }

    return {
      status,
      summary: null,
      recordings,
      segments,
      transcript,
      ...(failReason ? { failReason } : {}),
    };
  }

  /**
   * Local demo helper that feeds a sample transcript through `handleTranscriptReady`
   * so developers can preview the Clinical SOAP Note Summary without a live STT key.
   */
  @Post('visits/:visitId/simulate-transcript')
  async simulateTranscript(
    @Param('visitId') visitId: string,
    @Headers('authorization') authorization?: string,
  ) {
    this.verifyClinicalBearerAuth(visitId, authorization);
    const visit = this.visitsService.getOrCreateVisit(visitId);
    const sampleDoc: TranscriptDocument = {
      recordingId: `rec-demo-${Date.now()}`,
      roomId: visit.visitId,
      generatedAt: Date.now(),
      provider: 'mock',
      language: 'en',
      segments: [
        {
          id: 'seg-1',
          peerId: 'peer-patient',
          participantId: 'patient-demo',
          displayName: visit.patientName,
          role: 'patient',
          startMs: 1200,
          endMs: 6800,
          text: 'My morning blood pressure readings have averaged around 132 over 84 with mild headaches twice this week.',
        },
        {
          id: 'seg-2',
          peerId: 'peer-doctor',
          participantId: 'doctor-demo',
          displayName: visit.doctorName,
          role: 'doctor',
          startMs: 7400,
          endMs: 14900,
          text: 'Your labs and renal function look reassuring. Let us continue Lisinopril 10mg daily, increase hydration, and track morning readings for two weeks.',
        },
      ],
      fullText: `${visit.patientName}: My morning blood pressure readings have averaged around 132 over 84 with mild headaches twice this week.\n${visit.doctorName}: Your labs and renal function look reassuring. Let us continue Lisinopril 10mg daily, increase hydration, and track morning readings for two weeks.`,
    };

    const summary = await this.visitsService.handleTranscriptReady(sampleDoc);
    return {
      status: 'ready',
      summary,
      segments: sampleDoc.segments,
    };
  }

  // --- Local HTTP Dev Storage Routes (active when S3_BUCKET is not set) ---

  @Put('storage/object')
  async putDevStorageObject(
    @Query('key') key: string,
    @Query('expires') expires: string,
    @Query('token') token: string,
    @Req() req: IncomingMessage & { rawBody?: Buffer; body?: unknown },
    @Res() res: ServerResponse,
  ) {
    const mem = this.storageService.getMemoryAdapter();
    if (!mem) {
      throw new NotFoundException('Local dev storage route is disabled in S3 mode');
    }
    if (!key || !expires || !token) {
      throw new BadRequestException('Missing key, expires, or token query parameter');
    }
    if (!this.storageService.verifySignedQuery({ op: 'put', key, expires, token })) {
      throw new ForbiddenException('Invalid or expired upload signature');
    }

    const bytes = await readRequestBodyBytes(req);
    const contentType =
      typeof req.headers['content-type'] === 'string'
        ? req.headers['content-type'].split(';')[0]!.trim()
        : 'application/octet-stream';

    await mem.putObject({
      key,
      body: bytes,
      contentType,
    });

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, key, size: bytes.byteLength }));
  }

  @Get('storage/object')
  async getDevStorageObject(
    @Query('key') key: string,
    @Query('expires') expires: string,
    @Query('token') token: string,
    @Query('disposition') disposition: string | undefined,
    @Res() res: ServerResponse,
  ) {
    const mem = this.storageService.getMemoryAdapter();
    if (!mem) {
      throw new NotFoundException('Local dev storage route is disabled in S3 mode');
    }
    if (!key || !expires || !token) {
      throw new BadRequestException('Missing key, expires, or token query parameter');
    }
    if (!this.storageService.verifySignedQuery({ op: 'get', key, expires, token })) {
      throw new ForbiddenException('Invalid or expired download signature');
    }

    try {
      const head = await mem.headObject(key);
      const bytes = await mem.getObject(key);

      res.statusCode = 200;
      res.setHeader('Content-Type', head.contentType ?? 'application/octet-stream');
      res.setHeader('Content-Length', String(bytes.byteLength));
      // Always force attachment + nosniff + sandbox CSP (never trust unsigned query disposition!)
      res.setHeader('Content-Disposition', 'attachment');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.end(Buffer.from(bytes));
    } catch (err) {
      if (err instanceof MeetProtocolError && err.code === 'FILE_NOT_FOUND') {
        throw new NotFoundException('Object not found');
      }
      throw err;
    }
  }
}
