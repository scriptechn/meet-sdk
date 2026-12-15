# Architecture

`@scriptechn/meet-sdk` splits meeting infrastructure into a **100% stateless Redis-backed Control Plane** (embedded directly inside your TypeScript/NestJS API) and a **connection-stateful Mediasoup Media Plane** (embedded in-process for dev, or horizontally scaled worker pods via Redis RPC in production).

## System Topology

```mermaid
flowchart TB
  subgraph Clients["Clients (Web & React Native)"]
    WEB["@scriptechn/meet-web"]
    RN["@scriptechn/meet-react-native<br/>+ @scriptechn/react-native-nitro-webrtc<br/>+ @scriptechn/meet-react-native-callkit"]
  end

  LB["HTTPS / WSS Load Balancer (:443)"]

  subgraph API["Host API Pods (100% Stateless)"]
    P1["API Pod #1 + @scriptechn/meet-server"]
    P2["API Pod #2 + @scriptechn/meet-server"]
  end

  REDIS[("Redis<br/>Room state (TTL) · Locks · Pub/Sub<br/>Media node heartbeats (10s TTL) · RPC")]

  subgraph MEDIA["Media Worker Pool (@scriptechn/meet-media-worker)"]
    MW1["Worker #1 (mediasoup C++)<br/>UDP 40000-49999"]
    MW2["Worker #2 (mediasoup C++)<br/>UDP 40000-49999"]
  end

  subgraph EGRESS["Multi-Sink Egress"]
    REC["scriptechn/mediasoup-recorder<br/>(Rust/GStreamer)"]
    STT["@scriptechn/meet-egress-transcription<br/>(Whisper / Deepgram / Custom)"]
  end

  S3[("Host S3-Compatible Storage<br/>(Files · Per-Peer Opus · Transcripts · MP4)")]

  WEB & RN <==>|"WSS /meet-ws (TLS 1.3)<br/>Signaling · Encrypted Chat · Plugin Msgs"| LB
  LB <--> P1 & P2
  P1 & P2 <-->|"State · Pub/Sub · RPC"| REDIS
  REDIS <-->|"RPC · 10s TTL Heartbeats"| MW1 & MW2
  WEB & RN <==>|"DTLS-SRTP Audio/Video ONLY<br/>(Direct UDP or TURN :443)"| MW1
  MW1 <-->|"SRTP PipeTransport"| MW2
  MW1 -->|"PlainTransport"| REC
  REC -->|"Tracks + events.jsonl + MP4"| S3
  S3 --> STT -->|"transcript.json + onTranscriptReady"| P1
  WEB & RN -.->|"Presigned S3 PUT/GET"| S3
```

## Key Architectural Guarantees

1. **Zero Database Inside the SDK:**
   - Every ephemeral room record, lock, pending upload, and active chat buffer lives in **Redis with explicit TTLs** (or `MemoryRoomStateStore` for unit tests/dev).
   - Host apps persist visit chat, clinical records, recordings, and audit trails via typed callbacks (`chat.onMessage`, `events.onAuditEvent`, `events.onRecordingReady`, `events.onTranscriptReady`).
2. **Default-Deny Authorization:**
   - Every incoming `/meet-ws` request is validated against Zod schemas and checked against the exhaustive `ACTION_POLICY` table in `@scriptechn/meet-protocol` before executing any handler.
   - Transport, producer, and consumer ownership is verified server-side on every mutation; participants without `room:moderate` can never control another peer's media.
3. **Stateless Control Plane Failover:**
   - Because room metadata, peer rosters, and producer indexes live in Redis, restarting or autoscaling a host API pod does **not** kill active calls on the Media Worker. Clients reconnect `/meet-ws` to any healthy pod with `session.resume` and restore state transparently.
   - If a Media Worker crashes, its 10s TTL heartbeat expires, the control plane allocates a fresh router on a healthy worker, aborts stranded captures via `handleMediaNodeLost`, and emits `media.workerFailover` so clients transparently renegotiate transports while keeping chat and host UI plugins intact.
4. **Client ↔ Server Envelope Encryption:**
   - Clients exchange ephemeral ECDH P-256 keys during `session.join` / `chat.keyExchange` and derive a per-session AES-256-GCM key via HKDF-SHA256 (`salt = "${roomId}:${sessionId}"`, `AAD = roomId`).
   - Chat text, attachment references, and plugin messages are encrypted inside WebSocket frames without blocking server-side recording or transcription.
5. **Pluggable UI Slots Without Domain Coupling:**
   - Built-in Chat, Participants, and Recording Consent panels are registered on the exact same 13-slot `MeetingPlugin` API (`prejoin.content`, `lobby.content`, `header.*`, `banner.top`, `stage.*`, `tile.*`, `panel.side`, `toolbar.*`, `floating`, `postcall`) used by host clinical widgets.
   - Panels marked `keepMounted: true` stay mounted while hidden so unsaved drafts survive tab switches.
   - Every plugin panel and slot is isolated inside a `PluginErrorBoundary` so a throwing host widget never drops an active consultation.
6. **Clean Recording → Transcription → AI Summary Boundary:**
   - `media-worker` preserves `urn:3gpp:video-orientation` so mobile recordings orient correctly.
   - Recording consent is enforced server-side (`consent_pending` → accept/decline gate) before starting capture.
   - `@scriptechn/meet-egress-transcription` transcribes each participant's isolated Opus track from `scriptechn/mediasoup-recorder` and merges segments chronologically using `events.jsonl` offsets — delivering 100% accurate speaker attribution to the host's AI summary pipeline.
