# Changelog

## [0.1.1] - 2026-12-22

- Added `events.onRecordingFailed` callback to `MeetingEventsConfig` and included `roomId`, `failReason`, and `error` on `recording.statusChanged` events for failed recordings.
- Added `RoomStateStore.getRecordingRoomId(recordingId)` in `MemoryRoomStateStore` and `RedisRoomStateStore` so cross-pod and post-room recording failure/ready artifacts always resolve `roomId`.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-server` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
