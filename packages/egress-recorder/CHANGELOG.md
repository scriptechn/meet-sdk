# Changelog

## [0.1.1] - 2026-12-22

- Preserved `reason` (e.g. `compose_failed`) into `RecordingArtifact.failReason` when `mediasoup-recorder` publishes `status: "failed"` events on `<db>:recording-events`.
- Added automatic `roomId` extraction from `scopeId`, `metadata.roomId`, and standard recording prefixes (`recordings/<roomId>/<recordingId>` and `<base>/<roomId>/recordings/<recordingId>`) via `extractRoomIdFromPrefix()` so cross-pod failure/ready events never lose `roomId`.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-egress-recorder` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
