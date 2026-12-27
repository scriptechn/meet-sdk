# PulseCare Mobile — React Native 0.88+ Telemedicine Example App

PulseCare Mobile is a fictional clinic app built on the Meet SDK. It is a complete mobile telemedicine flow on **React Native 0.88+ (SwiftPM)** / **Expo 58+** using:

- `@scriptechn/meet-react-native` — Drop-in `<MobileMeetingScreen />`, `<MobileVideoTile />`, `<AudioRouteSheet />`, built-in plugins, and WebRTC media adapters
- `@scriptechn/react-native-nitro-webrtc` (+ `-view`, `-web-compat`, `-noise-suppression` DeepFilterNet3) — High-performance Nitro JSI WebRTC engine with `handlerName: 'Chrome111'` (`L3T3` simulcast) and real-time DeepFilterNet3 AI noise suppression
- `@scriptechn/meet-react-native-callkit` — Native iOS CallKit + Android Core Telecom (`phoneCall|microphone|camera` foreground service) for background survival, Bluetooth/Speaker audio routing, and VoIP incoming calls

---

## What It Shows

1. **White-label branding (`src/branding.tsx`)**
   - The whole look comes from `theme`, `brand`, `labels` and `plugins` on `<MobileMeetingScreen />`. Light mode is the stock `mobileClinicalLightTheme`; dark mode is `createMobileMeetTheme({ base: mobileMeetDarkTheme, ... })` with a teal accent. Switch between them from the home screen.
   - The home and ringing screens use the same tokens through `MobileMeetThemeProvider` and `createThemedStyles`.
2. **Flow A — Scheduled visit (`enableVoipPush: false`)**
   - **Join visit** calls `callKit.startScheduledCall(...)`, then opens the pre-join screen with camera preview and consent. You get an OS-owned audio session, background audio, lock-screen controls and Bluetooth/Speaker routing **without** PushKit certificates or Play Store `USE_FULL_SCREEN_INTENT` review.
3. **Flow B — The doctor rings (`enableVoipPush: true`)**
   - Follows `callKit.onTransition(...)`, including an answer from the lock screen that cold-started the app.
   - Answering is not consent. The call joins immediately when the patient has already accepted the telehealth consent, and otherwise opens pre-join so they can.
   - **Simulate incoming doctor call** rings through CallKit / Core Telecom when the native module is linked, and previews the ringing screen inside the app when it is not.
4. **DeepFilterNet3 noise suppression on by default**, with toggles in pre-join, the dock and the audio sheet.
5. **Telemedicine plugins (`src/plugins/telemed-mobile-plugins.tsx`)**
   - **e-Prescription sheet (`keepMounted: true`)**: doctor-only; a draft survives collapsing the sheet. Connect your system of record through `onPrescriptionIssued`.
   - **Patient vitals `tile.badge`**: shown to the doctor on the patient's tile. With more than one patient in the call, only vitals in a participant's own `publicMetadata` are shown.
   - **Informed consent**: `prejoin.content` checkbox enforced by `guards.beforeJoin` and `guards.beforeRecordingStart`.
   - **Visit summary**: prescriptions, shared files and vitals in the `postcall` slot.
6. **S3 file attachments**: `createExpoDocumentPickerHandler()` bridges `expo-document-picker` into the chat plugin, with progress, cancel and presigned downloads.

The Patient / Doctor switch only changes what the home screen shows and which token is used (`appointment.tokens`). What someone may do in the call always comes from the role signed into the token by your backend.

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
  expo-crypto \
  expo-document-picker
```

Metro only bundles modules it can see in a literal `require` or `import`. The SDK looks optional modules up by name, which Metro cannot follow, so pass them in from your entry file:

```tsx
import NetInfo from '@react-native-community/netinfo';
import * as NitroWebRTC from '@scriptechn/react-native-nitro-webrtc';
import * as NoiseSuppression from '@scriptechn/react-native-nitro-webrtc-noise-suppression';
import { RTCVideoView } from '@scriptechn/react-native-nitro-webrtc-view';
import * as WebCompat from '@scriptechn/react-native-nitro-webrtc-web-compat';
import * as DocumentPicker from 'expo-document-picker';
import { getRandomValues } from 'expo-crypto';
import { setupMeetEncryption } from '@scriptechn/meet-react-native/encryption';

// React Native has no WebCrypto. Without this, chat messages go without message encryption.
setupMeetEncryption({ getRandomValues });

<TelemedMobileApp
  documentPicker={DocumentPicker}
  videoViewComponent={RTCVideoView}
  mediaAdapterOptions={{
    nitroWebRTC: NitroWebRTC,
    webCompat: WebCompat,
    noiseSuppressionModule: NoiseSuppression,
    netInfo: NetInfo,
  }}
/>;
```

`react-native` itself needs no setup.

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
