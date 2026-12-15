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
import { AppModule } from '../src/app.module.js';
import { LocalStorageService } from '../src/storage.service.js';
import { VisitsService } from '../src/visits.service.js';
import { configureStaticWebUi } from '../src/web-static.js';
import type { MintedVisitToken, PrescriptionRecord, SoapNoteSummary } from '../src/types.js';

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
});
