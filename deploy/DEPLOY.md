# Deploying `@scriptechn/meet-sdk` in 5 Minutes

Deploy the full **Telemedicine Web UI + Stateless NestJS API + Real C++ Mediasoup SFU + Redis + SeaweedFS S3 + Optional TURN, Recording (`mediasoup-recorder:1`), Self-Hosted Whisper STT & AI SOAP** stack on any Linux VPS (Hetzner, DigitalOcean, AWS EC2, Azure VM) with automatic Let's Encrypt HTTPS.

---

## Architecture on a Single VPS

- **Caddy (`:80`, `:443`)** — Auto-provisions Let's Encrypt TLS certificates for:
  - `https://<MEET_DOMAIN>/` → Built Telemedicine Web UI (served directly from the API container)
  - `https://<MEET_DOMAIN>/api/*` → Stateless Telemedicine REST API
  - `wss://<MEET_DOMAIN>/meet-ws` → Stateless Meeting Signaling + Encrypted Chat WebSocket
  - `https://<S3_PUBLIC_DOMAIN>/` → SeaweedFS S3 proxy (`seaweedfs:8333`) for direct browser/mobile presigned PUT/GET uploads and recording downloads
- **API (`api:3001`, `MEDIA_MODE=remote`)** — 100% stateless NestJS control plane + pre-built Vite Web UI bundle. Scale horizontally with `--scale api=3`.
- **Media Worker (`network_mode: host`)** — Real C++ `mediasoup-worker` SFU handling UDP/TCP DTLS-SRTP media (`40000-40500`) with Redis RPC and `SIGTERM` graceful drain (`stop_grace_period: 60s`).
- **Redis (`127.0.0.1:6379`)** — Ephemeral password-protected room state, locks, pub/sub, and worker heartbeats (AOF/RDB disabled). Never exposed to the public internet.
- **SeaweedFS 4.57 (`127.0.0.1:8333` + Caddy HTTPS)** — S3-compatible object storage with generated `s3.json` credentials, private bucket (`telemed-meet`, initialized idempotently by `s3-init`), and browser CORS configured for direct presigned PUT/GET.
- **coturn (`--profile turn`)** — Ephemeral HMAC-SHA1 (`use-auth-secret`) TURN/TURNS relay with strict SSRF IP filtering.
- **Recorder (`--profile recording`)** — `ghcr.io/scriptechn/mediasoup-recorder:1` (control port `:3100`, RTP/RTCP `41000-41999`, spool volume `/spool`) capturing per-participant `.webm` tracks + `events.jsonl` + `manifest.json`, composing `composite.mp4` + `audio.m4a` + `thumbnail.jpg` to SeaweedFS S3, and publishing status events to Redis `0:recording-events`.
- **Whisper (`--profile recording` or `--profile whisper`)** — Self-hosted `fedirz/faster-whisper-server:latest-cpu` exposing OpenAI-compatible `/v1/audio/transcriptions` on internal `http://whisper:8000/v1` (with persistent Hugging Face model cache).

---

## Step 1: DNS & Firewall

### 1.1 Create DNS `A` Records

Point both hostnames to your VPS public IPv4 address (`PUBLIC_IP`):

| Type | Name | Value |
| --- | --- | --- |
| `A` | `meet.yourdomain.com` | `<YOUR_VPS_PUBLIC_IP>` |
| `A` | `s3.yourdomain.com` | `<YOUR_VPS_PUBLIC_IP>` |

*(If using external AWS S3 / Cloudflare R2 instead of bundled SeaweedFS, you only need `meet.yourdomain.com`.)*

### 1.2 Open Firewall Ports

Open these ports in your cloud firewall / Security Group and `ufw`:

| Port / Protocol | Service | Required |
| --- | --- | --- |
| `80/tcp` | Caddy HTTP → HTTPS redirect & ACME HTTP-01 challenge | Yes |
| `443/tcp` | Caddy HTTPS (`/` Web UI, `/api/*`, `/meet-ws`, `s3.*`) | Yes |
| `40000-40500/udp` | Mediasoup WebRTC DTLS-SRTP media | Yes |
| `40000-40500/tcp` | Mediasoup WebRTC TCP fallback | Yes |
| `3478/udp` + `3478/tcp` | coturn STUN/TURN | If `--profile turn` |
| `5349/tcp` | coturn TURNS (TLS) | If `--profile turn` |
| `50000-55000/udp` | coturn relay media range | If `--profile turn` |

*(Note: Recorder RTP ports `41000-41999/udp` and control port `3100/tcp` stay strictly on loopback `127.0.0.1` on a single-VPS deploy and do NOT need to be opened publicly.)*

Example with Ubuntu `ufw`:

```bash
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 40000:40500/udp
sudo ufw allow 40000:40500/tcp
# Optional: if enabling --profile turn
sudo ufw allow 3478/udp
sudo ufw allow 3478/tcp
sudo ufw allow 5349/tcp
sudo ufw allow 50000:55000/udp
sudo ufw enable
```

---

## Step 2: Configure Secrets & Launch in One Command

On your VPS (with Docker Engine + Docker Compose v2 installed):

```bash
git clone <your-repo-url> meet-sdk
cd meet-sdk
cp deploy/.env.example deploy/.env
```

Generate fresh production secrets and edit `deploy/.env`:

```bash
# Generate random 256-bit secrets:
for name in VISIT_TOKEN_SECRET STORAGE_SIGNING_SECRET REDIS_PASSWORD S3_SECRET_ACCESS_KEY TURN_SECRET RECORDER_SECRET; do
  echo "$name=$(openssl rand -hex 32)"
done
```

Update `deploy/.env` with:
- `MEET_DOMAIN=meet.yourdomain.com`
- `S3_PUBLIC_DOMAIN=s3.yourdomain.com`
- `S3_ENDPOINT=http://seaweedfs:8333` (internal fast S3 traffic) and `S3_PUBLIC_ENDPOINT=https://s3.yourdomain.com` (browser/mobile presigned URLs)
- `CORS_ALLOWED_ORIGINS=https://meet.yourdomain.com`
- `S3_CORS_ALLOWED_ORIGINS=https://meet.yourdomain.com`
- `ACME_EMAIL=you@yourdomain.com`
- `PUBLIC_IP=<YOUR_VPS_PUBLIC_IP>`
- Your generated secrets
- Optional transcription / AI SOAP keys:
  - **Self-hosted Whisper (zero API keys!)**: keep `WHISPER_BASE_URL=http://whisper:8000/v1` and `WHISPER_MODEL=Systran/faster-whisper-tiny` (started automatically with `--profile recording`)
  - **Cloud STT**: set `DEEPGRAM_API_KEY` (highest priority, `nova-3-medical`) OR `OPENAI_API_KEY` (clear `WHISPER_BASE_URL` for OpenAI Cloud Whisper)
  - **AI SOAP LLM refinement**: set `LLM_API_KEY` (or `OPENAI_API_KEY`) + optional `LLM_API_BASE_URL` & `LLM_MODEL` (`gpt-4o-mini`); when unset, structured SOAP notes are synthesized directly from the real transcribed Doctor & Patient segments.

Bring up the core stack:

```bash
docker compose -f deploy/docker-compose.yml up -d --build
```

Or enable **TURN**, **Recording (`mediasoup-recorder:1`)**, and **Self-Hosted Whisper STT** in one command:

```bash
docker compose -f deploy/docker-compose.yml --profile turn --profile recording up -d --build
```

Verify health:

```bash
curl -fsS https://meet.yourdomain.com/api/health
# {"ok":true,"service":"telemedicine-nestjs-api","mediaMode":"remote","storageMode":"s3","wsPath":"/meet-ws"}
```

Check media worker & recorder logs:

```bash
docker compose -f deploy/docker-compose.yml logs -f media-worker recorder whisper
```

> **Production Security Note:**
> - In `NODE_ENV=production`, clinical REST endpoints (`GET /api/visits/:visitId/messages`, `GET/POST /api/visits/:visitId/prescriptions`, `GET /api/visits/:visitId/summary`) strictly require `Authorization: Bearer <visit-token>` scoped to `:visitId` (and `role === "doctor"` for `POST /prescriptions`).
> - Keep `ALLOW_DEMO_TOKEN_ENDPOINT=true` ONLY for initial demo validation; set `ALLOW_DEMO_TOKEN_ENDPOINT=false` once your real EHR backend mints visit tokens.

---

## Step 3: Live Testing Between Desktop Web & Mobile (Expo / React Native)

### Desktop Web (Doctor)
1. Open `https://meet.yourdomain.com/` in Chrome, Safari, or Firefox.
2. Select **Doctor**, keep Visit ID `visit-101`, leave **API Base URL** empty (same-origin HTTPS + WSS!), and click **Enter Consultation Pre-Join**.
3. Grant camera/microphone access, join the visit, and click **Record** to test live `mediasoup-recorder:1` → SeaweedFS S3 → Whisper STT → Clinical SOAP Summary (`GET /api/visits/visit-101/summary` returns presigned download links for `composite.mp4`, `audio.m4a`, `thumbnail.jpg`, and the speaker-attributed SOAP note!).

### Mobile Expo / React Native App (Patient)
Point your React Native / Expo app to your live WSS signaling endpoint:

```bash
EXPO_PUBLIC_MEET_SIGNALING_URL=wss://meet.yourdomain.com/meet-ws
```

Mint a short-lived Patient visit token (from your EHR backend, or via the demo endpoint while `ALLOW_DEMO_TOKEN_ENDPOINT=true`):

```bash
curl -sS -X POST https://meet.yourdomain.com/api/visits/visit-101/token \
  -H 'Content-Type: application/json' \
  -d '{"role":"patient","displayName":"Alex Rivera"}'
```

Join the same `visit-101` room from the mobile app using the minted `token` and `wss://meet.yourdomain.com/meet-ws`:
- Real bi-directional WebRTC video/audio flows over UDP (`40000-40500`) or TURN (`3478`/`5349`) via the C++ `mediasoup-worker` SFU.
- End-to-end ECDH P-256 + AES-256-GCM encrypted chat and S3 presigned medical file uploads (`https://s3.yourdomain.com`) work seamlessly between Web and Mobile.

---

## Step 4: Horizontal Scaling & Zero-Downtime Deploys

### 4.1 Scale Stateless API Pods

Because `api` holds zero room state in memory (all state lives in Redis) and does not bind a fixed host port, scale it behind Caddy with one command:

```bash
docker compose -f deploy/docker-compose.yml up -d --scale api=3
```

Restarting or rolling an API pod does **not** drop active WebRTC calls on `media-worker`; clients automatically reconnect `/meet-ws` to another healthy API pod via `session.resume`.

### 4.2 Add Dedicated Remote Media Worker VMs (Multi-Region)

Run dedicated C++ `mediasoup-worker` nodes on separate VMs pointing at the same private Redis instance (over WireGuard / VPC private subnet — never expose Redis publicly):

```bash
docker build -f deploy/Dockerfile.media-worker -t meet-sdk-media-worker:latest .

docker run -d --name meet-media-worker \
  --restart unless-stopped \
  --network host \
  --stop-signal SIGTERM \
  --stop-timeout 300 \
  -e REDIS_URL="redis://:<REDIS_PASSWORD>@<PRIVATE_REDIS_IP>:6379" \
  -e ANNOUNCED_IP="<WORKER_VM_PUBLIC_IP>" \
  -e LISTEN_IP="0.0.0.0" \
  -e RTC_MIN_PORT="40000" \
  -e RTC_MAX_PORT="49999" \
  -e REGION="eu-central-1" \
  -e NUM_WORKERS="$(nproc)" \
  -e DRAIN_TIMEOUT_MS="290000" \
  meet-sdk-media-worker:latest
```

**Graceful Drain on Media Worker Deploys:**
When you run `docker stop meet-media-worker` (sends `SIGTERM`), the worker immediately marks itself `draining` in Redis so no new visits are routed to it, keeps existing active consultations alive until participants leave (up to `DRAIN_TIMEOUT_MS`), and exits `0`.

### 4.3 Enabling TURNS on TLS Port `:5349` or `:443`

Once Caddy has provisioned your Let's Encrypt certificate inside the `caddy_data` volume (mounted read-only at `/certs` in `coturn`), you can enable TURNS TLS by passing `--cert` and `--pkey` to `coturn` pointing at `/certs/caddy/certificates/acme-v02.api.letsencrypt.org-directory/<MEET_DOMAIN>/<MEET_DOMAIN>.crt` (and `.key`). On a dedicated TURN VM without Caddy on `:443`, change `tls-listening-port=443` in `deploy/coturn.conf` for maximum enterprise firewall traversal.
