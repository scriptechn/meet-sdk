# Changelog

## [Unreleased]

## [0.2.1] - 2026-12-28

- `leaveControl`, `showEndForEveryone` and `showEncryption` on `<MeetingScreen />`.
- The arrows beside the microphone and camera no longer lie 2 px under their button, so all of their 24 px can be pressed.

## [0.2.0] - 2026-12-27

- `formatters` prop: chat times, file sizes and refused files in the app's language and digits.
- The leave button opens a menu with "End for everyone", with a confirmation, for those with `room:close`.
- Audio-only badge and banner, with one press to bring video back.
- The SDK's own failures show labels instead of English messages.
- New labels: `cancel`, `audioOnly`, `audioOnlyBanner`, `endForEveryone`, `endForEveryoneBody`, `joinRoomFull`, `joinRoomLocked`.
- The chat loads earlier messages again after every reconnect.
- Added the `endedReplaced` label for a device replaced by a newer join.
- The waiting room card fits from 320 px wide.
- `sessionStartedAt` and `showCallTimer` on `<MeetingScreen />`. A panel with `closable: false` has no close button. Buttons announce a key only while `keyboardShortcuts` is on.
- "Connection lost" on the tile of someone whose connection dropped (label `connectionLost`).
- The menus of the control bar fit from 320 px wide and can be scrolled to their last row. Every button is at least 24 px.
- Chat: a failed upload can be dismissed, cancelling one of several files keeps the others, and a quoted file shows its name.
- `chatUploadRefused` label for a file the server's upload policy doesn't allow.

## [0.1.1] - 2026-12-22

- Added `<MeetingScreen />` regression coverage for `lobby -> connected` admission with active clinician audio and video tracks.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-web` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
