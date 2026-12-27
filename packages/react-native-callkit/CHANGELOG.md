# Changelog

## [0.2.0] - 2026-12-27

- Android: fixed a crash (`ForegroundServiceDidNotStartInTimeException`) when a call ended while its foreground service was still starting. Joining without the notification permission triggered it almost every time.
- Fixed a scheduled visit (`startScheduledCall`, `joinCall`) ending by itself 45 seconds after it was started when the person had not joined yet, for example while they were still on the pre-join screen. `ringingTimeoutSeconds` now applies only to calls that ring someone.
- Fixed Android ending a scheduled visit two minutes after it was started when the person was still on the pre-join screen or in the waiting room. Such a visit is now active in Telecom from the start, instead of "dialing".

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-react-native-callkit` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
