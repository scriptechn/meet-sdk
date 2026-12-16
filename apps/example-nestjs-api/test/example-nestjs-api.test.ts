import 'reflect-metadata';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  decryptEnvelope,
  deriveSessionAesKey,
  encryptEnvelope,
  generateEcdhKeyPair,
  type ChatMessage,
  type EncryptedEnvelope,
  type PresignedDownloadResult,
  type PresignedUploadResult,
  type RoomStateSnapshot,
  type WireEventFrame,
  type WireResponseFrame,
} from '@scriptechn/meet-protocol';
import { AppModule, createConfiguredSttProvider, resolveDefaultLanguageHint } from '../src/app.module.js';
import { LocalStorageService } from '../src/storage.service.js';
import { VisitsService } from '../src/visits.service.js';
import { configureStaticWebUi } from '../src/web-static.js';
import type {
  MintedVisitToken,
  PrescriptionRecord,
  SoapNoteSummary,
  VisitSummaryResponse,
} from '../src/types.js';

interface TestWsClient {
  ws: WebSocket;
  rpc<T = unknown>(action: string, data?: unknown): Promise<T>;
  waitForEvent<T = unknown>(eventName: string, timeoutMs?: number): Promise<T>;
  close(): void;
}

async function connectWsClient(url: string): Promise<TestWsClient> {
  const ws = await new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.addEventListener('open', () => resolve(socket), { once: true });
    socket.addEventListener(
      'error',
      () => reject(new Error(`Failed to connect WebSocket to ${url}`)),
      { once: true },
    );
  });

  const pendingResponses = new Map<
    string,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error & { code?: string }) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const eventQueue: WireEventFrame[] = [];
  const eventWaiters: Array<{
    eventName: string;
    resolve: (data: unknown) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  ws.addEventListener('message', (ev) => {
    const frame = JSON.parse(String(ev.data)) as WireResponseFrame | WireEventFrame;
    if (frame.type === 'res') {
      const pending = pendingResponses.get(frame.id);
      if (!pending) return;
      pendingResponses.delete(frame.id);
      clearTimeout(pending.timer);
      if (!frame.ok) {
        const err = new Error(frame.error?.message ?? 'RPC_ERROR') as Error & { code?: string };
        err.code = frame.error?.code;
        pending.reject(err);
      } else {
        pending.resolve(frame.data);
      }
    } else if (frame.type === 'evt') {
      const idx = eventWaiters.findIndex((w) => w.eventName === frame.event);
      if (idx >= 0) {
        const waiter = eventWaiters.splice(idx, 1)[0]!;
        clearTimeout(waiter.timer);
        waiter.resolve(frame.data);
      } else {
        eventQueue.push(frame);
      }
    }
  });

  return {
    ws,
    rpc<T = unknown>(action: string, data: unknown = {}): Promise<T> {
      const id = `req_${Math.random().toString(36).slice(2, 10)}`;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingResponses.delete(id);
          reject(new Error(`RPC timeout for ${action}`));
        }, 5000);
        pendingResponses.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
          timer,
        });
        ws.send(JSON.stringify({ type: 'req', id, action, data }));
      });
    },
    waitForEvent<T = unknown>(eventName: string, timeoutMs = 5000): Promise<T> {
      const queuedIdx = eventQueue.findIndex((e) => e.event === eventName);
      if (queuedIdx >= 0) {
        return Promise.resolve(eventQueue.splice(queuedIdx, 1)[0]!.data as T);
      }
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = eventWaiters.findIndex((w) => w.timer === timer);
          if (idx >= 0) eventWaiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for event "${eventName}"`));
        }, timeoutMs);
        eventWaiters.push({
          eventName,
          resolve: resolve as (v: unknown) => void,
          reject,
          timer,
        });
      });
    },
    close() {
      ws.close();
    },
  };
}

describe('Telemedicine NestJS API (apps/example-nestjs-api)', () => {
  test('mints HMAC visit tokens, runs encrypted Doctor<->Patient chat persisted via Option B, enforces FORBIDDEN on patient kick, supports local file upload & SOAP summary', async () => {
    const app = await NestFactory.create(AppModule, {
      logger: false,
      rawBody: true,
    });
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const wsUrl = `ws://127.0.0.1:${address.port}/meet-ws`;

    const storageService = app.get(LocalStorageService);
    storageService.setBaseUrl(baseUrl);

    const visitId = 'visit-e2e-101';
    let doctorWs: TestWsClient | null = null;
    let patientWs: TestWsClient | null = null;

    try {
      // 1. Fetch Doctor and Patient HMAC visit tokens over HTTP
      const docTokenRes = await fetch(`${baseUrl}/api/visits/${visitId}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'doctor', displayName: 'Dr. Sarah Chen' }),
      });
      expect(docTokenRes.status).toBe(201);
      const docTokenData = (await docTokenRes.json()) as MintedVisitToken;
      expect(docTokenData.role).toBe('doctor');
      expect(docTokenData.visitId).toBe(visitId);
      expect(docTokenData.token.includes('.')).toBe(true);

      const patTokenRes = await fetch(`${baseUrl}/api/visits/${visitId}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'patient', displayName: 'Alex Rivera' }),
      });
      expect(patTokenRes.status).toBe(201);
      const patTokenData = (await patTokenRes.json()) as MintedVisitToken;
      expect(patTokenData.role).toBe('patient');

      // 2. Connect Doctor & Patient over /meet-ws with ECDH P-256 + AES-256-GCM key exchange
      doctorWs = await connectWsClient(wsUrl);
      patientWs = await connectWsClient(wsUrl);

      const docKeys = await generateEcdhKeyPair();
      const docSnapshot = await doctorWs.rpc<RoomStateSnapshot>('session.join', {
        roomId: visitId,
        token: docTokenData.token,
        clientPublicKey: docKeys.publicKeyRaw,
      });
      expect(docSnapshot.status).toBe('joined');
      expect(docSnapshot.me.role).toBe('doctor');
      expect(docSnapshot.me.permissions).toContain('recording:control');
      expect(docSnapshot.me.permissions).toContain('room:moderate');
      expect(docSnapshot.serverPublicKey).toBeTruthy();

      const docAesKey = await deriveSessionAesKey({
        privateKey: docKeys.privateKey,
        peerPublicKeyRaw: docSnapshot.serverPublicKey!,
        salt: `${docSnapshot.roomId}:${docSnapshot.sessionId}`,
      });

      const patKeys = await generateEcdhKeyPair();
      const patSnapshot = await patientWs.rpc<RoomStateSnapshot>('session.join', {
        roomId: visitId,
        token: patTokenData.token,
        clientPublicKey: patKeys.publicKeyRaw,
      });
      expect(patSnapshot.status).toBe('joined');
      expect(patSnapshot.me.role).toBe('patient');
      expect(patSnapshot.me.permissions).toContain('chat:send');
      expect(patSnapshot.me.permissions).not.toContain('room:moderate');
      expect(patSnapshot.serverPublicKey).toBeTruthy();

      const patAesKey = await deriveSessionAesKey({
        privateKey: patKeys.privateKey,
        peerPublicKeyRaw: patSnapshot.serverPublicKey!,
        salt: `${patSnapshot.roomId}:${patSnapshot.sessionId}`,
      });

      // 3. Doctor sends an encrypted chat message -> Patient receives encrypted event & decrypts it
      const patMsgPromise = patientWs.waitForEvent<{
        messageId: string;
        envelope: EncryptedEnvelope;
      }>('chat.message');

      const envelope = await encryptEnvelope({
        key: docAesKey,
        kid: docSnapshot.encryptionKeyId ?? docSnapshot.sessionId,
        payload: {
          text: 'Your HbA1c looks stable at 5.9%. Continue Lisinopril 10mg.',
          clientMessageId: 'msg-doc-1',
        },
        aad: visitId,
      });

      await doctorWs.rpc('chat.send', {
        envelope,
        clientMessageId: 'msg-doc-1',
      });

      const incoming = await patMsgPromise;
      expect(incoming.envelope).toBeTruthy();
      const decrypted = await decryptEnvelope<{ text: string }>({
        key: patAesKey,
        envelope: incoming.envelope,
        expectedAad: visitId,
      });
      expect(decrypted.text).toBe(
        'Your HbA1c looks stable at 5.9%. Continue Lisinopril 10mg.',
      );

      // 4. Verify Option B persistence in GET /api/visits/:visitId/messages
      const messagesRes = await fetch(`${baseUrl}/api/visits/${visitId}/messages`);
      expect(messagesRes.status).toBe(200);
      const messagesBody = (await messagesRes.json()) as {
        visitId: string;
        messages: ChatMessage[];
      };
      expect(messagesBody.messages.length).toBe(1);
      expect(messagesBody.messages[0]!.text).toBe(
        'Your HbA1c looks stable at 5.9%. Continue Lisinopril 10mg.',
      );
      expect(messagesBody.messages[0]!.senderDisplayName).toBe('Dr. Sarah Chen');

      // 5. Verify local dev HTTP PUT/GET file upload works without AWS credentials
      const fileBytes = new TextEncoder().encode('CBC Panel: WBC 6.2, RBC 4.8');
      const uploadMeta = await doctorWs.rpc<PresignedUploadResult>('chat.requestUpload', {
        fileName: 'lab-panel.txt',
        mimeType: 'text/plain',
        size: fileBytes.byteLength,
      });
      expect(uploadMeta.uploadUrl).toContain(`${baseUrl}/api/storage/object`);

      const putRes = await fetch(uploadMeta.uploadUrl, {
        method: 'PUT',
        headers: uploadMeta.headers,
        body: fileBytes,
      });
      expect(putRes.status).toBe(200);

      await doctorWs.rpc('chat.send', {
        text: 'Lab attachment',
        attachmentIds: [uploadMeta.fileId],
      });

      const downloadMeta = await patientWs.rpc<PresignedDownloadResult>('chat.requestDownload', {
        fileId: uploadMeta.fileId,
      });
      const getRes = await fetch(downloadMeta.downloadUrl);
      expect(getRes.status).toBe(200);
      expect(await getRes.text()).toBe('CBC Panel: WBC 6.2, RBC 4.8');

      // 6. Verify Patient CANNOT kick Doctor -> strict default-deny FORBIDDEN!
      let kickError: (Error & { code?: string }) | null = null;
      try {
        await patientWs.rpc('moderator.kickPeer', { peerId: docSnapshot.peerId });
      } catch (err) {
        kickError = err as Error & { code?: string };
      }
      expect(kickError).not.toBeNull();
      expect(kickError!.code).toBe('FORBIDDEN');

      // 7. Verify e-Prescription persistence & Clinical SOAP Note Summary generation
      const rxPost = await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          medication: 'Lisinopril',
          dosage: '10 mg',
          frequency: 'Once daily',
          duration: '30 days',
        }),
      });
      expect(rxPost.status).toBe(201);
      const rxListRes = await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`);
      const rxList = (await rxListRes.json()) as { prescriptions: PrescriptionRecord[] };
      expect(rxList.prescriptions.length).toBe(1);
      expect(rxList.prescriptions[0]!.medication).toBe('Lisinopril');

      // Trigger onTranscriptReady -> verify GET /api/visits/:visitId/summary returns SOAP note
      const visitsService = app.get(VisitsService);
      visitsService.handleTranscriptReady({
        recordingId: 'rec-e2e-1',
        roomId: visitId,
        generatedAt: Date.now(),
        provider: 'mock',
        language: 'en',
        segments: [
          {
            id: 's1',
            peerId: patSnapshot.peerId,
            participantId: patSnapshot.me.participantId,
            displayName: 'Alex Rivera',
            role: 'patient',
            startMs: 0,
            endMs: 3000,
            text: 'My morning blood pressure was 128 over 82 today.',
          },
          {
            id: 's2',
            peerId: docSnapshot.peerId,
            participantId: docSnapshot.me.participantId,
            displayName: 'Dr. Sarah Chen',
            role: 'doctor',
            startMs: 3500,
            endMs: 7000,
            text: 'Great control. Keep taking Lisinopril 10mg once daily.',
          },
        ],
        fullText:
          'Alex Rivera: My morning blood pressure was 128 over 82 today.\nDr. Sarah Chen: Great control. Keep taking Lisinopril 10mg once daily.',
      });

      const summaryRes = await fetch(`${baseUrl}/api/visits/${visitId}/summary`);
      expect(summaryRes.status).toBe(200);
      const { summary } = (await summaryRes.json()) as { summary: SoapNoteSummary };
      expect(summary.visitId).toBe(visitId);
      expect(summary.subjective).toContain('128 over 82');
      expect(summary.assessment).toContain('Lisinopril 10mg');
      expect(summary.plan).toContain('Lisinopril 10 mg');
    } finally {
      doctorWs?.close();
      patientWs?.close();
      await app.close();
    }
  });

  test('enforces Bearer visit token auth on clinical endpoints: invalid Bearer returns 401, patient prescribing returns 403, and production requires Bearer header', async () => {
    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: false,
      rawBody: true,
    });
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const visitId = 'visit-auth-101';
    const otherVisitId = 'visit-auth-999';

    const visitsService = app.get(VisitsService);
    const doctorToken = visitsService.mintVisitToken(visitId, {
      role: 'doctor',
      displayName: 'Dr. Sarah Chen',
    });
    const patientToken = visitsService.mintVisitToken(visitId, {
      role: 'patient',
      displayName: 'Alex Rivera',
    });
    const otherVisitDoctorToken = visitsService.mintVisitToken(otherVisitId, {
      role: 'doctor',
      displayName: 'Dr. Other',
    });

    // Seed summary so GET /summary returns 200 when authorized
    visitsService.handleTranscriptReady({
      recordingId: 'rec-auth-1',
      roomId: visitId,
      generatedAt: Date.now(),
      provider: 'mock',
      language: 'en',
      segments: [],
      fullText: 'Visit complete.',
    });

    const originalNodeEnv = process.env.NODE_ENV;
    try {
      // 1. Invalid Bearer token -> 401 Unauthorized on all clinical endpoints (even in dev/test!)
      const invalidHeaders = {
        Authorization: 'Bearer invalid.forged-signature',
        'Content-Type': 'application/json',
      };
      expect(
        (await fetch(`${baseUrl}/api/visits/${visitId}/messages`, { headers: invalidHeaders }))
          .status,
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`, {
            headers: invalidHeaders,
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`, {
            method: 'POST',
            headers: invalidHeaders,
            body: JSON.stringify({
              medication: 'Amoxicillin',
              dosage: '500 mg',
              frequency: 'TID',
            }),
          })
        ).status,
      ).toBe(401);
      expect(
        (await fetch(`${baseUrl}/api/visits/${visitId}/summary`, { headers: invalidHeaders }))
          .status,
      ).toBe(401);

      // 2. Patient trying to prescribe with a valid patient Bearer token -> 403 Forbidden
      const patientRxRes = await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${patientToken.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          medication: 'Amoxicillin',
          dosage: '500 mg',
          frequency: 'TID',
        }),
      });
      expect(patientRxRes.status).toBe(403);

      // 3. Valid doctor token scoped to a DIFFERENT visit -> 403 Forbidden
      const crossVisitRes = await fetch(`${baseUrl}/api/visits/${visitId}/messages`, {
        headers: { Authorization: `Bearer ${otherVisitDoctorToken.token}` },
      });
      expect(crossVisitRes.status).toBe(403);

      // 4. Doctor Bearer token succeeds on POST /prescriptions, Patient succeeds on read endpoints
      const doctorRxRes = await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${doctorToken.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          medication: 'Amoxicillin',
          dosage: '500 mg',
          frequency: 'TID',
        }),
      });
      expect(doctorRxRes.status).toBe(201);

      expect(
        (
          await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`, {
            headers: { Authorization: `Bearer ${patientToken.token}` },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${baseUrl}/api/visits/${visitId}/messages`, {
            headers: { Authorization: `Bearer ${patientToken.token}` },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${baseUrl}/api/visits/${visitId}/summary`, {
            headers: { Authorization: `Bearer ${patientToken.token}` },
          })
        ).status,
      ).toBe(200);

      // 5. In production (`NODE_ENV === 'production'`), missing Bearer header MUST return 401
      process.env.NODE_ENV = 'production';
      expect((await fetch(`${baseUrl}/api/visits/${visitId}/messages`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`)).status).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              medication: 'Metformin',
              dosage: '500 mg',
              frequency: 'BID',
            }),
          })
        ).status,
      ).toBe(401);
      expect((await fetch(`${baseUrl}/api/visits/${visitId}/summary`)).status).toBe(401);

      // And valid Doctor Bearer token still succeeds in production!
      const prodDocRx = await fetch(`${baseUrl}/api/visits/${visitId}/prescriptions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${doctorToken.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          medication: 'Metformin',
          dosage: '500 mg',
          frequency: 'BID',
        }),
      });
      expect(prodDocRx.status).toBe(201);
    } finally {
      if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = originalNodeEnv;
      }
      await app.close();
    }
  });

  test('serves built Web UI static assets & SPA fallback without hijacking /api or missing /assets', async () => {
    const tmpDist = mkdtempSync(path.join(os.tmpdir(), 'meet-web-dist-'));
    mkdirSync(path.join(tmpDist, 'assets'), { recursive: true });
    writeFileSync(
      path.join(tmpDist, 'index.html'),
      '<!doctype html><html><body><div id="root">PulseCare SPA</div></body></html>',
      'utf8',
    );
    writeFileSync(
      path.join(tmpDist, 'assets', 'app-1234.js'),
      'console.log("pulsecare-bundle");',
      'utf8',
    );

    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: false,
      rawBody: true,
    });
    const mountedDir = configureStaticWebUi(app, tmpDist);
    expect(mountedDir).toBe(tmpDist);
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // Root serves index.html
      const rootRes = await fetch(`${baseUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(await rootRes.text()).toContain('PulseCare SPA');

      // Hashed asset serves JS with immutable cache header
      const assetRes = await fetch(`${baseUrl}/assets/app-1234.js`);
      expect(assetRes.status).toBe(200);
      expect(await assetRes.text()).toContain('pulsecare-bundle');
      expect(assetRes.headers.get('cache-control')).toContain('immutable');

      // SPA route falls back to index.html
      const spaRes = await fetch(`${baseUrl}/consultations/visit-101`);
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain('PulseCare SPA');

      // /api/* routes continue reaching NestJS controllers cleanly
      const healthRes = await fetch(`${baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; wsPath: string };
      expect(health.ok).toBe(true);
      expect(health.wsPath).toBe('/meet-ws');

      // Missing /assets/* returns 404 (not index.html)
      const missingAssetRes = await fetch(`${baseUrl}/assets/does-not-exist.js`);
      expect(missingAssetRes.status).toBe(404);
    } finally {
      await app.close();
      rmSync(tmpDist, { recursive: true, force: true });
    }
  });

  test('wires STT provider priority (ElevenLabs > Deepgram > OpenAI/Self-Hosted Whisper > Mock), decouples recording playback from transcription (video & audio-only), and refines SOAP notes with LLM /chat/completions', async () => {
    // 1. Verify STT provider selection priority
    expect(
      createConfiguredSttProvider({
        ELEVENLABS_API_KEY: 'el-key',
        ELEVENLABS_MODEL: 'scribe_v2',
        ELEVENLABS_KEYTERMS: 'Lisinopril, Atorvastatin, HbA1c',
        DEEPGRAM_API_KEY: 'dg-key',
        OPENAI_API_KEY: 'sk-key',
        WHISPER_BASE_URL: 'http://whisper:8000/v1',
      }).name,
    ).toBe('elevenlabs-scribe');
    expect(
      createConfiguredSttProvider({
        DEEPGRAM_API_KEY: 'dg-key',
        OPENAI_API_KEY: 'sk-key',
        WHISPER_BASE_URL: 'http://whisper:8000/v1',
      }).name,
    ).toBe('deepgram');
    expect(
      createConfiguredSttProvider({
        WHISPER_BASE_URL: 'http://whisper:8000/v1',
      }).name,
    ).toBe('openai-whisper');
    expect(
      createConfiguredSttProvider({
        OPENAI_API_KEY: 'sk-key',
      }).name,
    ).toBe('openai-whisper');
    expect(createConfiguredSttProvider({}).name).toBe('mock');
    expect(resolveDefaultLanguageHint({})).toBeUndefined();
    expect(resolveDefaultLanguageHint({ STT_LANGUAGE_HINT: 'auto' })).toBeUndefined();
    expect(resolveDefaultLanguageHint({ STT_LANGUAGE_HINT: ' ar ' })).toBe('ar');

    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: false,
      rawBody: true,
    });
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const storageService = app.get(LocalStorageService);
    storageService.setBaseUrl(baseUrl);
    const visitsService = app.get(VisitsService);
    const visitId = 'visit-rec-lifecycle-1';

    const origLlmKey = process.env.LLM_API_KEY;
    const origLlmBase = process.env.LLM_API_BASE_URL;
    const origLlmModel = process.env.LLM_MODEL;

    try {
      // 2. Idle visit with no summary still returns 404
      const idleRes = await fetch(`${baseUrl}/api/visits/${visitId}/summary`);
      expect(idleRes.status).toBe(404);

      // 3. Recording started -> 200 with status='recording', summary=null
      visitsService.onRecordingStarted(visitId, 'rec-live-1', `meet/${visitId}/recordings/rec-live-1`);
      const recRes = await fetch(`${baseUrl}/api/visits/${visitId}/summary`);
      expect(recRes.status).toBe(200);
      const recBody = (await recRes.json()) as VisitSummaryResponse;
      expect(recBody.status).toBe('recording');
      expect(recBody.summary).toBeNull();
      expect(recBody.recordings).toHaveLength(1);

      // 4. Composing -> 200 with status='composing'
      visitsService.onRecordingComposing({ recordingId: 'rec-live-1', roomId: visitId });
      const compRes = await fetch(`${baseUrl}/api/visits/${visitId}/summary`);
      expect(compRes.status).toBe(200);
      expect(((await compRes.json()) as VisitSummaryResponse).status).toBe('composing');

      // 5. Recording complete -> stores S3 keys and returns fresh presigned download URLs while status='transcribing'
      const prefix = `meet/${visitId}/recordings/rec-live-1`;
      await storageService.getAdapter().putObject({
        key: `${prefix}/composite.mp4`,
        body: new Uint8Array([0, 0, 0, 24]),
        contentType: 'video/mp4',
      });
      await storageService.getAdapter().putObject({
        key: `${prefix}/audio.m4a`,
        body: new Uint8Array([0, 0, 0, 20]),
        contentType: 'audio/mp4',
      });

      visitsService.onRecordingComplete({
        recordingId: 'rec-live-1',
        roomId: visitId,
        status: 'ready',
        prefix,
        artifacts: [
          `${prefix}/composite.mp4`,
          `${prefix}/audio.m4a`,
          `${prefix}/thumbnail.jpg`,
          `${prefix}/manifest.json`,
        ],
        compositeKey: `${prefix}/composite.mp4`,
        mixedAudioKey: `${prefix}/audio.m4a`,
        thumbnailKey: `${prefix}/thumbnail.jpg`,
        manifestKey: `${prefix}/manifest.json`,
        durationMs: 95_000,
        startedAt: Date.now() - 95_000,
        completedAt: Date.now(),
      });

      const transcribingRes = await fetch(`${baseUrl}/api/visits/${visitId}/summary`);
      expect(transcribingRes.status).toBe(200);
      const transcribingBody = (await transcribingRes.json()) as VisitSummaryResponse;
      expect(transcribingBody.status).toBe('transcribing');
      expect(transcribingBody.summary).toBeNull();
      // Decoupled playback: recording is immediately ready with playable url/downloadUrl while transcribing!
      expect(transcribingBody.recordings[0]?.status).toBe('ready');
      expect(transcribingBody.recordings[0]?.kind).toBe('video');
      expect(transcribingBody.recordings[0]?.url).toContain('/api/storage/object?');
      expect(transcribingBody.recordings[0]?.downloadUrl).toContain('/api/storage/object?');
      expect(transcribingBody.recordings[0]?.compositeKey).toBe(`${prefix}/composite.mp4`);
      expect(transcribingBody.recordings[0]?.audioKey).toBe(`${prefix}/audio.m4a`);
      expect(transcribingBody.recordings[0]?.thumbnailKey).toBe(`${prefix}/thumbnail.jpg`);
      expect(transcribingBody.recordings[0]?.durationMs).toBe(95_000);
      expect(transcribingBody.recordings[0]?.sizeBytes).toBe(4);
      expect(transcribingBody.recordings[0]?.size).toBe(4);
      expect(transcribingBody.recordings[0]?.compositeUrl).toContain('/api/storage/object?');
      expect(transcribingBody.recordings[0]?.audioUrl).toContain('/api/storage/object?');
      expect(transcribingBody.recordings[0]?.thumbnailUrl).toContain('/api/storage/object?');
      expect(transcribingBody.recordings[0]?.manifestUrl).toContain('/api/storage/object?');

      // A stale composing event must not regress an already-ready recording back to 'composing'
      visitsService.onRecordingComposing({ recordingId: 'rec-live-1', roomId: visitId });
      expect(visitsService.listVisitRecordings(visitId)[0]?.status).toBe('ready');

      // Verify presigned url/downloadUrl actually downloads the stored bytes during 'transcribing'!
      const downloadRes = await fetch(transcribingBody.recordings[0]!.url!);
      expect(downloadRes.status).toBe(200);
      expect(new Uint8Array(await downloadRes.arrayBuffer())).toEqual(new Uint8Array([0, 0, 0, 24]));

      // 6. Transcript ready WITH external LLM configured -> calls /chat/completions and stores refined SOAP + segments
      let capturedLlmUrl = '';
      let capturedLlmAuth = '';
      let capturedLlmModel = '';
      visitsService.setLlmFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedLlmUrl = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        capturedLlmAuth = headers.Authorization ?? '';
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        capturedLlmModel = body.model ?? '';
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    subjective: 'Patient reports morning BP 126/80 and resolution of headaches.',
                    objective: '95s telehealth consult; recent HbA1c 5.9%, eGFR 92 mL/min.',
                    assessment: 'Well-controlled hypertension on current Lisinopril regimen.',
                    plan: 'Continue Lisinopril 10mg daily; recheck home BP log in 4 weeks.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch);

      process.env.LLM_API_KEY = 'sk-test-llm';
      process.env.LLM_API_BASE_URL = 'https://llm.internal/v1';
      process.env.LLM_MODEL = 'gpt-4o-mini';

      const refined = await visitsService.handleTranscriptReady({
        recordingId: 'rec-live-1',
        roomId: visitId,
        generatedAt: Date.now(),
        provider: 'openai-whisper',
        language: 'en',
        storageKey: `${prefix}/transcript.json`,
        segments: [
          {
            id: 'seg-1',
            peerId: 'p-pat',
            participantId: 'pat-1',
            displayName: 'Alex Rivera',
            role: 'patient',
            startMs: 500,
            endMs: 4200,
            text: 'Morning blood pressure is 126 over 80 and headaches are gone.',
          },
          {
            id: 'seg-2',
            peerId: 'p-doc',
            participantId: 'doc-1',
            displayName: 'Dr. Sarah Chen',
            role: 'doctor',
            startMs: 4800,
            endMs: 9200,
            text: 'Excellent control. Continue Lisinopril 10mg daily and recheck in four weeks.',
          },
        ],
        fullText:
          '[00:00:00] Alex Rivera (patient): Morning blood pressure is 126 over 80 and headaches are gone.\n[00:00:04] Dr. Sarah Chen (doctor): Excellent control. Continue Lisinopril 10mg daily and recheck in four weeks.',
      });

      expect(capturedLlmUrl).toBe('https://llm.internal/v1/chat/completions');
      expect(capturedLlmAuth).toBe('Bearer sk-test-llm');
      expect(capturedLlmModel).toBe('gpt-4o-mini');
      expect(refined.summarizerModel).toBe('gpt-4o-mini');

      const readyRes = await fetch(`${baseUrl}/api/visits/${visitId}/summary`);
      expect(readyRes.status).toBe(200);
      const readyBody = (await readyRes.json()) as VisitSummaryResponse;
      expect(readyBody.status).toBe('ready');
      expect(readyBody.summary?.subjective).toContain('126/80');
      expect(readyBody.summary?.plan).toContain('4 weeks');
      expect(readyBody.segments).toHaveLength(2);
      expect(readyBody.transcript?.segments).toHaveLength(2);
      expect(readyBody.recordings[0]?.status).toBe('ready');
      expect(readyBody.recordings[0]?.kind).toBe('video');
      expect(readyBody.recordings[0]?.url).toContain('/api/storage/object?');
      expect(readyBody.recordings[0]?.downloadUrl).toContain('/api/storage/object?');
      expect(readyBody.recordings[0]?.transcriptUrl).toContain('/api/storage/object?');

      // 7. Audio-only recording (no compositeKey, only audioKey/mixedAudioKey) is immediately playable during transcribing & survives transcription failure
      const audioOnlyVisitId = 'visit-audio-only-1';
      const audioPrefix = `meet/${audioOnlyVisitId}/recordings/rec-audio-1`;
      const audioPayload = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
      await storageService.getAdapter().putObject({
        key: `${audioPrefix}/audio.m4a`,
        body: audioPayload,
        contentType: 'audio/mp4',
      });

      visitsService.onRecordingComplete(
        {
          recordingId: 'rec-audio-1',
          roomId: audioOnlyVisitId,
          status: 'ready',
          prefix: audioPrefix,
          artifacts: [`${audioPrefix}/audio.m4a`, `${audioPrefix}/manifest.json`],
          mixedAudioKey: `${audioPrefix}/audio.m4a`,
          manifestKey: `${audioPrefix}/manifest.json`,
          durationMs: 42_000,
          startedAt: Date.now() - 42_000,
          completedAt: Date.now(),
        },
        { expectingTranscription: true },
      );

      const audioSummaryRes = await fetch(`${baseUrl}/api/visits/${audioOnlyVisitId}/summary`);
      expect(audioSummaryRes.status).toBe(200);
      const audioSummaryBody = (await audioSummaryRes.json()) as VisitSummaryResponse;
      expect(audioSummaryBody.status).toBe('transcribing');
      expect(audioSummaryBody.summary).toBeNull();
      expect(audioSummaryBody.recordings).toHaveLength(1);
      expect(audioSummaryBody.recordings[0]?.status).toBe('ready');
      expect(audioSummaryBody.recordings[0]?.kind).toBe('audio');
      expect(audioSummaryBody.recordings[0]?.mimeType).toBe('audio/mp4');
      expect(audioSummaryBody.recordings[0]?.compositeUrl).toBeUndefined();
      expect(audioSummaryBody.recordings[0]?.audioKey).toBe(`${audioPrefix}/audio.m4a`);
      expect(audioSummaryBody.recordings[0]?.url).toContain('/api/storage/object?');
      expect(audioSummaryBody.recordings[0]?.url).toBe(audioSummaryBody.recordings[0]?.audioUrl);
      expect(audioSummaryBody.recordings[0]?.downloadUrl).toBe(audioSummaryBody.recordings[0]?.audioUrl);
      expect(audioSummaryBody.recordings[0]?.sizeBytes).toBe(audioPayload.byteLength);

      const audioDownloadRes = await fetch(audioSummaryBody.recordings[0]!.url!);
      expect(audioDownloadRes.status).toBe(200);
      expect(new Uint8Array(await audioDownloadRes.arrayBuffer())).toEqual(audioPayload);

      // Even if STT subsequently fails, the already-ready audio recording stays status='ready' and playable!
      visitsService.onTranscriptionFailed({
        recordingId: 'rec-audio-1',
        roomId: audioOnlyVisitId,
        failReason: 'transcription_failed: upstream timeout',
      });
      const sttFailRes = await fetch(`${baseUrl}/api/visits/${audioOnlyVisitId}/summary`);
      expect(sttFailRes.status).toBe(200);
      const sttFailBody = (await sttFailRes.json()) as VisitSummaryResponse;
      expect(sttFailBody.status).toBe('failed');
      expect(sttFailBody.failReason).toContain('transcription_failed');
      expect(sttFailBody.recordings[0]?.status).toBe('ready');
      expect(sttFailBody.recordings[0]?.url).toContain('/api/storage/object?');

      // 8. Failed recording tracking on a separate visit
      const failedVisitId = 'visit-rec-failed-1';
      visitsService.onRecordingFailed({
        recordingId: 'rec-fail-1',
        roomId: failedVisitId,
        failReason: 'compose_failed: ffmpeg exited with code 1',
      });
      const failRes = await fetch(`${baseUrl}/api/visits/${failedVisitId}/summary`);
      expect(failRes.status).toBe(200);
      const failBody = (await failRes.json()) as VisitSummaryResponse;
      expect(failBody.status).toBe('failed');
      expect(failBody.summary).toBeNull();
      expect(failBody.failReason).toContain('compose_failed');
    } finally {
      visitsService.setLlmFetch(undefined);
      if (origLlmKey === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = origLlmKey;
      if (origLlmBase === undefined) delete process.env.LLM_API_BASE_URL;
      else process.env.LLM_API_BASE_URL = origLlmBase;
      if (origLlmModel === undefined) delete process.env.LLM_MODEL;
      else process.env.LLM_MODEL = origLlmModel;
      await app.close();
    }
  });
});
