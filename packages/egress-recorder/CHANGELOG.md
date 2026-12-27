# Changelog

## [0.2.0] - 2026-12-27

- When the recorder goes away during a recording, the server is told, so it can report the interruption and start again.
- `onTrackSilent()` reports a track that is on and of which nothing reaches the recorder, after `silentTrackAfterMs` (default 10 seconds, `0` turns it off) or as soon as it ends. Until then the recorder keeps asking for a picture.
- Fixed recorder events never arriving when Redis was not on the same machine: the ready check of the listening connection could clash with subscribing.
- Fixed `close()` never finishing while Redis is unreachable.

## [0.1.1] - 2026-12-22

- Preserved `reason` (e.g. `compose_failed`) into `RecordingArtifact.failReason` when `mediasoup-recorder` publishes `status: "failed"` events on `<db>:recording-events`.
- Added automatic `roomId` extraction from `scopeId`, `metadata.roomId`, and standard recording prefixes (`recordings/<roomId>/<recordingId>` and `<base>/<roomId>/recordings/<recordingId>`) via `extractRoomIdFromPrefix()` so cross-pod failure/ready events never lose `roomId`.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-egress-recorder` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
