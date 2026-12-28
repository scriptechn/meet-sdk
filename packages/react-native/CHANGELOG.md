# Changelog

## [Unreleased]

## [0.2.1] - 2026-12-28

- `showEncryption` on `<MobileMeetingScreen />`.

## [0.2.0] - 2026-12-27

- `formatters` prop: chat times, file sizes and refused files in the app's language and digits.
- `@scriptechn/meet-react-native/encryption` turns on chat encryption, which React Native lacks: `setupMeetEncryption({ getRandomValues })` with `expo-crypto`, once when the app starts.
- "Leave call" and "End for everyone" with a confirmation on the end-call button, for those with `room:close`. The participants sheet asks for the same confirmation.
- Audio-only badge and banner, with one tap to bring video back.
- The phone leaves call audio mode when the call ends.
- The SDK's own failures show labels instead of English messages.
- New labels: `cancel`, `leaveCall`, `endForAllMessage`, `audioOnly`, `audioOnlyBanner`, and `ROOM_FULL`, `ROOM_LOCKED`, `ROOM_CLOSED` in `endedReason`.
- The mobile chat loads earlier messages when it opens and after a reconnect (`autoLoadHistory`, default `true`).
- The camera and microphone permission requests were swapped: a camera preview asked for the microphone, and an audio-only call asked for the camera.
- The CallKit / Telecom call now ends when the server ends the meeting (closed, removed, or taken over by another device). Before, its notification and the phone's call state stayed.
- Added the `replaced` reason to the English and Arabic `endedReason` labels.
- While waiting to be let in: buttons for the microphone, the camera and the speaker, one's own blurred picture, and a notice while reconnecting. The call starts with what they were set to. The microphone permission is asked for there, not when the call starts.
- The reason someone can't join (or rejoin) shows above the buttons. Under a long pre-join screen it was hidden.
- The network warning in the top bar can be read: the "Encrypted" badge makes room for it.
- Permission questions wait for each other: Android drops one asked while another is on the screen.
- `prejoin.content` and `lobby.content` plugins get `micOn`, `camOn`, `setMicOn` and `setCamOn` (`MobileDeviceChoices`).
- `showLayoutToggle` and `showRecordingChip` (both `true` by default).
- `openUrl` gets a third argument that says what was opened: `{ source: 'file' | 'image' | 'viewer' }`.
- "Connection lost" and "Video paused" on a tile instead of a still picture, readable in both light and dark themes.
- Chat: long file names are cut in the middle, a failed upload can be dismissed, a quoted file shows its name, and the keyboard no longer covers the text field on Android.
- A screen reader hears the number of unread messages on the chat button.
- New labels: `videoPaused`, `participantAway`, `lobbyReconnecting`.
- `createNitroWebRTCMediaAdapter()` takes the native module as it is, with no cast.
- `uploadRefused` label for a file the server's upload policy doesn't allow.

## [0.1.1] - 2026-12-22

- Applied pre-join mic/camera choices cleanly upon `lobby -> connected` admission in `<MobileMeetingScreen />` and added lobby admission transition regression coverage.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-react-native` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
