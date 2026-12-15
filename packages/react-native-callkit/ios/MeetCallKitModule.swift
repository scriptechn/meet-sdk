import AudioToolbox
import ExpoModulesCore

private let eventNames = [
  "onCallTransition",
  "onAudioSessionChanged",
  "onVoipTokenChanged",
]

public class MeetCallKitModule: Module {
  private let registry = CallRegistry.shared
  private let commands = CallCommands.shared

  public func definition() -> ModuleDefinition {
    Name("MeetCallKit")

    Events(eventNames)

    Function("getCapabilities") {
      [
        "supportsSystemCallUi": true,
        "supportsPushToken": VoipPushCoordinator.isEnabled,
        "supportsAudioRouteSelection": true,
        "supportsHolding": true,
        "supportsMute": true,
      ]
    }

    // MARK: - Reads

    // MARK: - Configuration

    /// Persists host overrides (labels, handle type, ringing timeout, …) so a
    /// VoIP push that wakes a terminated app uses them too.
    Function("configure") { (options: [String: Any]) in
      MeetCallKitConfiguration.shared.apply(overrides: options.mapValues { $0 as Any? })
      CallKitCoordinator.shared.applyConfiguration()
      VoipPushCoordinator.shared.start()
    }
    Function("getConfiguration") { MeetCallKitConfiguration.shared.snapshot() }
    Function("getAudioEngine") { CallAudioSessionCoordinator.shared.engineName }
    /// The CallKit UUID derived from `callId` (SHA-256, UUIDv5-shaped). Pure; the
    /// JS `deriveSystemCallUUID` computes the same value.
    Function("getSystemCallUUID") { (callId: String) in CallRegistry.systemId(for: callId).uuidString }

    Function("getCalls") { self.registry.all().map { $0.dictionary() } }
    Function("getCall") { (callId: String) in self.registry.record(callId)?.dictionary() }
    Function("drainTransitions") { (sinceSeq: Int64) in self.registry.drain(since: sinceSeq) }
    Function("getAudioSessionState") { CallKitCoordinator.shared.audioSessionState() }
    Function("isCaptureBlockedBySystemCall") { CallKitCoordinator.shared.hasLiveSystemCall() }

    #if DEBUG
    // Exercises the CallKit rebuild on a device, from the JS console:
    // `globalThis.expo.modules.MeetCallKit.debugInvalidateCallKitProvider()`.
    Function("debugInvalidateCallKitProvider") { CallKitCoordinator.shared.debugInvalidateProvider() }
    #endif

    // MARK: - Commands

    AsyncFunction("reportIncomingCall") { (descriptor: [String: Any]) async throws -> [String: Any] in
      try await self.commands.reportIncoming(descriptor).dictionary()
    }
    AsyncFunction("startOutgoingCall") { (descriptor: [String: Any]) async throws -> [String: Any] in
      try await self.commands.startOutgoing(descriptor).dictionary()
    }
    AsyncFunction("joinCall") { (descriptor: [String: Any]) async throws -> [String: Any] in
      try await self.commands.join(descriptor).dictionary()
    }
    AsyncFunction("end") { (callId: String, reason: String) -> [String: Any] in
      commandResult(self.commands.end(callId, reason: reason))
    }
    /// B8: the server ended a call before this device answered (`EndCall` /
    /// `CancelCall` over the socket). Ends it and tombstones its id, so a late
    /// invite for it never rings.
    AsyncFunction("endIncomingCall") { (callId: String, reason: String) -> [String: Any] in
      commandResult(self.commands.endIncoming(callId, reason: reason))
    }
    AsyncFunction("setSessionPhase") { (callId: String, phase: String) async throws -> [String: Any] in
      guard let session = SessionPhase(rawValue: phase) else {
        throw CallDescriptorError.invalid("Unknown session phase: \(phase)")
      }
      return commandResult(await self.commands.setSession(callId, session))
    }
    AsyncFunction("setMuted") { (callId: String, muted: Bool) async -> [String: Any] in
      commandResult(await self.commands.setMuted(callId, muted))
    }
    AsyncFunction("setHeld") { (callId: String, held: Bool) async -> [String: Any] in
      commandResult(await self.commands.setHeld(callId, held))
    }
    AsyncFunction("updateDisplay") { (update: [String: Any]) throws -> [String: Any] in
      guard let callId = update["callId"] as? String, let displayName = update["displayName"] as? String else {
        throw CallDescriptorError.invalid("callId and displayName are required.")
      }
      let outcome = self.commands.setDisplay(callId, displayName: displayName, handle: update["handle"] as? String)
      if let record = outcome?.snapshot, outcome?.changed == true {
        CallKitCoordinator.shared.updateDisplay(record)
      }
      return commandResult(outcome)
    }
    AsyncFunction("requestAudioRoute") { (callId: String, routeId: String) throws -> [String: Any] in
      try CallKitCoordinator.shared.requestAudioRoute(callId, routeId)
      return CallKitCoordinator.shared.audioSessionState()
    }

    // MARK: - Platform surfaces

    Function("getVoipToken") { () -> String? in
      VoipPushCoordinator.shared.start()
      return VoipPushCoordinator.shared.token()
    }

    /// The call tones — hold and outgoing ringback. JS decides *which* one
    /// should be playing; the session decides how it sounds and where it comes out.
    Function("setCallTone") { (tone: String?) in
      CallTonePlayer.shared.setTone(tone)
    }

    /// The one-shot tone that marks a call ending.
    Function("playCallEndTone") { CallTonePlayer.shared.playEndTone() }

    /// The one-shot cue for a member leaving while the call goes on.
    Function("playCallPeerLeftTone") { CallTonePlayer.shared.playPeerLeftTone() }

    /// Short click for an in-call control. `AudioServices` plays system sounds on
    /// their own path, so this neither activates nor reconfigures the call's
    /// `AVAudioSession`.
    Function("playCallFeedback") {
      // 1104 is the system "tock" used for keyboard and control feedback.
      AudioServicesPlaySystemSound(1104)
    }

    /** Whether this build ships a broadcast upload extension to share with. */
    Function("isScreenSharingSupported") {
      Bundle.main.object(forInfoDictionaryKey: "RTCScreenSharingExtension") != nil
    }

    /**
     * Opens the system broadcast picker so the user can start this app's
     * screen-broadcast extension. Screen capture itself belongs to
     * react-native-webrtc's `getDisplayMedia()`; this only starts the ReplayKit
     * broadcast that feeds it.
     */
    AsyncFunction("presentScreenBroadcastPicker") { () async -> Bool in
      await ScreenBroadcastPicker.presentAndWaitForBroadcast()
    }

    /// The system audio route sheet. See `AudioRoutePicker` for why the app's
    /// own list cannot reach the receiver while a Bluetooth device is connected.
    AsyncFunction("presentAudioRoutePicker") { () async -> Bool in
      await AudioRoutePicker.shared.present()
    }


    // iOS CallKit has no separate full-screen-intent grant, presents calls
    // without any notification permission, and has no battery optimisation
    // that defers a VoIP push.
    Function("isFullScreenIntentAllowed") { true }
    AsyncFunction("openFullScreenIntentSettings") { true }
    Function("canPostCallNotifications") { true }
    AsyncFunction("openCallNotificationSettings") { true }
    Function("isIgnoringBatteryOptimizations") { true }

    // MARK: - Diagnostics

    Function("setDiagnosticsEnabled") { (enabled: Bool) in CallDiagnostics.shared.setEnabled(enabled) }
    Function("isDiagnosticsEnabled") { CallDiagnostics.shared.isEnabled() }
    Function("getDiagnostics") { (callId: String) in CallDiagnostics.shared.timeline(callId) }

    // MARK: - Lifecycle

    OnCreate {
      CallEventRelay.shared.attach(self)
      CallCommands.shared.start()
      VoipPushCoordinator.shared.start()
    }
    OnDestroy { CallEventRelay.shared.detach(self) }

    OnStartObserving("onCallTransition") { CallEventRelay.shared.startObserving("onCallTransition") }
    OnStopObserving("onCallTransition") { CallEventRelay.shared.stopObserving("onCallTransition") }
    OnStartObserving("onAudioSessionChanged") {
      CallEventRelay.shared.startObserving("onAudioSessionChanged")
      // Expo registers an observer asynchronously, after `addListener` has
      // returned to JavaScript, and the relay drops what nobody observes. A
      // snapshot published in between — CallKit activating the session as the
      // call screen mounts — was lost, and JavaScript kept an inactive snapshot
      // with no routes, so the route control stayed hidden for the rest of the
      // call. Audio state is a snapshot, not a log: the newest one is
      // all a new observer needs, so it is handed over here. It carries the
      // current revision, so an observer that already has it discards it.
      CallAudioSessionCoordinator.shared.replayState()
    }
    OnStopObserving("onAudioSessionChanged") { CallEventRelay.shared.stopObserving("onAudioSessionChanged") }
    OnStartObserving("onVoipTokenChanged") { CallEventRelay.shared.startObserving("onVoipTokenChanged") }
    OnStopObserving("onVoipTokenChanged") { CallEventRelay.shared.stopObserving("onVoipTokenChanged") }
  }
}
