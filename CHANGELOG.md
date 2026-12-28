# Changelog

All notable changes to `@scriptechn/meet-sdk` packages are documented in this file.

## [Unreleased]

## [0.2.1] - 2026-12-28

### Added
- **The host's own way to end a call (`@scriptechn/meet-web`):** `leaveControl` puts your control in place of the leave button, always in the bar. `showEndForEveryone={false}` takes "End for everyone" away from the leave button.
- **The encryption shield can be hidden (`@scriptechn/meet-web`, `@scriptechn/meet-react-native`):** `showEncryption={false}`. Encryption itself doesn't change.

### Fixed
- **Arrows beside the microphone and camera (`@scriptechn/meet-web`):** They no longer lie 2 px under their button, so all of their 24 px can be pressed.

## [0.2.0] - 2026-12-27

### Added
- **Automatic recording (`@scriptechn/meet-server`):** `recording.automatic` (`true`, or a function that decides per room) records a session with no one pressing a button. It starts when the first participant is let in from the waiting room, no participant can stop it, and the room's end stops it. With `requireConsentByDefault: true` it waits for everyone's consent. If it stops early, the server keeps trying to start a new one while the room is open, without asking again those who agreed.
- **Recording hooks (`@scriptechn/meet-server`):** `events.onRecordingStarted` and `events.onRecordingInterrupted` report, with `roomId` and `recordingId`, that a recording runs, stopped before the room ended, or failed to start.
- **End a room from the application (`@scriptechn/meet-server`):** `meetingServer.closeRoom(roomId, { reason })` works on any pod.
- **Audio only on a weak network (`@scriptechn/meet-client-core`, `@scriptechn/meet-react-core`, `@scriptechn/meet-web`, `@scriptechn/meet-react-native`):** When the network stays poor the call stops sending and receiving video and keeps the audio. Video comes back by itself when the network can carry it, or only when asked with `audioOnlyOnWeakNetwork: { recover: 'manual' }`. New: `setAudioOnly()`, `useAudioOnly()`, a client event with the reason, and `events.onAudioOnlyChanged` on the server. Only the side whose own network is weak switches: clients ask the media server where a loss happened (`media.getProducerLoss`).
- **End for everyone (`@scriptechn/meet-web`, `@scriptechn/meet-react-native`):** Someone with `room:close` gets "Leave call" and "End for everyone", with a confirmation, on the end-call button.
- **The host's words and formats (`@scriptechn/meet-web`, `@scriptechn/meet-react-native`):** The `formatters` prop of both meeting screens writes chat times (`time`), file sizes (`fileSize`) and the reason a file was refused (`uploadError`, which gets the upload route's `status`, `body` and parsed `data`).
- **Chat encryption on phones (`@scriptechn/meet-react-native`):** React Native has no WebCrypto, so mobile chat went without message encryption. Call `setupMeetEncryption({ getRandomValues })` from `@scriptechn/meet-react-native/encryption` once at start.
- Labels in English and Arabic for the replaced device, audio only, ending for everyone, and full or locked rooms.
- `autoLoadHistory` option (default `true`) on `createMobileChatPlugin()`.
- **Waiting room hooks (`@scriptechn/meet-server`):** `events.onLobbyPeerWaiting` and `events.onLobbyPeerLeft`, with the reason they left.
- **A dropped connection shows (`@scriptechn/meet-server`, `@scriptechn/meet-web`, `@scriptechn/meet-react-native`):** The others see `away` on that person, and "Connection lost" on their tile instead of a still picture, until they are back: 2 seconds after their connection closed, or after `connectionLostAfterMs` (default 7 seconds) without a sign of life.
- **A recorded track with nothing in it (`@scriptechn/meet-egress-recorder`, `@scriptechn/meet-server`):** `events.onRecordingTrackMissing` tells whose camera, microphone or screen is on and not in the recording.
- **Names by the host (`@scriptechn/meet-client-core`):** `participantName(person)` on `MeetClient` decides the name shown everywhere: tiles, lists, waiting room, chat and quotes.
- **More say over the screens (`@scriptechn/meet-web`):** `sessionStartedAt` and `showCallTimer` for the clock, `closable: false` on a panel for no close button. Buttons announce a key only while `keyboardShortcuts` is on.
- **More say over the screens (`@scriptechn/meet-react-native`):** `showLayoutToggle` and `showRecordingChip`. Plugins on the join and waiting screens get the microphone and camera switches, and `openUrl` gets what was opened (`file`, `image` or `viewer`).
- **Waiting on a phone (`@scriptechn/meet-react-native`):** Microphone, camera and speaker buttons and one's own blurred picture while waiting. The call starts with what they were set to.
- A failed chat upload can be dismissed (`dismissUpload()`).

### Fixed
- **Errors in the host's words:** A failure of the SDK's own now shows a label, never its English message. Errors the host throws, and reasons `authorizeJoin` returns, keep their text.
- **Files that are not allowed (`@scriptechn/meet-web`, `@scriptechn/meet-react-native`):** A file the server's upload policy refuses now says that its type or size can't be sent, not "Try again" (labels `chatUploadRefused` and `uploadRefused`).
- **Waiting room:** A person who leaves disappears from the clinician's list at once. While reconnecting they show as away and can't be admitted. This includes someone who leaves the page with the back button: Chrome may keep such a page, and its connection, alive.
- **Joining a running recording (`@scriptechn/meet-server`, `@scriptechn/meet-client-core`):** Someone who joined while a recording ran could lose the question whether they agree to it, and was then missing from the recording. The question now stays until they answer.
- **Joins that hang (`@scriptechn/meet-media-worker`, `@scriptechn/meet-server`, `@scriptechn/meet-egress-recorder`):** When Redis ran on another machine, a media worker often started without hearing any request, and a pod or recorder connection could miss events the same way.
- **Stopping without Redis (`@scriptechn/meet-media-worker`, `@scriptechn/meet-server`, `@scriptechn/meet-egress-recorder`):** A server or media worker told to stop while Redis was unreachable never finished. It now stops.
- **Two devices at once (`@scriptechn/meet-server`):** A device that was reconnecting at the very moment the same person joined on another one could stay in the call, unseen.
- **Last call shown while connecting (`@scriptechn/meet-client-core`):** Rejoining, or joining another visit, briefly showed the people and the recording notice of the call before it.
- **Phone's picture missing from a recording (`@scriptechn/meet-media-worker`):** A phone that sent a single video size could be recorded with sound only. The recorder now always gets the picture.
- **Phone stays in call mode (`@scriptechn/meet-react-native`):** After a call, Android kept the audio in call mode until the app closed. It is now released when the call ends.
- **Microphone left on after a failed join (`@scriptechn/meet-client-core`):** When the camera was refused while joining, the join failed but the microphone stayed live and the person stayed in the room.
- **Chat history after a join or rejoin (`@scriptechn/meet-client-core`, `@scriptechn/meet-web`, `@scriptechn/meet-react-native`):** `getChatHistory()` now decrypts the sealed history page the server returns after a key exchange, so earlier messages show with encryption `optional` and `required`. The mobile chat loads history when it opens, and both chats load it again after a reconnect.
- **Second device takes over (`@scriptechn/meet-server`, `@scriptechn/meet-client-core`):** When the same `peerId` joins again, the first device ends with `endedReason: 'replaced'` in the lobby and in the call, and stays out. A replaced device that was offline can no longer resume and take the call back, and its expired session no longer removes the newer device when the two are on different pods. The old device's media and presence are dropped at once, and it no longer counts towards `maxParticipantsPerRoom`.
- **Cards on narrow screens (`@scriptechn/meet-web`):** The waiting room card fits from 320 px wide, in both directions.
- **Android crash when joining (`@scriptechn/meet-react-native-callkit`):** Joining without the notification permission, as on a fresh install, crashed the app with `ForegroundServiceDidNotStartInTimeException`. `startScheduledCall` now returns a call that has already `ended`: ask for `POST_NOTIFICATIONS` first, and join without the binding when the call is refused (see the package README). The app needs a new native build to get this fix.
- **Swapped permission requests (`@scriptechn/meet-react-native`):** A camera preview asked for the microphone, and an audio-only call asked for the camera.
- **Visit closed while waiting (`@scriptechn/meet-react-native-callkit`):** A scheduled visit ended by itself when the person had not been let in yet: after 45 seconds by the ringing timeout, and after two minutes by Android, which ends calls that stay "dialing". Only calls that ring someone time out now. The app needs a new native build to get this fix.
- **Dead network (`@scriptechn/meet-client-core`):** When the network stops without closing the connection, the person's own screen now says it is reconnecting, after 20 seconds at most, and connects again. Before, the call looked normal on their side.
- **Hidden reason on the pre-join screen (`@scriptechn/meet-react-native`):** Why someone can't join yet now shows above the buttons.
- **Microphone question over the call (`@scriptechn/meet-react-native`):** The permission is asked for in the waiting room, not when the call starts.
- **System call left behind (`@scriptechn/meet-react-native`):** The CallKit / Telecom call now ends when the server ends the meeting (closed, removed, or taken over by another device).

- **Recording survives its server (`@scriptechn/meet-server`):** When the server that ran a recording stops, another one, or the same after a restart, takes it over within 10 seconds, reports the interruption and starts an automatic recording again. The part recorded before is still delivered.
- **Rejoining frees the seat (`@scriptechn/meet-server`):** Joining again with the same `peerId` always replaces the earlier session, so ten reloads don't fill a room.
- **No media server (`@scriptechn/meet-server`):** A join while no media worker is up fails with `MEDIA_WORKER_UNAVAILABLE` and leaves nothing behind.
- **Messages missed offline (`@scriptechn/meet-client-core`):** After a reconnect the chat gets everything sent meanwhile, whatever the number, and tells the app about each one.
- **Device left on (`@scriptechn/meet-client-core`):** A camera, microphone or screen that starts while the call ends, or can't be sent, is switched off.
- **Chat files:** Cancelling one of several files keeps the others. A quoted file shows its name. On phones, long names are cut in the middle, the keyboard no longer covers the text field on Android, and a screen reader hears the number of unread messages.
- **Menus on narrow screens (`@scriptechn/meet-web`):** The menus of the control bar fit from 320 px wide, their last row can always be reached, and every button is at least 24 px.
- **Types without the native package (`@scriptechn/meet-react-native`):** `createNitroWebRTCMediaAdapter()` takes the native module as it is, with no cast.

### Changed
- `chat.loadHistory` gets the `participant` it is loaded for.
- On the end-call button, someone with `room:close` now chooses between leaving and ending for everyone. Everybody else still leaves with one press.
- `audioOnlyOnWeakNetwork` is on by default; pass `false` to keep the old behaviour.
- A refused upload now rejects with `UploadRejectedError` instead of a plain `Error`.
- `events.onParticipantLeft` now fires with `reason: 'replaced'` for the old device when a participant already in the call joins from another one, just before `onParticipantJoined` fires for the new device. Hosts that end a session when someone leaves should ignore this reason.

## [0.1.1] - 2026-12-22

### Fixed
- **Lobby admission media race (`@scriptechn/meet-client-core`, `@scriptechn/meet-react-native`):** Made `MeetClient.initializeMedia()` strictly single-flight with a monotonic `mediaEpoch` guard and pending producer reconciliation so back-to-back `lobby.peerAdmitted` + `room.state` events (and mid-init `media.newProducer` events) never issue duplicate router/transport RPCs or clobber remote consumers; admitted lobby patients reliably receive clinician audio and video every time.
- **Published `meet-media-worker` container runtime (`deploy/Dockerfile.media-worker`):** Copied Bun's workspace `packages/protocol/node_modules` and `packages/media-worker/node_modules` symlinks into the lean runtime stage, added a runtime-stage import & native C++ binary check during image build, and added a real Valkey/Redis container startup + heartbeat + `SIGTERM` drain smoke-check gate in CI and release workflows.
- **Failed recording event reporting (`@scriptechn/meet-egress-recorder`, `@scriptechn/meet-server`):** Normalized `mediasoup-recorder` Redis failure events (`status: "failed"`, `reason: "compose_failed"`) with automatic `roomId` resolution from `scopeId`, `metadata.roomId`, `prefix`, and cross-pod `stateStore.getRecordingRoomId(recordingId)`; added `events.onRecordingFailed` callback and `roomId`/`failReason`/`error` fields on `recording.statusChanged` broadcasts.

### Added
- **Configurable video codec preference on media workers (`@scriptechn/meet-media-worker`):** Added `resolveMediaCodecs()` / `parseVideoCodecNames()`, `MediaWorkerEngineConfig.videoCodecs`, and `MEDIA_VIDEO_CODECS` env var (e.g. `vp8,h264` or `vp8`) while preserving `audio/opus` and `urn:3gpp:video-orientation` and rejecting empty/unknown codec lists.
- **Live 2-peer Chrome lobby admission E2E gate (`scripts/verify-webrtc-live.ts`):** Extended real Chromium WebRTC verification to cover waiting-room lobby admission end-to-end.

## [0.1.0] - 2026-12-17

### Added
- Prebuilt ESM JavaScript (`dist/*.js`) and TypeScript declarations (`dist/*.d.ts` + sourcemaps) across all 12 `@scriptechn/meet-*` packages for native Node.js 20/22/24/26 LTS, Bun, Vite, and Metro consumption.
- NestJS 12 (`^10.0.0 || ^11.0.0 || ^12.0.0`) compatibility on `@scriptechn/meet-nestjs`.
- Node.js CLI entry (`#!/usr/bin/env node`) for `@scriptechn/meet-media-worker` (`meet-media-worker`).
- React Native 0.85+ / 0.88+ and `react-native-unistyles@3.9.1` safe-area compatibility (`View` + `safeAreaInsets` without deprecated `react-native` `SafeAreaView`) and stable `react-native-nitro-modules@0.37.2` + CocoaPods compatibility.
- Topological monorepo build script, Node 26 clean-consumer tarball verification harness, npm publish script, and automated GitHub Actions release workflow (npm + versioned GHCR `meet-media-worker` container image).
