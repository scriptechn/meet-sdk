# Scriptech Meet — React Native 0.88+ Telemedicine Example App

This example demonstrates a complete mobile telemedicine application built on **React Native 0.88+ (SwiftPM)** / **Expo 58+** using:

- `@scriptechn/meet-react-native` — Drop-in `<MobileMeetingScreen />`, `<MobileVideoTile />`, `<AudioRouteSheet />`, built-in plugins, and WebRTC media adapters
- `@scriptechn/react-native-nitro-webrtc` (+ `-view`, `-web-compat`, `-noise-suppression` DeepFilterNet3) — High-performance Nitro JSI WebRTC engine with `handlerName: 'Chrome111'` (`L3T3` simulcast) and real-time DeepFilterNet3 AI noise suppression
- `@scriptechn/meet-react-native-callkit` — Native iOS CallKit + Android Core Telecom (`phoneCall|microphone|camera` foreground service) for background survival, Bluetooth/Speaker audio routing, and VoIP incoming calls

---

## Key Features Demonstrated

1. **Flow A — Scheduled Appointment (`enableVoipPush: false`)**
   - Patient taps **Join Visit** (`src/App.tsx`) -> calls `callKit.startScheduledCall(...)`.
   - Provides OS call audio session ownership, background audio survival, lock-screen mute/end controls, and Bluetooth/Speaker routing **without** requiring PushKit VoIP certificates or Play Store `USE_FULL_SCREEN_INTENT` review.
2. **Flow B — Doctor-Rings-Patient (`enableVoipPush: true`)**
   - Handles incoming VoIP push (iOS PushKit) and high-priority FCM data messages (Android) via `callKit.onTransition(...)` (including cold-start lock-screen answer replay).
   - Answering on the native lock screen automatically joins the room and mounts `<MobileMeetingScreen />`.
3. **DeepFilterNet3 Noise Suppression Enabled by Default**
   - `createNitroWebRTCMediaAdapter({ handlerName: 'Chrome111', initialNoiseSuppression: true })` automatically attaches DeepFilterNet3 to the local mic track and exposes a live toggle in both the toolbar and `<AudioRouteSheet />`.
4. **Telemedicine Plugins (`src/plugins/telemed-mobile-plugins.tsx`)**
   - **e-Prescription Bottom Sheet (`keepMounted: true`)**: Doctor-only panel whose draft medication/dosage/pharmacy notes never reset when collapsing the bottom sheet.
   - **Patient Vitals `tile.badge`**: Displays live HR, BP, SpO2, and Temp directly on the patient's video tile for clinicians.
   - **Pre-Join Telehealth Informed Consent**: Renders in `prejoin.content` and enforces `guards.beforeJoin` + `guards.beforeRecordingStart`.
5. **Encrypted S3 Medical File Uploads**
   - `createExpoDocumentPickerHandler()` bridges `expo-document-picker` into `createMobileChatPlugin({ pickFile, openUrl })` for presigned S3 PUT uploads with live progress, cancel, and presigned download links.

---

## Running with React Native 0.88+ SwiftPM

### 1. Install Native Peer Dependencies in Your Host RN 0.88+ / Expo Project

```bash
bun add \
  @scriptechn/meet-client-core \
  @scriptechn/meet-react-core \
  @scriptechn/meet-react-native \
  @scriptechn/meet-react-native-callkit \
  @scriptechn/react-native-nitro-webrtc \
  @scriptechn/react-native-nitro-webrtc-view \
  @scriptechn/react-native-nitro-webrtc-web-compat \
  @scriptechn/react-native-nitro-webrtc-noise-suppression \
  @react-native-community/netinfo \
  expo-document-picker
```

### 2. Choose Your CallKit Mode in `app.config.ts`

- **Scheduled Appointments only (default — recommended starting point):**
  ```bash
  EXPO_PUBLIC_ENABLE_VOIP_PUSH=false
  ```
- **Doctor-Rings-Patient (PushKit VoIP + Android full-screen incoming call):**
  ```bash
  EXPO_PUBLIC_ENABLE_VOIP_PUSH=true
  ```

### 3. Generate Native Projects & Resolve SwiftPM Packages (iOS)

React Native 0.88+ resolves Nitro WebRTC and CallKit natively through **Swift Package Manager** (no CocoaPods required for SwiftPM modules):

```bash
# Prebuild native iOS & Android projects from app.config.ts
npx expo prebuild --clean

# Sync Swift Package Manager dependencies (RN 0.88+ SwiftPM workflow)
npx react-native spm

# Run on a physical iOS or Android device (required for camera/mic/CallKit)
npx expo run:ios --device
npx expo run:android --device
```

---

## Escape Hatch: Adopting with `react-native-webrtc`

If your existing React Native app is still on CocoaPods / `react-native-webrtc`, swap a single line in `src/App.tsx`:

```ts
import { createFallbackRNWebRTCMediaAdapter } from '@scriptechn/meet-react-native';

const mediaAdapter = createFallbackRNWebRTCMediaAdapter({
  // Uses mediasoup-client handlerName: 'ReactNative106'
  captureTimeoutMs: 10_000,
});
```

And pass a custom `renderVideo` prop to `<MobileMeetingScreen />` rendering `<RTCView streamURL={stream.toURL()} />`. When you migrate to RN 0.88+ SwiftPM + Nitro WebRTC, switch back to `createNitroWebRTCMediaAdapter()` with zero changes to plugins, signaling, or UI.

---

## Verification in Monorepo

```bash
bun run --cwd apps/example-mobile typecheck
```
