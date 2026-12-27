# Changelog

## [0.2.0] - 2026-12-27

- `getProducerLoss()` in the engine, both drivers and the worker's RPC: how much of a producer's stream got lost on its way to the worker.
- `getConsumerActivity()` in the engine, both drivers and the worker's RPC: how many packets were sent to a consumer.
- Fixed a recorder stream staying empty when the sender publishes a single video size above 600 kbps, as phones do: plain transports are created with `enableBwe: false`, so mediasoup no longer limits them to an estimate.
- Fixed a worker that started but never received a request, so joins hung: when Redis was not on the same machine, the ready check of its listening connection could clash with subscribing. `createRemoteMediaDriver()` had the same fault.
- Fixed `close()` of the worker and of the remote driver never finishing while Redis is unreachable.

## [0.1.1] - 2026-12-22

- Added configurable video codec selection via `resolveMediaCodecs()`, `parseVideoCodecNames()`, `MediaWorkerEngineConfig.videoCodecs`, and the `MEDIA_VIDEO_CODECS` CLI/container environment variable (preserving `audio/opus` and `urn:3gpp:video-orientation`, and rejecting empty or unknown codecs).
- Fixed `deploy/Dockerfile.media-worker` runtime stage to preserve Bun workspace `node_modules` symlinks and added a Valkey/Redis startup smoke check.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-media-worker` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
