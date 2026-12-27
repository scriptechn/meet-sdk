# Changelog

## [0.2.0] - 2026-12-27

- `recording.automatic`, `events.onRecordingStarted`, `events.onRecordingInterrupted`, `events.onAudioOnlyChanged` and `closeRoom(roomId, { reason })`.
- Clients can ask how much of a stream got lost on its way to the media server (`media.getProducerLoss`).
- No participant can stop an automatic recording (`RECORDING_AUTOMATIC`).
- `lobby.peerLeft` when someone leaves the waiting room. Someone reconnecting is `away` and can't be admitted (`PEER_AWAY`).
- A join refused by `authorizeJoin` carries `details.fromHost`, so clients show the host's reason as written.
- A newer join by the same `peerId` drops the old device's media and presence at once and fires `onParticipantLeft` with `reason: 'replaced'` if it was in the call.
- A replaced session can no longer resume, or remove the newer device when it expires on another pod.
- A participant switching devices no longer counts twice towards `maxParticipantsPerRoom`.
- `events.onLobbyPeerWaiting` and `events.onLobbyPeerLeft` for the waiting room.
- `events.onRecordingTrackMissing` when someone's camera, microphone or screen isn't in the recording.
- Everyone sees `away` on a person whose connection dropped. `connectionLostAfterMs` (default 7 seconds) sets how long a silent connection may last.
- A recording whose server is gone is taken over within 10 seconds (`recordingOwnerTimeoutMs`), reported, and started again when it is automatic.
- `chat.loadHistory` gets the `participant` it is loaded for.
- Joining again with the same `peerId` always replaces the earlier session and frees its seat.
- A join while no media worker is up fails with `MEDIA_WORKER_UNAVAILABLE` and leaves nothing behind.
- Fixed a pod that could miss the events of the other pods when Redis was not on the same machine: the ready check of its listening connection could clash with subscribing.
- Fixed a replaced device staying in the call, unseen, when it was reconnecting at the very moment the newer device joined on another pod. It could also take the place of the newer one, which then couldn't reconnect.
- `RoomStateStore.setSession()` has a third argument, `takesPlace`. A store of your own must honour it: only a call with `true` may change which session `getPeerSessionId()` returns, unless there is none.
- Fixed `close()` waiting for a Redis that is unreachable.
- Fixed the recording question getting lost for someone who joins while a recording runs: the room state they load now says `consent_pending` until they answer.

## [0.1.1] - 2026-12-22

- Added `events.onRecordingFailed` callback to `MeetingEventsConfig` and included `roomId`, `failReason`, and `error` on `recording.statusChanged` events for failed recordings.
- Added `RoomStateStore.getRecordingRoomId(recordingId)` in `MemoryRoomStateStore` and `RedisRoomStateStore` so cross-pod and post-room recording failure/ready artifacts always resolve `roomId`.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-server` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
