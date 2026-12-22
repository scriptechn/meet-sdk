# Changelog

All notable changes to `@scriptechn/meet-sdk` packages are documented in this file.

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
