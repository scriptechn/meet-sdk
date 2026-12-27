# @scriptechn/meet-react-native-callkit

CallKit (iOS) and Core Telecom (Android) integration for React Native / Expo telemedicine apps built on
Scriptech Meet. You get the system call UI, lock-screen and Bluetooth controls, background audio survival,
and incoming calls that ring a killed phone. The package has no app branding and links no WebRTC library.

| | iOS | Android |
|---|---|---|
| System call | CallKit (`CXProvider`, deterministic call UUIDs) | Core Telecom (`androidx.core:core-telecom`) |
| Background survival | CallKit-owned audio session + `audio` background mode | `CallForegroundService` (`phoneCall\|microphone\|camera`, Android 14+) |
| Ringing a killed app | PushKit VoIP push | High-priority FCM data message → CallStyle full-screen intent → `IncomingCallActivity` |
| Cancellation (`EndCall`) | Native PushKit handler, ends the ring at once | Native FCM handler |
| Media engine | NitroWebRTC through `NitroWebRTCSPI`, or any Chromium `RTCAudioSession` (react-native-webrtc, LiveKit), found at runtime | Core Telecom owns audio routing |

## Contents

- [Install](#install)
- [Flow A: scheduled appointment ("Join visit")](#flow-a-scheduled-appointment-join-visit)
- [Flow B: incoming ringing call](#flow-b-incoming-ringing-call)
- [EndCall must be a VoIP push on iOS](#endcall-must-be-a-voip-push-on-ios)
- [Binding to MeetClient](#binding-to-meetclient)
- [The transition log](#the-transition-log)
- [Native adapters](#native-adapters)
- [Audio-session handoff (iOS)](#audio-session-handoff-ios)
- [Audio-session guardrails: read this before shipping](#audio-session-guardrails-read-this-before-shipping)
- [Config plugin options](#config-plugin-options)
- [Runtime configuration and labels](#runtime-configuration-and-labels)

---

## Install

```sh
bun add @scriptechn/meet-react-native-callkit
```

```js
// app.config.js
export default {
  plugins: [
    ["@scriptechn/meet-react-native-callkit", {
      enableVoipPush: false,          // true only if you need Flow B (ringing). See below.
      enableScreenBroadcast: false,
      channelName: "Visit calls",
    }],
  ],
};
```

Then rebuild the native app (`expo prebuild` / `eas build`). The module does not work in Expo Go or on web.
Use `isMeetCallKitAvailable()` to check whether it is linked.

---

## Flow A: scheduled appointment ("Join visit")

The patient opens the app at the visit time and taps **Join visit**. `startScheduledCall` registers an
active system call, which gives the media session:

- background survival: audio keeps running when the app leaves the foreground;
- lock-screen, Control Center, CarPlay and Bluetooth-headset controls (mute, hold, end);
- correct Bluetooth, speaker and earpiece routing.

**This flow needs no PushKit, no VoIP certificate and no `voip` background mode.** Leave `enableVoipPush` off
for scheduled-only apps; App Review rejects an unused `voip` mode.

```ts
import { bindCallKitToMeetClient, getMeetCallKit } from "@scriptechn/meet-react-native-callkit";

const callKit = getMeetCallKit();

async function joinVisit(
  visit: { id: string; clinicianName: string },
  meetClient: MeetClient,
  joinOptions: JoinMeetingOptions,
) {
  // Android 13+: ask for POST_NOTIFICATIONS first, or the system call is refused.
  const { snapshot } = await callKit.startScheduledCall({
    callId: visit.id,
    displayName: visit.clinicianName,
    mediaType: "video",
  });
  // A refused call comes back already `ended`. Join without it, so the visit still takes place.
  if (snapshot?.system === "ended") return meetClient.join(joinOptions);

  // Joins the meeting, then promotes the system call to "connected". Mute, hold and end then stay in sync
  // between the system UI and the meeting.
  const binding = bindCallKitToMeetClient(callKit, meetClient, { callId: visit.id });
  await binding.joined;
  return binding;
}
```

`startScheduledCall` is idempotent. If the clinician is already ringing this same `callId`, it answers that
call instead of creating a second one.

---

## Flow B: incoming ringing call

The clinician rings the patient. The phone rings on the lock screen even when the app is killed. If the user
answers before JavaScript has started, nothing is lost: the native `CallRegistry` records every transition in
an ordered log, and JavaScript replays it when it subscribes (see [the transition log](#the-transition-log)).

```js
["@scriptechn/meet-react-native-callkit", {
  enableVoipPush: true,
  iosApsEnvironment: "production",      // optional: adds the aps-environment entitlement
}]
```

### iOS: PushKit

- The plugin adds the `voip` background mode. It also injects `MeetCallKitBootstrap.startVoipPushRegistry()` at
  the top of `didFinishLaunchingWithOptions`, so PushKit is registered before React Native starts on a cold
  VoIP launch.
- Send `callKit.getVoipToken()` (and later values from `callKit.onVoipTokenChanged`) to your backend. This VoIP
  token is not the APNs alert token.
- Every VoIP push reports a call to CallKit synchronously, inside the PushKit callback, as iOS requires. If a
  payload cannot be parsed, a placeholder call is reported and ended at once, so iOS never kills the app.

### Android: FCM

Forward data messages from your `FirebaseMessagingService`:

```kotlin
class AppMessagingService : FirebaseMessagingService() {
  override fun onMessageReceived(message: RemoteMessage) {
    if (MeetCallKitAndroid.handleRemoteMessage(this, message.data)) return
    // …your other messages
  }
}
```

Send the message **data-only** with **high priority**. On Android 14+, check `callKit.isFullScreenIntentAllowed()`
and `callKit.canPostCallNotifications()` and link to the matching settings screens. Without them the call
cannot cover the lock screen.

On Android 13+, ask for `POST_NOTIFICATIONS` before the first call. Without it Android has nothing to show the
call with, so `startScheduledCall` returns a call that has already `ended` with `failed`. Join the meeting without
binding that call.

### Push schema (built-in adapter, no native code needed)

```jsonc
// APNs VoIP payload, or FCM data { "meetCallKit": "<this object as a JSON string>" }
{ "meetCallKit": { "type": "incoming", "callId": "visit-42-r1", "displayName": "Dr. Rivera",
                   "handle": "visit-42", "mediaType": "video", "context": "<opaque>" } }
{ "meetCallKit": { "type": "cancel", "callId": "visit-42-r1", "reason": "remote-ended" } }
{ "meetCallKit": { "type": "answered-elsewhere", "callId": "visit-42-r1" } }
```

`type` also accepts the common backend spellings `IncomingCall`, `EndCall`, `CancelCall` and `CallAnswered`.
Backend helpers in this package have no React Native dependency:

```ts
import { createCallKitPushPayload, fcmCallMessage, voipPushHeaders } from "@scriptechn/meet-react-native-callkit";

apns.send({ headers: voipPushHeaders("com.example.visits"),
            payload: createCallKitPushPayload({ type: "cancel", callId }) });
fcm.send({ token, ...fcmCallMessage({ type: "cancel", callId }) });
```

While the app is running, the socket path uses the same commands: `callKit.reportIncomingCall(descriptor)`
and `callKit.endIncomingCall(callId)`. A push and a socket event for one `callId` end up on the same record.

> **Use a unique `callId` for each ring attempt** (for example `${visitId}-r${attempt}`). A cancelled `callId`
> stays blocked for `cancellationMemorySeconds` (default 60), so an invite that arrives after its own
> cancellation never rings. Reusing the visit id for an immediate re-ring inside that window would suppress it.

---

## EndCall must be a VoIP push on iOS

> **Backends MUST send call cancellations (`EndCall` / `CancelCall`) to iOS as VoIP pushes**:
> `apns-push-type: voip`, `apns-topic: <bundleId>.voip`, `apns-priority: 10`, **`apns-expiration: 0`**.

A killed or locked iPhone runs no JavaScript and has no socket. A VoIP push is the only thing that can stop its
ring. An alert or background push cannot. Without one, a patient's phone keeps ringing for the whole ringing
timeout (45 s by default) after the clinician hung up, and answering it joins an empty room. This is bug **B8**
in the system this package was extracted from.

How the native handler (`VoipPushCoordinator.resolveCancelledCall`) satisfies PushKit's rule that every VoIP push
reports a call:

1. It reports a call under the UUID derived from the `callId`.
2. If that call is ringing, CallKit refuses the report as a duplicate, which satisfies PushKit. The call is then
   ended with `CXCallEndedReason.remoteEnded`.
3. If nothing is ringing (the cancel arrived first, or the ring already ended), the placeholder is ended
   immediately. The user sees at most a flicker.
4. The `callId` is blocked for a short time, so a late invite for it is reported and ended instead of ringing.

`apns-expiration: 0` means "deliver now or never". A stale invite or cancel is never delivered minutes later.
`voipPushHeaders()` sets all four headers.

---

## Binding to MeetClient

`bindCallKitToMeetClient(callKit, meetClient, { callId })` keeps the system call and the meeting in sync. It
accepts any object with `setMicMuted(muted)`, `join()`, `leave()` and an optional `setHeld(held)`.

| System transition (from CallKit UI, Bluetooth, CarPlay or the app) | MeetClient call |
|---|---|
| `dialing` (Flow A) or `accepted` (Flow B answer) with session `idle` | `setSessionPhase('joining')` → `join()` → `setSessionPhase('joined')`, which promotes the call to connected |
| `isMuted` changed | `setMicMuted(isMuted)` |
| `isHeld` changed | `setHeld(isHeld)`, or the mic muted while held if `setHeld` is missing |
| `ended` | `leave()`, once |
| `join()` threw | the call ends with `failed` |

Route the app's own buttons through the binding (`binding.setMicMuted`, `binding.setHeld`, `binding.leave`). They
go through the system call first, so the CallKit UI and the meeting cannot disagree. Pass `autoJoin: false` to
control when the meeting is joined, then call `binding.join()`.

---

## The transition log

Each native mutation appends one entry to a bounded log (512 entries) with a process-wide monotonic `seq`.
`MeetCallKit` attaches the live listener first and then calls `drainTransitions(cursor)`, so every transition is
delivered exactly once, in order:

- a live event whose `seq` is not above the cursor is a duplicate and is dropped;
- a live event that skips ahead fills the gap from the log;
- if the cursor has already been evicted (`truncated`), state is rebuilt from `getCalls()` and `onResync`
  listeners are called.

```ts
callKit.onTransition((t) => console.log(t.seq, t.callId, t.kind, t.snapshot.system, t.reason));
AppState.addEventListener("change", (s) => s === "active" && callKit.sync());
```

Each call's CallKit UUID is derived from its `callId`: the first 16 bytes of SHA-256, with UUIDv5 version and
variant bits. iOS, Android, the push path and your backend (`deriveSystemCallUUID(callId)`) all compute the same
value without shared state. It is shaped like UUIDv5 but is not RFC 4122 v5, which uses SHA-1 and a namespace.

---

## Native adapters

The default adapter handles the push schema above. For your own payload format, or to reject a call on your
server while JavaScript is not running (so the caller stops ringing as soon as the user declines on the lock
screen), write an adapter. Inject it with `iosSourceFiles` / `androidSourceFiles` and name it in
`nativeAdapterClass`.

```swift
import MeetCallKit

final class VisitCallAdapter: NSObject, MeetCallKitNativeAdapter {
  required override init() { super.init() }

  // All payload methods run synchronously inside the PushKit callback: parse the payload, do not fetch.
  func resolveIncomingCall(payload: [AnyHashable: Any], completion: @escaping (MeetCallKitIncomingCall?) -> Void) {
    guard payload["kind"] as? String == "visit.ring", let id = payload["ringId"] as? String else { return completion(nil) }
    completion(MeetCallKitIncomingCall(callId: id, displayName: payload["from"] as? String ?? "Clinician",
                                       handle: id, mediaType: "video", opaqueContext: payload["token"] as? String))
  }

  func resolveCancelledCall(payload: [AnyHashable: Any]) -> MeetCallKitCancelledCall? {
    guard payload["kind"] as? String == "visit.cancel", let id = payload["ringId"] as? String else { return nil }
    return MeetCallKitCancelledCall(callId: id, reason: "remote-ended")
  }

  func perform(action: MeetCallKitNativeAction, completion: @escaping (Bool) -> Void) {
    // action.type == "end", action.reason == "declined": call your reject endpoint with action.opaqueContext.
    completion(false)
  }
}
```

The Kotlin `MeetCallKitNativeAdapter` has the same shape: `resolveIncomingCall`, `resolveCancelledCall`,
`resolveAnsweredElsewhere` and `perform`.

**Apps using the scene life cycle:** have your app delegate adopt `MeetCallKitRuntimeHost`. A VoIP push that
wakes a terminated app connects no scene, so the module asks your app to start its React runtime without one.
JavaScript can then join the answered call.

---

## Audio-session handoff (iOS)

CallKit is the only component that activates the audio session. This package keeps it that way:

- The engine runs with **`useManualAudio = true`**. Its audio unit starts only when CallKit's
  `provider(_:didActivate:)` is forwarded to it, and stops on `didDeactivate`. Nothing else calls `setActive`.
- The category (`playAndRecord` / `voiceChat`, Bluetooth HFP/A2DP, AirPlay) is applied once per call, while the
  session is still inactive. It is also published as the engine's own configuration.
- Speaker is always `overrideOutputAudioPort(.speaker)`, never **`.defaultToSpeaker`**. That option belongs to
  the category, so choosing the earpiece later would need a category change, and a category change clears the
  route override. This is the "speaker flips back" bug.
- The live route is the source of truth after activation. Route changes from CallKit's button, accessories or
  the engine are adopted, never overwritten.

`didActivate` and `didDeactivate` are forwarded to exactly one engine. The first of these that is present wins:

1. a handoff you registered: `MeetCallKitAudio.register(myHandoff)` (implements `MeetCallKitAudioSessionHandoff`);
2. **NitroWebRTC**: `NitroWebRTCSPI.shared.notifyAudioSessionDidActivate/Deactivate` and
   `setAudioPlayoutAndRecordingEnabled`, used when `NitroWebRTCSPI` can be imported and Nitro's core is linked;
3. **any Chromium `RTCAudioSession`** found through the Objective-C runtime (react-native-webrtc / JitsiWebRTC,
   LiveKit, or Nitro's binary). The calls are `audioSessionDidActivate:`, `isAudioEnabled`,
   `lockForConfiguration` and `+[RTCAudioSessionConfiguration setWebRTCConfiguration:]`, and no symbol is
   linked. Set `rtcClassPrefix` if your WebRTC build prefixes its Objective-C classes;
4. no engine: CallKit still activates the session.

`callKit.getAudioEngine()` reports which one is in use.

If your app uses CocoaPods (including stable `react-native-nitro-modules@0.37.2` + `@scriptechn/react-native-nitro-webrtc` on Expo 58 / React Native 0.88.2+), `MeetCallKit.podspec` links cleanly with zero extra WebRTC Pod dependencies and path 3's runtime `RTCAudioSession` handoff works out of the box. You can optionally register `NitroWebRTCSPI` yourself when it is directly importable to keep Nitro's own `HybridAudioSession` bookkeeping in sync as well:

```swift
import MeetCallKit
import NitroWebRTCSPI

final class NitroHandoff: MeetCallKitAudioSessionHandoff {
  let engineName = "NitroWebRTCSPI"
  func prepareForCallKit(_ c: MeetCallKitAudioConfiguration) {}  // set Nitro's audio config manualAudioSession: true
  func audioSessionDidActivate(_ s: AVAudioSession) { NitroWebRTCSPI.shared.notifyAudioSessionDidActivate(s) }
  func audioSessionDidDeactivate(_ s: AVAudioSession) { NitroWebRTCSPI.shared.notifyAudioSessionDidDeactivate(s) }
  func setAudioEnabled(_ on: Bool) { NitroWebRTCSPI.shared.setAudioPlayoutAndRecordingEnabled(on) }
}
// application(_:didFinishLaunchingWithOptions:)
MeetCallKitAudio.register(NitroHandoff())
```

With NitroWebRTC, configure its audio session with `manualAudioSession: true`. Nitro forwards CallKit
activations to Chromium only in manual mode.

---

## Audio-session guardrails: read this before shipping

**No other library may activate `AVAudioSession` behind CallKit's back.** An active session cannot be activated
again. If something else leaves it active when a call starts, CallKit never calls `didActivate`, the engine's
audio unit never starts, and the call connects in **complete silence with no audio route**. Neither side hears
anything.

This happened in production (bug **B10**, about 4% of joined iOS calls):

- **`expo-audio`** called `setActive(true)` every time an interruption *ended*. iOS sends that notification to
  idle apps whenever another app's audio or call ends, so the session stayed active with nobody to deactivate it.
  Patch it to reactivate only when one of its own players or recorders was paused, or call
  `setIsAudioActiveAsync(false)` when idle. Re-check this after every `expo-audio` upgrade.
- **`react-native-video`** never deactivated the session after its last view unmounted. Deactivate it when the
  last view goes away, and release the session when a call starts.

Check any library that plays sound (ringtones, previews, media players, voice notes) the same way. The
`audio.interruption-ended` and `audio.activated` stages in `callKit.getDiagnostics(callId)` point to this
failure: a joined call with no `audio.activated` stage was blocked this way.

---

## Config plugin options

| Option | Type | Default | Effect |
|---|---|---|---|
| `enableVoipPush` | `boolean` | `false` | Flow B. iOS: PushKit, `voip` background mode, early bootstrap. Android: `USE_FULL_SCREEN_INTENT`. |
| `enableScreenBroadcast` | `boolean` | `false` | iOS broadcast upload extension target (needs `iosAppGroup`). Android: `FOREGROUND_SERVICE_MEDIA_PROJECTION` and react-native-webrtc's projection service, enabled through reflection. |
| `iosAppGroup` | `string` | none | App Group shared with the broadcast extension. |
| `iosScreenBroadcast` | `{ targetName?, displayName?, bundleIdentifier?, … }` | `MeetScreenBroadcast`, `<bundleId>.MeetScreenBroadcast` | Extension target overrides. |
| `channelName` | `string` | `"Incoming calls"` | Android incoming-call channel name. |
| `channels` | `{ incomingId?, incomingName?, ongoingId?, ongoingName? }` | `meet-callkit.*` | Android channel IDs and names. |
| `nativeAdapterClass` | `string \| { ios?, android? }` | built-in adapter | Your `MeetCallKitNativeAdapter`. |
| `iosSourceFiles` / `androidSourceFiles` | `string[]` | `[]` | Adapter sources copied into the native projects. |
| `iosSceneDelegateClass` | `string` | none | Scene delegate for scene-based apps. |
| `iosApsEnvironment` | `"development" \| "production"` | not changed | `aps-environment` entitlement. |
| `labels` | `CallKitLabels` | English | Every user-visible string (see below). |
| `fallbackDisplayName`, `handleType`, `ringingTimeoutSeconds`, `cancellationMemorySeconds`, `includesCallsInRecents`, `supportsVideo`, `maximumCallGroups`, `iconTemplateImageName`, `ringtoneSound`, `rtcClassPrefix`, `accentColor`, `notificationIcon`, `useDefaultPayloadAdapter` | | | Same as the runtime configuration. |

The `audio` background mode is always added. The plugin never removes a `voip` mode that another library declared.

## Runtime configuration and labels

```ts
callKit.configure({
  fallbackDisplayName: "Your clinician",
  handleType: "generic",
  ringingTimeoutSeconds: 40,
  answerLabel: "Join", declineLabel: "Not now", incomingVideoCallTitle: "Video visit",
  earpieceRouteName: "Phone", speakerRouteName: "Speaker",
});
```

The configuration is saved natively (UserDefaults on iOS, SharedPreferences on Android). A push that wakes a
killed app therefore uses the same labels as a running one. Android fixes a channel's name at creation: change
`incomingChannelId` to rename it.

## Diagnostics

`setDiagnosticsEnabled`, `getDiagnostics(callId)` and the `_system` scope give a bounded, sanitised timeline per
call: stages such as `voip-push`, `callkit.present`, `audio.activated` and `callkit.provider-reset`. The entries
never include payloads, handles, tokens or contact data. Use them to observe calls only. Nothing reads them to
deliver, retry or recover.

## License

MIT
