# `@scriptechn/meet-sdk` — Telemedicine Integration & Production Guide

> **Audience:** Engineers integrating `@scriptechn/meet-sdk` into an existing Telemedicine platform (Web + Mobile + NestJS / Node backend).
>
> This guide summarizes **everything built across the SDK**, how the pieces fit together, how to plug it into your existing app (auth, appointments, EHR, prescriptions, mobile CallKit), and how to deploy & scale it in production.

---

## 1. What We Built (Complete System Overview)

We built a **stateless, white-label, telemedicine-grade video conferencing SDK** split across two public repositories:

1. **`scriptechn/meet-sdk`** — The full meeting platform (12 packages + 3 reference apps + production Docker stack)
2. **`scriptechn/react-native-nitro-webrtc`** — React Native 0.88+ SwiftPM WebRTC + DeepFilterNet3 native AI noise suppression engine

### Key Architectural Guarantees
- **Zero database inside the SDK:** Only ephemeral room state lives in Redis. Appointments, users, audit logs, durable chat, prescriptions, and clinical notes stay in **your** database via typed callbacks.
- **Zero authentication inside the SDK:** Your backend issues short-lived tokens and validates them inside `authorizeJoin({ token, roomId })`. Every WebSocket action enforces a strict **default-deny permission table**.
- **Client ↔ Server Envelope Encryption:** In-meeting chat and custom plugin messages use ephemeral **ECDH P-256 + HKDF-SHA256 + AES-256-GCM** so payloads are encrypted in transit and in Redis while staying compatible with server-side clinical recording & transcription.
- **One SDK, Two Media Modes:**
  - `embedded`: Mediasoup runs in-process (zero extra services for local dev).
  - `remote`: API pods stay 100% stateless behind any load balancer; dedicated C++ `@scriptechn/meet-media-worker` VMs handle UDP/DTLS-SRTP media, route by region/load via Redis heartbeats, and drain gracefully on deploy.
- **100% White-Label UI:** Zero hardcoded branding. Full theming (`brand`, `tokens`, `labels`, `icons`, `rtl`), WCAG AA contrast-tested presets, and a **13-slot Plugin API** (`keepMounted` panels + `ErrorBoundary` isolation) so you can drop clinical screens (Patient Chart, e-Prescriptions, Vitals, Consent Gates, Post-Call SOAP) straight into the meeting UI.

### Feature Inventory (Already Built & Verified)

| Area | Implemented Capabilities |
| --- | --- |
| **Core Video & Audio** | Mediasoup SFU, 3-layer webcam simulcast (`180p/150k`, `360p/500k`, `720p/1.5M`, `L1T3`), viewport-adaptive layer switching + offscreen consumer pause (`0 kbps`), Opus FEC + DTX, screen sharing, automatic ICE restart on Wi-Fi↔4G switch, ephemeral HMAC `coturn` TURN/TURNS relay |
| **Voice & Active Speaker** | Real mediasoup `AudioLevelObserver` → Redis Pub/Sub → `useAudioLevel(peerId)` (0 re-renders on video tiles), active speaker ring + live 3-bar voice meters on Web & Mobile |
| **Noise Suppression** | **Web:** In-browser 48 kHz `@shiguredo/rnnoise-wasm` `AudioWorklet` toggle in Pre-Join (with live mic meter) & mid-call mic menu. **Mobile:** Native C++/Rust **DeepFilterNet3** via `@scriptechn/react-native-nitro-webrtc-noise-suppression` |
| **Layouts & Controls** | Auto / Gallery / Speaker views + Pin/Unpin tile on both Web & Mobile, waiting room / lobby admission, moderation (mute/kick/end-for-all), hand raise, reactions, encrypted chat + S3 file attachments (presigned PUT → server `HEAD` verification → presigned GET) |
| **Mobile & CallKit** | React Native 0.88+ SwiftPM + Expo CNG config plugin, standalone `@scriptechn/meet-react-native-callkit` for iOS CallKit + PushKit (with killed-app cancellation fix `CancelledCallLedger` & `AudioSessionHandoff` to `NitroWebRTCSPI`) + Android Core Telecom & ForegroundService |
| **Recording, STT & SOAP** | Server-enforced recording consent, `scriptechn/mediasoup-recorder:1` egress (isolated per-participant audio tracks + `composite.mp4` + `audio.m4a` + `manifest.json` + `events.jsonl` to S3), zero-diarization-error per-track STT pipeline (OpenAI / Groq / Azure OpenAI / Deepgram / Self-Hosted Whisper / custom `SttProvider`), multilingual auto-detect (Arabic + English + RTL display), post-call SOAP note synthesis + optional LLM refinement |

---

## 2. Package Map (What to Install Where)

### Backend (NestJS or any Node/Bun server)
- `@scriptechn/meet-protocol` — Shared types, Zod schemas, permission names, error codes
- `@scriptechn/meet-server` — Framework-agnostic `MeetingServer` (use directly for Express/Fastify/Hono)
- `@scriptechn/meet-nestjs` — NestJS `MeetingModule.forRootAsync(...)` wrapper around `MeetingServer`
- `@scriptechn/meet-media-worker` — Embedded driver (dev) + standalone C++ mediasoup worker node & Redis RPC driver (prod)
- `@scriptechn/meet-storage-s3` — S3-compatible adapter (AWS S3, Cloudflare R2, SeaweedFS, MinIO, SSE-KMS)
- `@scriptechn/meet-egress-recorder` — `mediasoup-recorder:1` egress driver
- `@scriptechn/meet-egress-transcription` — Post-call per-track STT pipeline

### Web Frontend (React 19 / Vite / Next.js)
- `@scriptechn/meet-web` — Drop-in `<MeetingScreen />`, `<PreJoinScreen />`, themes, hooks, RNNoise WASM adapter, built-in Chat/Participants/Recording plugins (re-exports `@scriptechn/meet-react-core` and `@scriptechn/meet-client-core`)

### Mobile App (React Native 0.88+ / Expo CNG)
- `@scriptechn/meet-react-native` — Drop-in `<MobileMeetingScreen />`, themes, Nitro WebRTC adapter, `react-native-webrtc` fallback adapter, Expo config plugin
- `@scriptechn/meet-react-native-callkit` — Native iOS CallKit/PushKit + Android Core Telecom incoming/outgoing calls + Expo config plugin
- `@scriptechn/react-native-nitro-webrtc` + `-view` + `-web-compat` + `-noise-suppression` — Native WebRTC & DeepFilterNet3 (from `scriptechn/react-native-nitro-webrtc`)

---

## 3. Step-by-Step: Plugging the SDK Into Your Existing Telemedicine App

### Step 1 — Backend Integration (NestJS)

Wire `MeetingModule.forRootAsync()` into your existing NestJS backend. You only supply **your own auth check**, **your own DB callbacks**, and **your S3 / Redis / STT config**:

```ts
import { Module } from '@nestjs/common';
import { MeetingModule } from '@scriptechn/meet-nestjs';
import { createS3StorageAdapter } from '@scriptechn/meet-storage-s3';
import { createEmbeddedMediaDriver, createRemoteMediaDriver } from '@scriptechn/meet-media-worker';
import { createRecorderEgressDriver } from '@scriptechn/meet-egress-recorder';
import {
  createOpenAIWhisperSttProvider,
  createTranscriptionPipeline,
} from '@scriptechn/meet-egress-transcription';
import Redis from 'ioredis';

@Module({
  imports: [
    MeetingModule.forRootAsync({
      imports: [AppointmentsModule, ClinicalNotesModule],
      inject: [AppointmentsService, ClinicalNotesService],
      useFactory: async (appointments: AppointmentsService, clinicalNotes: ClinicalNotesService) => {
        const redis = new Redis(process.env.REDIS_URL!);

        const media =
          process.env.MEDIA_MODE === 'remote'
            ? await createRemoteMediaDriver({ redis })
            : createEmbeddedMediaDriver({ announcedIp: '127.0.0.1' });

        const storage = createS3StorageAdapter({
          bucket: process.env.S3_BUCKET!,
          region: process.env.S3_REGION ?? 'me-central-1',
          endpoint: process.env.S3_ENDPOINT,             // Internal or AWS S3 endpoint
          publicEndpoint: process.env.S3_PUBLIC_ENDPOINT, // Optional public HTTPS URL for presigned PUT/GET
          forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
          credentials: {
            accessKeyId: process.env.S3_ACCESS_KEY_ID!,
            secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
          },
          kmsKeyId: process.env.S3_KMS_KEY_ID || undefined, // Recommended for HIPAA / PHI
        });

        const recorder = process.env.RECORDER_SECRET
          ? createRecorderEgressDriver({
              clientId: process.env.RECORDER_CLIENT_ID!,
              secret: process.env.RECORDER_SECRET!,
              recorderUrl: process.env.RECORDER_URL || undefined,
              redisUrl: process.env.REDIS_URL!,
            })
          : undefined;

        const transcription = createTranscriptionPipeline({
          sttProvider: createOpenAIWhisperSttProvider({
            apiKey: process.env.OPENAI_API_KEY!,
            baseUrl: process.env.WHISPER_BASE_URL || 'https://api.openai.com/v1',
            model: process.env.WHISPER_MODEL || 'gpt-4o-transcribe',
          }),
          // Leave undefined for automatic Arabic / English detection, or pass 'ar' / 'en'
          defaultLanguageHint: process.env.STT_LANGUAGE_HINT || undefined,
        });

        return {
          path: '/meet-ws',
          redis,
          media,
          storage,
          recorder,
          transcription,
          encryption: { mode: 'optional' },
          recording: {
            requireConsentByDefault: true, // Server blocks recording until participants consent
            autoTranscribe: true,
          },

          // 1. Plug in YOUR auth & appointment authorization
          auth: {
            async authorizeJoin({ token, roomId }) {
              // Verify your existing JWT / session token and check user belongs to appointment `roomId`
              const access = await appointments.verifyMeetingAccess(token, roomId);
              if (!access) {
                return { denied: true, reason: 'Unauthorized for this consultation' };
              }

              return {
                participantId: access.userId,
                displayName: access.fullName,
                role: access.role, // 'doctor' | 'patient'
                permissions:
                  access.role === 'doctor'
                    ? [
                        'media:audio', 'media:video', 'media:screen',
                        'chat:send', 'chat:file', 'plugin:message',
                        'recording:control', 'room:moderate',
                      ]
                    : [
                        'media:audio', 'media:video',
                        'chat:send', 'chat:file', 'plugin:message',
                      ],
                // Put PHI (MRN, appointmentId) in opaqueMetadata — NEVER broadcast to other clients
                opaqueMetadata: { appointmentId: access.appointmentId, mrn: access.mrn },
              };
            },
          },

          // 2. Mint ephemeral coturn HMAC TURN credentials (never static passwords)
          ice: {
            getIceServers: async (participant) => mintEphemeralTurnServers(participant.participantId),
          },

          // 3. Persist chat messages in YOUR database (Option B)
          chat: {
            onMessage: (roomId, msg) => appointments.saveChatMessage(roomId, msg),
            loadHistory: (roomId, opts) => appointments.loadChatMessages(roomId, opts),
          },

          // 4. Receive completed recordings & transcripts into YOUR EHR / SOAP pipeline
          events: {
            onRecordingComplete: (artifact) => clinicalNotes.attachRecording(artifact),
            onTranscriptReady: (transcript) => clinicalNotes.generateSoapNote(transcript),
          },
        };
      },
    }),
  ],
})
export class TelemedicineMeetingModule {}
```

> **Reference implementation:** See [`apps/example-nestjs-api/src/app.module.ts`](../apps/example-nestjs-api/src/app.module.ts) and [`apps/example-nestjs-api/src/visits.service.ts`](../apps/example-nestjs-api/src/visits.service.ts).

---

### Step 2 — Web Frontend Integration (React / Next.js)

Import the CSS once, configure your brand/theme/labels, pass your clinical plugins, and render `<MeetingScreen />`:

```tsx
import '@scriptechn/meet-web/styles.css';
import {
  MeetingScreen,
  createMeetTheme,
  clinicalLightTheme,
  createDefaultBuiltInPlugins,
  type MeetingPlugin,
} from '@scriptechn/meet-web';

const clinicTheme = createMeetTheme({
  base: clinicalLightTheme,
  brand: {
    appName: 'YourClinic Telehealth',
    logoUrl: '/logo.svg',
  },
  tokens: {
    accent: '#0f766e',
  },
  // Set dir="rtl" and override any UI copy for Arabic locales:
  // rtl: true,
  // labels: { joinCall: 'انضمام إلى الجلسة', ... },
});

export function ConsultationPage({ appointmentId, meetingToken, role }: Props) {
  return (
    <MeetingScreen
      url={`wss://${window.location.host}/meet-ws`}
      roomId={appointmentId}
      token={meetingToken}
      theme={clinicTheme}
      plugins={[
        ...createDefaultBuiltInPlugins(),
        patientChartPlugin,     // Custom side panel (`keepMounted: true` preserves draft inputs!)
        ePrescriptionPlugin,    // Doctor-only panel (`permissions: ['room:moderate']`)
        preJoinConsentPlugin,   // Blocks join until patient accepts telehealth consent
        visitWrapUpPlugin,      // Post-call screen showing S3 video player + transcript + SOAP
      ]}
      metadata={{
        visitId: appointmentId,
        role,
        apiBaseUrl: '/api',
        authToken: meetingToken,
      }}
      onLeave={() => {
        /* navigate back to appointments list */
      }}
    />
  );
}
```

#### Writing a Custom Clinical Plugin (Same 13-Slot API as Built-in Chat/Participants)
```tsx
import { useMeetSelector, type MeetingPlugin } from '@scriptechn/meet-web';

export const vitalsPlugin: MeetingPlugin = {
  id: 'clinic-vitals',
  slots: {
    tileOverlay: ({ peer }) => {
      // Read fine-grained SDK state without triggering unnecessary re-renders
      const isSpeaking = useMeetSelector((s) => s.activeSpeakerPeerId === peer.peerId);
      return <div className="vitals-badge">{isSpeaking ? 'Speaking' : 'Live'}</div>;
    },
    panel: {
      id: 'rx-panel',
      title: 'e-Prescription',
      keepMounted: true, // Draft prescription form stays intact when switching to Chat!
      render: ({ ctx }) => <PrescriptionForm visitId={String(ctx.metadata.visitId)} />,
    },
  },
};
```

> **Reference implementation:** See [`apps/example-web/src/App.tsx`](../apps/example-web/src/App.tsx) and [`apps/example-web/src/plugins/`](../apps/example-web/src/plugins).

---

### Step 3 — Mobile App Integration (React Native 0.88+ / Expo)

1. **Expo Config Plugin (`app.json` / `app.config.ts`):**
   ```json
   {
     "expo": {
       "plugins": [
         ["@scriptechn/meet-react-native", {
           "cameraPermission": "Allow camera access for video consultations.",
           "microphonePermission": "Allow microphone access for video consultations."
         }],
         ["@scriptechn/meet-react-native-callkit", {
           "appName": "YourClinic",
           "androidNotificationChannelId": "clinic_incoming_calls",
           "androidNotificationChannelName": "Incoming Consultations"
         }]
       ]
     }
   }
   ```
2. **Create the Nitro WebRTC + DeepFilterNet3 adapter & render `<MobileMeetingScreen />`:**
   ```tsx
   import {
     MobileMeetingScreen,
     createNitroWebRtcMediaAdapter,
     createMobileMeetTheme,
     mobileClinicalLightTheme,
   } from '@scriptechn/meet-react-native';

   const mediaAdapter = createNitroWebRtcMediaAdapter({
     // Pass native Nitro modules explicitly so Metro bundles cleanly
     webrtcModule,
     noiseSuppressionModule,
   });

   <MobileMeetingScreen
     url="wss://meet.yourclinic.com/meet-ws"
     roomId={appointmentId}
     token={meetingToken}
     mediaAdapter={mediaAdapter}
     theme={createMobileMeetTheme({ base: mobileClinicalLightTheme, brand: { appName: 'YourClinic' } })}
     plugins={mobileClinicalPlugins}
     metadata={{ visitId: appointmentId, apiBaseUrl: 'https://api.yourclinic.com', authToken: meetingToken }}
   />
   ```
3. **Incoming Doctor→Patient Calls (PushKit / CallKit / Android Telecom):**
   - Backend sends an iOS VoIP push (`apns-push-type: voip`, `apns-expiration: 0`) or Android high-priority FCM data message with a **unique `callId` per ring attempt**.
   - If the doctor cancels before the patient picks up, send a cancellation push with the same `callId` — `@scriptechn/meet-react-native-callkit`'s `CancelledCallLedger` guarantees a killed iPhone immediately stops ringing and suppresses out-of-order invites.

> **Reference implementation:** See [`apps/example-mobile/src/App.tsx`](../apps/example-mobile/src/App.tsx) and [`packages/react-native-callkit/README.md`](../packages/react-native-callkit/README.md).

---

### Step 4 — Plugging In a Custom Speech-to-Text Provider (e.g. ElevenLabs Scribe v2 for Arabic)

The SDK decouples STT behind a single-method `SttProvider` interface. Each participant's audio is already isolated by `mediasoup-recorder`, so speaker labels (`Doctor` vs `Patient`) are **100% deterministic with zero diarization errors**:

```ts
import type { SttProvider, SttTrackInput } from '@scriptechn/meet-protocol';

export function createElevenLabsScribeProvider(apiKey: string): SttProvider {
  return {
    name: 'elevenlabs-scribe-v2',
    async transcribeTrack(input: SttTrackInput) {
      const form = new FormData();
      form.append('model_id', 'scribe_v2');
      form.append('file', new Blob([input.audioBytes], { type: input.mimeType }), `${input.peerId}.m4a`);
      if (input.languageHint && input.languageHint !== 'auto') {
        form.append('language_code', input.languageHint);
      }

      const res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
        method: 'POST',
        headers: { 'xi-api-key': apiKey },
        body: form,
      });
      if (!res.ok) throw new Error(`ElevenLabs STT HTTP ${res.status}`);
      const data = await res.json();

      return [{
        startMs: 0,
        endMs: Math.round((data.words?.at(-1)?.end ?? 0) * 1000),
        text: data.text?.trim() ?? '',
        language: data.language_code,
      }];
    },
  };
}
```

Or use any **OpenAI-compatible** endpoint with **zero code** via env vars:
- **OpenAI:** `OPENAI_API_KEY=...`, `WHISPER_BASE_URL=https://api.openai.com/v1`, `WHISPER_MODEL=gpt-4o-transcribe`
- **Groq:** `OPENAI_API_KEY=gsk_...`, `WHISPER_BASE_URL=https://api.groq.com/openai/v1`, `WHISPER_MODEL=whisper-large-v3-turbo`
- **Azure OpenAI (e.g. UAE North):** pass `baseUrl`, `apiVersion`, and `useAzureApiKeyHeader: true` to `createOpenAIWhisperSttProvider(...)`

---

## 4. Network Quality & Production Scaling Blueprint

### Weak-Internet Resilience (Built In)
- **3-Layer Simulcast (`180p/150k`, `360p/500k`, `720p/1.5M`):** Mediasoup + WebRTC BWE automatically step down video resolution for weak-network participants without degrading other participants.
- **Offscreen Video Pause:** Hidden tiles drop to `0 kbps`.
- **Opus FEC + DTX:** Voice stays clear under packet loss and drops to near-zero bandwidth during silence.
- **Auto ICE Restart + TURN TCP/TLS:** Survives Wi-Fi ↔ 4G/5G handoffs and strict hospital NAT/firewalls.

### Recommended Production Topologies

| Stage | Capacity | Recommended Setup |
| --- | --- | --- |
| **Launch Prod** | Up to ~50–100 concurrent 1:1 calls | 1x API + Redis VM (2–4 vCPU), 1x Dedicated SFU + coturn VM (4–8 vCPU, `MEDIA_MODE=remote`), 1x Dedicated Composer VM (4 vCPU, `RECORDER_ROLE=composer`) or `audioOnly` recordings, Managed S3 (AWS S3 / Azure / R2), Cloud STT (ElevenLabs / OpenAI / Groq / Azure OpenAI) |
| **Growth** | 100–1,000 concurrent calls | Horizontally scaled stateless API pods behind ALB/Nginx, Managed HA Redis, Pool of 8-vCPU Mediasoup SFU VMs (~120–200 concurrent 1:1 calls per 8-vCPU box, auto-balanced via Redis heartbeats + `SIGTERM` drain), dedicated `capture` + autoscaled `composer` recorder workers, dedicated `coturn` on `:443/tcp` |
| **Multi-Region** | Global / MENA + EU + US | Deploy SFU worker pools with `REGION=uaenorth`, `REGION=eu-central`, etc., and route rooms to the patient/clinic's nearest region |

### Production Security Checklist
- [ ] Set `ALLOW_DEMO_TOKEN_ENDPOINT=false` (disable demo token minting).
- [ ] Keep all secrets in your secret manager / private `.env` (never commit `.env`).
- [ ] Enable S3 encryption at rest (`S3_KMS_KEY_ID`) + bucket lifecycle retention policies matching local healthcare regulations.
- [ ] Ensure your cloud STT / LLM provider is covered by a **BAA / DPA with Zero Data Retention** (e.g., Azure OpenAI in UAE North / EU, OpenAI Enterprise ZDR, or ElevenLabs Enterprise) before sending real patient audio.
- [ ] Bind Redis and internal recorder ports strictly to private VPC / loopback interfaces.

---

## 5. Where to Read More
- Full monorepo overview: [`README.md`](../README.md)
- Architecture deep dive: [`ARCHITECTURE.md`](../ARCHITECTURE.md)
- 5-minute Docker Compose VPS deployment: [`deploy/DEPLOY.md`](../deploy/DEPLOY.md)
- CallKit / PushKit / Android Core Telecom guide: [`packages/react-native-callkit/README.md`](../packages/react-native-callkit/README.md)
