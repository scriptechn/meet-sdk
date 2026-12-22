# Changelog

## [0.1.1] - 2026-12-22

- Added configurable video codec selection via `resolveMediaCodecs()`, `parseVideoCodecNames()`, `MediaWorkerEngineConfig.videoCodecs`, and the `MEDIA_VIDEO_CODECS` CLI/container environment variable (preserving `audio/opus` and `urn:3gpp:video-orientation`, and rejecting empty or unknown codecs).
- Fixed `deploy/Dockerfile.media-worker` runtime stage to preserve Bun workspace `node_modules` symlinks and added a Valkey/Redis startup smoke check.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-media-worker` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
