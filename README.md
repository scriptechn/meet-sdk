# `@scriptechn/meet-sdk`

Embeddable, stateless, pluggable **Web + React Native + TypeScript/NestJS** video conferencing SDK built on **mediasoup** — designed for **telemedicine** and other regulated, embedded video workflows.

- **Zero database inside the SDK:** Runs on **Redis** alone (with an in-memory store for dev/tests). Durable chat, audit logs, and clinical records stay in the host app via typed callbacks.
- **Zero authentication inside the SDK:** The host verifies sessions/appointments in `authorizeJoin()` and returns granular permissions; the SDK enforces a strict **default-deny** policy table on every RPC.
- **One SDK, two deployment modes:**
  - **Embedded mode (`mode: 'embedded'`)** for local dev or single-server deployments (mediasoup runs in-process).
  - **Remote worker mode (`mode: 'remote'`)** for horizontal production scale (API pods stay 100% stateless behind a normal HTTPS/WSS load balancer; dedicated `@scriptechn/meet-media-worker` pods handle UDP/DTLS-SRTP media and drain gracefully on deploys).
- **Client ↔ Server envelope encryption:** Ephemeral ECDH P-256 + HKDF-SHA256 + AES-256-GCM protects in-meeting chat and plugin payloads inside WebSocket frames and Redis while keeping server-side recording & transcription compatible.
- **Seamless S3-compatible uploads:** Share one `StorageAdapter` (AWS S3, Garage, MinIO, Cloudflare R2) across both chat attachments (presigned PUT → `HEAD` verification → presigned `attachment` GET) and recordings/transcripts.
- **Pluggable UI slots (Web & React Native):** Built-in Chat, Participants, and Recording Consent plugins use the exact same 13-slot `MeetingPlugin` API (with `keepMounted` panels and per-plugin `ErrorBoundary` isolation) that host apps use for e-Prescriptions, Patient Charts, Vitals, or Live Captions.
- **Recording & speaker-attributed transcription:** Multi-sink egress integrating directly with [`scriptechn/mediasoup-recorder`](https://github.com/scriptechn/mediasoup-recorder) (per-participant Opus tracks + `events.jsonl`) → pluggable STT (`OpenAI Whisper`, `Deepgram Medical`, custom) with zero speaker-diarization guesswork.
- **First-class NestJS & React Native CallKit:** `MeetingModule.forRootAsync(...)` for NestJS, Nitro WebRTC (`Chrome111` + DeepFilterNet3 noise suppression) + `react-native-webrtc` fallback adapter, and standalone iOS CallKit / PushKit + Android Core Telecom (`@scriptechn/meet-react-native-callkit`).

---

## Packages

| Package | Role |
| --- | --- |
| [`@scriptechn/meet-protocol`](./packages/protocol) | Zod wire schemas, default-deny `ACTION_POLICY`, error codes, storage/egress/driver interfaces, WebCrypto ECDH+AES-256-GCM envelope crypto |
| [`@scriptechn/meet-server`](./packages/server) | Stateless Redis-backed control plane (`/meet-ws`), rate limiting, encrypted chat + S3 verified uploads, server-enforced recording consent, worker failover |
| [`@scriptechn/meet-nestjs`](./packages/nestjs) | NestJS dynamic module (`MeetingModule.forRoot` / `forRootAsync`, `@InjectMeetingServer()`, auto-attach via `HttpAdapterHost`) |
| [`@scriptechn/meet-media-worker`](./packages/media-worker) | Mediasoup SFU runtime (embedded driver + standalone Redis-RPC worker pool with 10s TTL heartbeats, `drain()`, `pipeToRouter`, preserving `urn:3gpp:video-orientation`) |
| [`@scriptechn/meet-storage-s3`](./packages/storage-s3) | S3-compatible `StorageAdapter` (AWS S3, Garage, MinIO, R2, SSE-KMS) + MIME/size/filename policy + in-memory dev adapter |
| [`@scriptechn/meet-egress-recorder`](./packages/egress-recorder) | Multi-sink recording egress driver speaking `scriptechn/mediasoup-recorder` protocol (with `audioOnly` mode and `handleMediaNodeLost` cleanup) |
| [`@scriptechn/meet-egress-transcription`](./packages/egress-transcription) | Post-call per-track STT pipeline (`OpenAIWhisperSttProvider`, `DeepgramSttProvider`, `MockSttProvider`) producing speaker-labeled `TranscriptDocument` |
| [`@scriptechn/meet-client-core`](./packages/client-core) | Headless pure-TS meeting client (state machine, `mediasoup-client` simulcast, debounced viewport `setPreferredLayers`, network-aware ICE restart, encrypted chat + S3 uploads, plugin bus) |
| [`@scriptechn/meet-react-core`](./packages/react-core) | Shared React 19 hooks, 13-slot `MeetingPlugin` registry, `keepMounted` panel manager, sequential join/recording guards, `PluginErrorBoundary` |
| [`@scriptechn/meet-web`](./packages/web) | Drop-in Web UI (CSS-variable themed, zero UI-framework lock-in), `ResizeObserver` simulcast layer control, built-in Chat/Participants/Recording plugins |
| [`@scriptechn/meet-react-native`](./packages/react-native) | Drop-in React Native UI, Nitro WebRTC (`Chrome111`) + DeepFilterNet3 adapter, `react-native-webrtc` escape-hatch adapter, bottom-sheet `keepMounted` panels |
| [`@scriptechn/meet-react-native-callkit`](./packages/react-native-callkit) | Standalone Expo/RN iOS CallKit + PushKit (with `CancelledCallLedger` B8 fix & engine-agnostic `AudioSessionHandoff` to `NitroWebRTCSPI`) + Android Core Telecom & ForegroundService |

## Example Apps

- [`apps/example-nestjs-api`](./apps/example-nestjs-api) — Telemedicine NestJS API (`MeetingModule.forRootAsync`, HMAC visit tokens, Option B persistent visit chat, S3/dev uploads, SOAP summary from transcripts)
- [`apps/example-web`](./apps/example-web) — Telemedicine React + Vite Web app with 4 custom clinical plugins (`e-Prescription` with `keepMounted`, `Patient Chart`, live `Vitals` tile badge, and `Pre-Join Consent` guard)
- [`apps/example-mobile`](./apps/example-mobile) — React Native 0.88+ SwiftPM Telemedicine app with Scheduled Appointment & Incoming CallKit flows, DeepFilterNet3 noise suppression, and mobile clinical plugins

---

## Quick Start (NestJS + S3)

```ts
import { Module } from '@nestjs/common';
import { MeetingModule } from '@scriptechn/meet-nestjs';
import { createS3StorageAdapter } from '@scriptechn/meet-storage-s3';
import { createEmbeddedMediaDriver, createRemoteMediaDriver } from '@scriptechn/meet-media-worker';
import Redis from 'ioredis';

@Module({
  imports: [
    MeetingModule.forRootAsync({
      useFactory: async () => {
        const redis = new Redis(process.env.REDIS_URL!);
        const media =
          process.env.MEDIA_MODE === 'remote'
            ? await createRemoteMediaDriver({ redis })
            : createEmbeddedMediaDriver({ announcedIp: '127.0.0.1' });

        return {
          redis,
          media,
          storage: createS3StorageAdapter({
            endpoint: process.env.S3_ENDPOINT,
            region: process.env.S3_REGION ?? 'us-east-1',
            bucket: process.env.S3_BUCKET!,
            credentials: {
              accessKeyId: process.env.S3_ACCESS_KEY!,
              secretAccessKey: process.env.S3_SECRET_KEY!,
            },
            kmsKeyId: process.env.S3_KMS_KEY_ID,
            forcePathStyle: true,
          }),
          auth: {
            async authorizeJoin({ token, roomId }) {
              const visit = await verifyTelemedicineToken(token, roomId);
              return {
                participantId: visit.userId,
                displayName: visit.fullName,
                role: visit.role,
                permissions:
                  visit.role === 'doctor'
                    ? ['media:audio', 'media:video', 'media:screen', 'chat:send', 'chat:file', 'plugin:message', 'recording:control', 'room:moderate']
                    : ['media:audio', 'media:video', 'chat:send', 'chat:file', 'plugin:message'],
                opaqueMetadata: { visitId: visit.id },
              };
            },
          },
          ice: {
            getIceServers: (participant) => mintTurnCredentials(participant.participantId),
          },
          chat: {
            onMessage: (roomId, msg) => visitMessagesRepo.save(roomId, msg),
            loadHistory: (roomId) => visitMessagesRepo.findByRoom(roomId),
          },
          events: {
            onTranscriptReady: (transcript) => aiSoapSummaryQueue.enqueue(transcript),
          },
        };
      },
    }),
  ],
})
export class AppModule {}
```

### Running a Dedicated Production Media Worker

```bash
REDIS_URL=redis://10.0.0.10:6379 \
ANNOUNCED_IP=203.0.113.42 \
RTC_MIN_PORT=40000 \
RTC_MAX_PORT=49999 \
REGION=me-central-1 \
bunx @scriptechn/meet-media-worker
```

Send `SIGTERM` during deploys — the worker marks itself `draining` in Redis, rejects new routers, waits for active visits to end, and shuts down cleanly.

---

## Development

```bash
bun install
bun run typecheck
bun run test
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full topology, connection map, scaling model, and security design.

## License

MIT — Scriptech (`scriptechn`).
