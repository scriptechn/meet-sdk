# `@scriptechn/meet-sdk` — Telemedicine Integration & Production Guide

> **Audience:** Engineers integrating `@scriptechn/meet-sdk` into an existing Telemedicine platform (Web + Mobile + Node 20/22/24/26 LTS / NestJS 10–12 backend).
>
> All 12 `@scriptechn/meet-*` packages ship **precompiled ESM JavaScript (`dist/*.js`) + TypeScript declarations (`dist/*.d.ts`)** to npm — zero Bun requirement and zero TypeScript loader needed in Node.js consumers.
>
> This guide summarizes **everything built across the SDK**, how the pieces fit together, how to plug it into your existing app (auth, appointments, EHR, prescriptions, mobile CallKit), and how to deploy & scale it in production.

---

## 1. What We Built (Complete System Overview)

We built a **stateless, white-label, telemedicine-grade video conferencing SDK** split across two public repositories:

1. **`scriptechn/meet-sdk`** — The full meeting platform (12 compiled npm packages + 3 reference apps + production Docker stack + versioned GHCR `meet-media-worker` image)
2. **`scriptechn/react-native-nitro-webrtc`** — React Native 0.85+ / 0.88.2+ (Expo 58, stable `react-native-nitro-modules@0.37.2`) WebRTC + DeepFilterNet3 native AI noise suppression engine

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
| **Core Video & Audio** | Mediasoup SFU with mono Opus FEC+DTX (36 kbps voice cap, RTP consumer priority `255` over video `128`), H.264 Baseline (`42e01f`) + VP8 + H.264 High (`640032`) + VP9 (`profile-id: 0/2`) with optional `MEDIA_VIDEO_CODECS` / `videoCodecs` override, `600 kbps` anti-bufferbloat start bitrate, tuned 3-layer simulcast (`180p/15fps/100k`, `360p/24fps/450k`, `720p/30fps/1.5M`, `L1T3`) with `maintain-framerate` & `contentHint`, real-time `getStats()` + score congestion controller (`good` / `constrained` / `poor`) that sheds `r2`/`r1` layers under congestion, viewport-adaptive layer switching + offscreen pause (`0 kbps`), optional Data Saver (`setLowDataMode`), auto ICE restart, and ephemeral HMAC `coturn` TURN/TURNS |
| **Voice & Active Speaker** | Real mediasoup `AudioLevelObserver` → Redis Pub/Sub → `useAudioLevel(peerId)` (0 re-renders on video tiles), active speaker ring + live 3-bar voice meters on Web & Mobile |
| **Noise Suppression** | **Web:** In-browser 48 kHz `@shiguredo/rnnoise-wasm` `AudioWorklet` toggle in Pre-Join (with live mic meter) & mid-call mic menu. **Mobile:** Native C++/Rust **DeepFilterNet3** via `@scriptechn/react-native-nitro-webrtc-noise-suppression` |
| **Layouts & Rich Chat** | Auto / Gallery / Speaker views + Pin/Unpin tile on Web & Mobile, built-in Arabic label packs (`arabicMeetLabels` / `arabicMobileMeetLabels` + full RTL), waiting room / lobby admission, moderation, WhatsApp/Telegram-grade encrypted chat (inline raster image rendering + full-screen zoom lightbox, inline audio/video playback, attachment staging + captions + `Cmd/Ctrl+V` screenshot paste, quoted replies `replyTo`, ephemeral typing indicators `chat.typing`, safe auto-linked URLs, `dir="auto"`, and S3 presigned PUT → `HEAD` verified uploads) |
| **Mobile & CallKit** | React Native 0.85+ / 0.88.2+ (Expo 58) with stable `react-native-nitro-modules@0.37.2` + `react-native-unistyles@3.9.1` compatibility (plain `View` + `safeAreaInsets`, zero deprecated `SafeAreaView` warnings), Expo CNG config plugin, standalone CocoaPods-compatible `@scriptechn/meet-react-native-callkit` for iOS CallKit + PushKit (with killed-app cancellation fix `CancelledCallLedger` & `AudioSessionHandoff`) + Android Core Telecom & ForegroundService |
| **Recording, STT & SOAP** | Server-enforced recording consent, `Video + Audio` or fast `Audio Only` (`audioOnly: true`) recording modes via `scriptechn/mediasoup-recorder:1`, immediate playback as soon as composition finishes (decoupled from transcription), zero-diarization-error per-track STT (`ElevenLabsScribeSttProvider` `scribe_v2` built in + OpenAI / Groq / Azure OpenAI / Deepgram / Self-Hosted Whisper / custom `SttProvider`), multilingual auto-detect (Arabic + English + RTL display), post-call SOAP synthesis + optional LLM refinement |

---

## 2. Package Map (What to Install Where)

### Backend (Node 20/22/24/26 LTS — NestJS 10 / 11 / 12 or any Node/Bun server)
Install directly from npm (`npm install`, `pnpm add`, `yarn add`, or `bun add`) — every package ships compiled ESM `dist/*.js` + `dist/*.d.ts`:
- `@scriptechn/meet-protocol` — Shared types, Zod schemas, permission names, error codes, WebCrypto ECDH/AES-256-GCM envelope crypto
- `@scriptechn/meet-server` — Framework-agnostic `MeetingServer` (use directly for Express/Fastify/Hono)
- `@scriptechn/meet-nestjs` — NestJS (`^10 || ^11 || ^12`, verified on NestJS `12.7.2` + Node `26` LTS) `MeetingModule.forRootAsync(...)` wrapper around `MeetingServer`
- `@scriptechn/meet-media-worker` — Embedded driver (dev), standalone Node/Bun CLI (`meet-media-worker`), and versioned container image `ghcr.io/scriptechn/meet-media-worker:<version>` (prod)
- `@scriptechn/meet-storage-s3` — S3-compatible adapter (AWS S3, Cloudflare R2, SeaweedFS, MinIO, SSE-KMS)
- `@scriptechn/meet-egress-recorder` — `ghcr.io/scriptechn/mediasoup-recorder:1` egress driver
- `@scriptechn/meet-egress-transcription` — Post-call per-track STT pipeline

### Web Frontend (React 18 / 19 / Vite / Next.js)
- `@scriptechn/meet-web` — Drop-in `<MeetingScreen />`, `<PreJoinScreen />`, `@scriptechn/meet-web/styles.css`, themes, hooks, RNNoise WASM adapter, built-in Chat/Participants/Recording plugins (re-exports `@scriptechn/meet-react-core` and `@scriptechn/meet-client-core`)

### Mobile App (Expo 58 / React Native 0.85+ / 0.88.2+ — Nitro `0.37.2` + Unistyles `3.9.1`)
- `@scriptechn/meet-react-native` — Drop-in `<MobileMeetingScreen />` (renders with plain `View` + `safeAreaInsets` for zero RN 0.88 `SafeAreaView` warnings and full `react-native-unistyles@3.9.1` compatibility), themes, Nitro WebRTC adapter, `react-native-webrtc` fallback adapter, Expo CNG config plugin
- `@scriptechn/meet-react-native-callkit` — CocoaPods-compatible native iOS CallKit/PushKit + Android Core Telecom incoming/outgoing calls + Expo CNG config plugin
- `@scriptechn/react-native-nitro-webrtc` + `-view` + `-web-compat` + `-noise-suppression` (`>=0.1.0 <1.0.0`, powered by stable `react-native-nitro-modules@0.37.2`; use `0.1.1+` of the first two to send several video sizes from Android) — Native WebRTC & DeepFilterNet3 (from `scriptechn/react-native-nitro-webrtc`)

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
            // Records every session: starts when the first participant is let in from the waiting
            // room, and only the room's end stops it. Or a function, to decide per room.
            automatic: true,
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
                // The same for this person on every join: a reload then takes the place of the
                // earlier session instead of counting as another person
                peerId: access.userId,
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
            // `opts.participant` is the person it is loaded for, e.g. for an audit entry
            loadHistory: (roomId, opts) => appointments.loadChatMessages(roomId, opts),
          },

          // 4. Receive completed or failed recordings & transcripts into YOUR EHR / SOAP pipeline
          events: {
            onRecordingReady: (artifact) => clinicalNotes.attachRecording(artifact),
            onRecordingFailed: (artifact) => clinicalNotes.markRecordingFailed(artifact),
            // The room is open but not being recorded. The call goes on, and an automatic recording
            // is tried again; `onRecordingStarted` says when it runs. To stop the call instead, use
            // `closeRoom()` (below).
            onRecordingInterrupted: ({ roomId, recordingId, reason }) =>
              clinicalNotes.recordingInterrupted(roomId, recordingId, reason),
            // The recording runs, but this person's camera, microphone or screen isn't in it
            onRecordingTrackMissing: ({ roomId, recordingId, participant, source }) =>
              clinicalNotes.trackMissing(roomId, recordingId, participant?.participantId, source),
            // The waiting room, for a list outside the call. `reason` says why someone left it.
            onLobbyPeerWaiting: ({ roomId, participant }) =>
              appointments.patientWaiting(roomId, participant.participantId),
            onLobbyPeerLeft: ({ roomId, participant, reason }) =>
              appointments.patientStoppedWaiting(roomId, participant.participantId, reason),
            // Someone's call went to audio only on a weak network, or video came back
            onAudioOnlyChanged: ({ roomId, participant, audioOnly }) =>
              appointments.noteAudioOnly(roomId, participant.participantId, audioOnly),
            onTranscriptReady: (transcript) => clinicalNotes.generateSoapNote(transcript),
          },
        };
      },
    }),
  ],
})
export class TelemedicineMeetingModule {}
```

**Ending a session from your application**, for example when its time is up:

```ts
import { InjectMeetingServer, type MeetingServer } from '@scriptechn/meet-nestjs';

@Injectable()
export class SessionClock {
  constructor(@InjectMeetingServer() private readonly meetings: MeetingServer) {}

  endSession(roomId: string) {
    // Everyone gets `reason` as their `endedReason`. Nobody can join this room for five minutes.
    return this.meetings.closeRoom(roomId, { reason: 'session_time_over' });
  }
}
```

A participant with the `room:close` permission can end the call for everyone from the end-call button, after a confirmation. Leave the permission out and the button only leaves.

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
  // Set dir="rtl" and use the built-in Arabic translation pack for Arabic locales:
  // rtl: true,
  // labels: arabicMeetLabels,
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

#### Your Words, Your Formats (Web & Mobile)

The SDK's own failures always show a label, never its English messages. An error you throw (from `onJoin` or a plugin) and a reason you return from `authorizeJoin` are shown as you wrote them. `formatters`, on `<MeetingScreen />` and `<MobileMeetingScreen />`, writes the rest:

```tsx
const formatters: MeetFormatters = {
  time: (timestamp) => clinicTime.format(timestamp),
  fileSize: (bytes) => formatFileSize(bytes, locale),
  // Your upload route's answer to a refused chat file. `undefined` shows the general upload label.
  uploadError: ({ status, data }) => uploadMessages[(data as { code?: string })?.code ?? ''],
};
```

#### What the Call Screen Shows

```tsx
<MeetingScreen
  sessionStartedAt={appointment.startedAt} // The clock counts from here, also after a rejoin
  showCallTimer={true}                     // `false`: no clock in the call, no length after it
  keyboardShortcuts={false}                // Buttons then don't announce a key either
  showEncryption={false}                   // No shield in the header; messages stay encrypted
  showEndForEveryone={false}               // The leave button only leaves
  leaveControl={admitted ? <EndVisit /> : null} // Yours in its place; it has to offer leaving too
/>

<MobileMeetingScreen showLayoutToggle={false} showRecordingChip={false} showEncryption={false} />
```

A panel with `closable: false` has no close button. To decide the name shown for each person, in the call, the waiting room and the chat, pass your own `client`:

```ts
const client = new MeetClient({
  // ...
  participantName: (person) => names.get(person.participantId) ?? person.displayName,
});
```

When someone's connection drops, the others see "Connection lost" on their tile (`participant.away`) until they are back.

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

### Step 3 — Mobile App Integration (Expo 58 / React Native 0.88.2+ / Nitro `0.37.2` + Unistyles `3.9.1`)

> **Safe-Area & Unistyles Compatibility:** `<MobileMeetingScreen />` renders safe-area spacing with plain `View` + `safeAreaInsets` padding (never React Native's deprecated `SafeAreaView`), so it works cleanly alongside `react-native-unistyles@3.9.1` and `react-native-safe-area-context` with zero RN 0.88 deprecation warnings. Pass `safeAreaInsets={useSafeAreaInsets()}` (or Unistyles `rt.insets`).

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
     createNitroWebRTCMediaAdapter,
     createMobileMeetTheme,
     mobileClinicalLightTheme,
   } from '@scriptechn/meet-react-native';

   const mediaAdapter = createNitroWebRTCMediaAdapter({
     // Pass native Nitro modules explicitly so Metro bundles cleanly
     nitroWebRTC,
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
3. **Turn on chat encryption.** React Native has no WebCrypto, so without this step mobile chat works but its messages go without the SDK's message encryption (they are still inside TLS). Install `expo-crypto` and call this once, before the first join:
   ```ts
   import { getRandomValues } from 'expo-crypto';
   import { setupMeetEncryption } from '@scriptechn/meet-react-native/encryption';

   setupMeetEncryption({ getRandomValues });
   ```
   When every client does this, you can set `encryption: { mode: 'required' }` on the server.
4. **Incoming Doctor→Patient Calls (PushKit / CallKit / Android Telecom):**
   - Backend sends an iOS VoIP push (`apns-push-type: voip`, `apns-expiration: 0`) or Android high-priority FCM data message with a **unique `callId` per ring attempt**.
   - If the doctor cancels before the patient picks up, send a cancellation push with the same `callId` — `@scriptechn/meet-react-native-callkit`'s `CancelledCallLedger` guarantees a killed iPhone immediately stops ringing and suppresses out-of-order invites.

> **Reference implementation:** See [`apps/example-mobile/src/App.tsx`](../apps/example-mobile/src/App.tsx) and [`packages/react-native-callkit/README.md`](../packages/react-native-callkit/README.md).

---

### Step 4 — Built-In Arabic STT (`ElevenLabsScribeSttProvider`) & Custom Providers

`@scriptechn/meet-egress-transcription` now ships **`createElevenLabsScribeSttProvider`** (`scribe_v2`, top-tier Arabic dialects + medical keyterm prompting) right out of the box alongside OpenAI / Groq / Azure OpenAI / Deepgram / Self-Hosted Whisper. Each participant's audio is already isolated by `mediasoup-recorder`, so speaker labels (`Doctor` vs `Patient`) are **100% deterministic with zero diarization errors**:

```ts
import {
  createElevenLabsScribeSttProvider,
  createTranscriptionPipeline,
} from '@scriptechn/meet-egress-transcription';

const transcription = createTranscriptionPipeline({
  sttProvider: createElevenLabsScribeSttProvider({
    apiKey: process.env.ELEVENLABS_API_KEY!,
    modelId: 'scribe_v2',
    keyterms: ['Lisinopril', 'Metformin', 'ECG', 'HbA1c'], // Optional clinical vocabulary boost
  }),
  // Leave undefined for automatic Arabic / English detection, or pass 'ar' / 'en'
  defaultLanguageHint: process.env.STT_LANGUAGE_HINT || undefined,
});
```

Zero-code env config in `deploy/.env`:
- **ElevenLabs Scribe v2 (highest priority):** `ELEVENLABS_API_KEY=...`, `ELEVENLABS_MODEL=scribe_v2`, optional `ELEVENLABS_KEYTERMS=Lisinopril,Metformin`
- **OpenAI:** `OPENAI_API_KEY=...`, `WHISPER_BASE_URL=https://api.openai.com/v1`, `WHISPER_MODEL=gpt-4o-transcribe`
- **Groq:** `OPENAI_API_KEY=gsk_...`, `WHISPER_BASE_URL=https://api.groq.com/openai/v1`, `WHISPER_MODEL=whisper-large-v3-turbo`
- **Azure OpenAI (e.g. UAE North):** pass `baseUrl`, `apiVersion`, and `useAzureApiKeyHeader: true` to `createOpenAIWhisperSttProvider(...)`

---

## 4. Network Quality & Production Scaling Blueprint

### Weak-Internet Resilience (Built In)
- **3-Layer Simulcast (`180p/150k`, `360p/500k`, `720p/1.5M`):** Mediasoup + WebRTC BWE automatically step down video resolution for weak-network participants without degrading other participants.
- **Audio Only When It Stays Poor:** After about 10 seconds of a poor network the call stops sending and receiving video and keeps the audio, and says so. Video comes back by itself when the network can carry it. Set `audioOnlyOnWeakNetwork: { recover: 'manual' }` on `MeetClient` to bring it back only when asked, or `false` to turn this off. `useAudioOnly()` gives your UI the state, the reason and a switch.
- **Offscreen Video Pause:** Hidden tiles drop to `0 kbps`.
- **Opus FEC + DTX:** Voice stays clear under packet loss and drops to near-zero bandwidth during silence.
- **Auto ICE Restart + TURN TCP/TLS:** Survives Wi-Fi ↔ 4G/5G handoffs and strict hospital NAT/firewalls.

### Recommended Production Topologies

#### Prebuilt Versioned GHCR Container Images (`v0.2.0`)
Instead of building the C++ mediasoup SFU worker inside your application deployment pipeline, pull the version-tagged GHCR images directly alongside your NestJS backend:

- **SFU Media Worker:** `ghcr.io/scriptechn/meet-media-worker:<version>` (e.g. `ghcr.io/scriptechn/meet-media-worker:0.2.0`, or set `MEDIA_WORKER_IMAGE_TAG=0.2.0` in `deploy/.env`).
  - Supports optional `MEDIA_VIDEO_CODECS` env var (e.g. `MEDIA_VIDEO_CODECS=vp8,h264` or `MEDIA_VIDEO_CODECS=vp8`) to override video codec preference/allowlist while preserving `audio/opus` and `urn:3gpp:video-orientation`. Leave unset for the default production order (H.264 Constrained Baseline `42e01f`, VP8, H.264 High `640032`, VP9).
- **Recording & Track Egress:** `ghcr.io/scriptechn/mediasoup-recorder:1` (use `1.1.3+`: it supports H.264, VP8 and VP9, and keeps a phone's picture in the recording when its size changes).

| Stage | Capacity | Recommended Setup |
| --- | --- | --- |
| **Launch Prod** | Up to ~50–100 concurrent 1:1 calls | 1x Node 26 / NestJS 12 API + Redis VM (2–4 vCPU), 1x Dedicated SFU (`ghcr.io/scriptechn/meet-media-worker:<version>`) + coturn VM (4–8 vCPU, `MEDIA_MODE=remote`), 1x Dedicated Composer VM (`ghcr.io/scriptechn/mediasoup-recorder:1`, `RECORDER_ROLE=composer`) or `audioOnly` recordings, Managed S3 (AWS S3 / Azure / R2), Cloud STT (ElevenLabs / OpenAI / Groq / Azure OpenAI) |
| **Growth** | 100–1,000 concurrent calls | Horizontally scaled stateless API pods behind ALB/Nginx, Managed HA Redis, Pool of 8-vCPU Mediasoup SFU VMs (`ghcr.io/scriptechn/meet-media-worker:<version>`, ~120–200 concurrent 1:1 calls per 8-vCPU box, auto-balanced via Redis heartbeats + `SIGTERM` drain), dedicated `capture` + autoscaled `composer` `ghcr.io/scriptechn/mediasoup-recorder:1` workers, dedicated `coturn` on `:443/tcp` |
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
