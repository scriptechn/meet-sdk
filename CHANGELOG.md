# Changelog

All notable changes to `@scriptechn/meet-sdk` packages are documented in this file.

## [0.1.0] - 2026-12-17

### Added
- Prebuilt ESM JavaScript (`dist/*.js`) and TypeScript declarations (`dist/*.d.ts` + sourcemaps) across all 12 `@scriptechn/meet-*` packages for native Node.js 20/22/24/26 LTS, Bun, Vite, and Metro consumption.
- NestJS 12 (`^10.0.0 || ^11.0.0 || ^12.0.0`) compatibility on `@scriptechn/meet-nestjs`.
- Node.js CLI entry (`#!/usr/bin/env node`) for `@scriptechn/meet-media-worker` (`meet-media-worker`).
- React Native 0.85+ / 0.88+ and `react-native-unistyles@3.9.1` safe-area compatibility (`View` + `safeAreaInsets` without deprecated `react-native` `SafeAreaView`) and stable `react-native-nitro-modules@0.37.2` + CocoaPods compatibility.
- Topological monorepo build script, Node 26 clean-consumer tarball verification harness, npm publish script, and automated GitHub Actions release workflow (npm + versioned GHCR `meet-media-worker` container image).
