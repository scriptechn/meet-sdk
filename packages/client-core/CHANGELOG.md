# Changelog

## [0.1.1] - 2026-12-22

- Made `MeetClient.initializeMedia()` strictly single-flight with monotonic `mediaEpoch` invalidation and pending producer reconciliation so concurrent `lobby.peerAdmitted` + `room.state` + mid-init `media.newProducer` events never duplicate transports or drop remote audio/video tracks.
- Forwarded `error` fallback into `state.recording.failReason` on `recording.statusChanged`.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-client-core` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
