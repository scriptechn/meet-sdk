# Changelog

## [0.2.0] - 2026-12-27

- Audio only on a weak network: `audioOnlyOnWeakNetwork` (default `true`), `setAudioOnly()`, `state.audioOnly`, and a client event with the reason.
- Loss that comes from another participant's network no longer counts as one's own: the media server is asked where it happened.
- New errors with codes: `MeetClientError`, `UploadRejectedError` (`status`, `body`, `data`), and `isMeetSdkError()` / `isHostWorded()` to tell the SDK's errors from the host's.
- A join that fails after the person entered (a refused camera, for example) stops the microphone and leaves the room.
- `MediaEngineAdapter.releaseAudioSession?()` is called when a call ends.
- `MediaEngineAdapter.requestPermissions?()` asks for the camera or microphone permission without turning it on.
- People waiting in the lobby have `away` while they reconnect, and disappear when they leave.
- `state.recording.automatic` tells a recording the server started.
- A page left with the back button, which browsers may keep in memory, closes its connection, and reconnects if the person returns.
- `getChatHistory()` decrypts the sealed history page returned after a key exchange.
- A session taken over by a newer join ends with `endedReason: 'replaced'` (`SESSION_REPLACED_REASON`) and does not reconnect. Signaling transports may pass the close code to `onStateChange` handlers as a second argument.
- `participantName(person)` decides the name shown for each person, in the call, the waiting room and the chat.
- A network that stops without closing the connection is noticed: when a heartbeat gets no answer the client shows `reconnecting` and connects again, instead of looking connected for minutes. A reconnect that hangs is tried again after 10 seconds.
- After a reconnect the chat catches up on every message sent meanwhile, and `chat.message` fires for each one.
- `dismissUpload(uploadId)` takes a failed or cancelled upload away.
- A camera, microphone or screen that starts while the call ends, or can't be sent, is switched off. Two starts of the same one at once share it.
- `join()` starts clean: the participants and the recording status of the previous call no longer show while the next one connects, nor its messages when it is another room.
- The recording question stays open when someone else answers theirs.

## [0.1.1] - 2026-12-22

- Made `MeetClient.initializeMedia()` strictly single-flight with monotonic `mediaEpoch` invalidation and pending producer reconciliation so concurrent `lobby.peerAdmitted` + `room.state` + mid-init `media.newProducer` events never duplicate transports or drop remote audio/video tracks.
- Forwarded `error` fallback into `state.recording.failReason` on `recording.statusChanged`.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-client-core` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
