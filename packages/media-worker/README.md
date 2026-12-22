# @scriptechn/meet-media-worker

Mediasoup SFU worker runtime supporting both embedded in-process mode and remote Redis-RPC pool mode with graceful drain.

## Install

```bash
npm install @scriptechn/meet-media-worker
```

## Standalone CLI / Container Configuration

When running via the `meet-media-worker` CLI or the prebuilt container image `ghcr.io/scriptechn/meet-media-worker:<version>`, configure the worker with environment variables:

| Environment Variable | Default | Description |
| --- | --- | --- |
| `REDIS_URL` | *(required)* | Redis / Valkey connection URL for heartbeats and RPC (never logged) |
| `ANNOUNCED_IP` | `127.0.0.1` | Public IPv4 address advertised in WebRTC ICE candidates |
| `LISTEN_IP` | `0.0.0.0` | Local interface IP to bind UDP/TCP media sockets |
| `RTC_MIN_PORT` | `40000` | Lower bound of UDP/TCP port range |
| `RTC_MAX_PORT` | `49999` | Upper bound of UDP/TCP port range |
| `REGION` | `default` | Logical region tag advertised in Redis heartbeats |
| `NUM_WORKERS` | auto (1–2) | Number of C++ `mediasoup-worker` child processes |
| `NODE_ID` | random | Optional explicit worker node identifier |
| `DRAIN_TIMEOUT_MS` | `300000` | Max milliseconds to wait for active rooms on `SIGTERM` before exiting |
| `MEDIA_VIDEO_CODECS` | *(default order)* | Optional comma-separated ordered video codec allowlist (`h264`, `vp8`, `vp9`), e.g. `vp8,h264` or `vp8`. Always preserves `audio/opus` and `urn:3gpp:video-orientation`. Default order: H.264 Baseline (`42e01f`), VP8, H.264 High (`640032`), VP9. |

Programmatic usage also accepts `videoCodecs?: readonly ('h264' | 'vp8' | 'vp9')[]` on `MediaWorkerEngineConfig` / `createEmbeddedMediaDriver` / `startMediaWorker`, or `resolveMediaCodecs(...)` directly.

## Documentation

See the [Scriptech Meet SDK repository](https://github.com/scriptechn/meet-sdk) and the [Telemedicine Integration Guide](https://github.com/scriptechn/meet-sdk/blob/main/docs/TELEMEDICINE_INTEGRATION_GUIDE.md) for full usage and deployment instructions.

## License

MIT
