import AVFAudio
import Foundation

/**
 * Single owner of the in-call audio route.
 *
 * This package links **no** WebRTC framework. The media engine — NitroWebRTC
 * through `NitroWebRTCSPI`, or any Chromium `RTCAudioSession` found at runtime
 * (react-native-webrtc, LiveKit) — is reached only through
 * `MeetCallKitAudio.current` (see `AudioSessionHandoff.swift`).
 *
 * Division of responsibility:
 *
 * - CallKit owns *activation*. This type never calls `setActive`, and the
 *   engine runs with `useManualAudio = true`, so its audio unit starts only when
 *   CallKit's `didActivate` is forwarded to it, and stops on `didDeactivate`.
 * - This type owns the *category configuration*, and applies it exactly once per
 *   call, while the session is still inactive. Re-applying it on a live session
 *   is what made CallKit's speaker button flip back: `setCategory:mode:options:`
 *   discards any in-flight `overrideOutputAudioPort`, and Chromium's
 *   `RTCAudioSession` issues one on every `setConfiguration:`.
 * - After activation the route changes only through `overrideOutputAudioPort`
 *   and `setPreferredInput`, neither of which disturbs the category. The
 *   category therefore deliberately never contains `.defaultToSpeaker`: speaker
 *   is always an explicit override, so no route choice ever needs a category
 *   change mid-call.
 * - The live route is authoritative after activation. Route notifications from
 *   CallKit, accessories and WebRTC are adopted, never answered by re-applying
 *   stale state. That one-way flow keeps the app and CallKit UI in sync.
 *
 * ## Host-app guardrail: nothing else may own `AVAudioSession`
 *
 * A library that activates the shared session behind CallKit's back breaks every
 * later call: an *active* session cannot be activated again, so CallKit never
 * delivers `didActivate`, the engine's audio unit never starts, and the call
 * connects in total silence with no route. This was observed in production with
 * `expo-audio` (it called `setActive(true)` on every interruption `.ended`, which
 * iOS posts to an idle app whenever another app's audio ends) and with
 * `react-native-video` (it never deactivated after its last view unmounted).
 * Hosts must make sure such libraries do not activate the session while a call
 * may start, or deactivate it when idle. See README → "Audio-session guardrails".
 */
final class CallAudioSessionCoordinator: NSObject {
  static let shared = CallAudioSessionCoordinator()

  /// Guards every field below. Recursive because route work can re-enter through
  /// route-change notifications delivered on the thread that changed the route.
  private let lock = NSRecursiveLock()
  private let session = AVAudioSession.sharedInstance()

  private var active = false
  private var prepared = false
  private var desiredRoute: DesiredRoute = .automatic
  /// The route to restore when an external device disconnects. External routes
  /// are temporary; a deliberate speaker/earpiece choice survives them.
  private var preferredBuiltInRoute: DesiredRoute = .earpiece
  /// Monotonic per state change, so JavaScript can discard an out-of-order snapshot.
  private var revision: Int64 = 0

  private var handoff: MeetCallKitAudioSessionHandoff { MeetCallKitAudio.current }

  private override init() {
    super.init()

    // Manual audio, and our configuration published as the engine's own, so any
    // engine-initiated reconfigure produces the same category and options rather
    // than a competing one that would drop the current route.
    handoff.prepareForCallKit(.call)

    let center = NotificationCenter.default
    center.addObserver(
      self,
      selector: #selector(routeDidChange(_:)),
      name: AVAudioSession.routeChangeNotification,
      object: session
    )
    center.addObserver(
      self,
      selector: #selector(mediaServicesWereReset(_:)),
      name: AVAudioSession.mediaServicesWereResetNotification,
      object: session
    )
    center.addObserver(
      self,
      selector: #selector(interruption(_:)),
      name: AVAudioSession.interruptionNotification,
      object: session
    )
  }

  /// Engine in effect, for diagnostics.
  var engineName: String { handoff.engineName }

  // MARK: - Call lifecycle

  /**
   * Configure the session for a call CallKit has not activated yet.
   *
   * Exactly one call owns the session at a time, and the route is
   * resolved once, for the call that opens it. A second call presented while one
   * is already live inherits that route rather than re-resolving it, which is
   * what makes the route survive hold, unhold and call switching unchanged.
   */
  func prepare(for record: CallRecord) {
    lock.lock()
    defer { lock.unlock() }

    guard !prepared else { return }

    prepared = true
    preferredBuiltInRoute = record.isVideo ? .speaker : .earpiece
    desiredRoute = .automatic
    // System feedback is otherwise suppressed while a recording audio session
    // is active. This preference does not activate or reroute the session.
    try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
    applyConfiguration()
  }

  /// CallKit's `provider(_:didActivate:)`. Forwarded to the engine first —
  /// NitroWebRTC via `NitroWebRTCSPI.notifyAudioSessionDidActivate`, else
  /// Chromium's `RTCAudioSession.audioSessionDidActivate` — so its audio unit
  /// starts on the session CallKit just activated.
  func didActivate(_ audioSession: AVAudioSession) {
    lock.lock()
    handoff.audioSessionDidActivate(audioSession)
    active = true
    applyAudioUnitPolicy()
    // CallKit has just activated a session we configured while it was inactive,
    // and has already chosen where the call plays. The first activation of a
    // call adopts that choice; a later one — an unhold — finds a route already
    // decided and puts it back, which is what makes the route survive hold.
    if case .automatic = desiredRoute {
      adoptSystemRoute()
    } else {
      try? applyDesiredRoute()
    }
    lock.unlock()

    // A tone requested while the session was still inactive played silently.
    // Now that it is live, it gets its one retry.
    CallTonePlayer.shared.audioSessionDidActivate()

    emitState()
  }

  /// True only while the OUTGOING ringback is playing. Nothing else sets it.
  private var ringbackPlaying = false

  /**
   * The single writer of the engine's audio-unit permission
   * (`RTCAudioSession.isAudioEnabled` / `NitroWebRTCSPI.setAudioPlayoutAndRecordingEnabled`).
   *
   * WebRTC's voice-processing audio unit attenuates every other client sharing
   * the audio session — Apple documents this as intended — and the app's own
   * telemetry showed exactly that: on an outgoing call the tone starts, media
   * joins 117 ms later, and the tone becomes inaudible while its state stays
   * `ringback` for another eleven seconds. The tone was never being stopped; it
   * was being ducked.
   *
   * While an outgoing call is still ringing there is no remote audio to render
   * and no consumer for the microphone, so running that unit buys nothing and
   * costs the ringback. `isAudioEnabled` is permission for WebRTC to run its
   * unit — not session activation — so gating it leaves CallKit's ownership of
   * activation intact and changes no category, mode, option or route.
   *
   * ONLY the ringback gates this. An incoming call never plays one, and the hold
   * tone plays mid-call where the unit must keep running; both are unaffected.
   */
  private func applyAudioUnitPolicy() {
    handoff.setAudioEnabled(active && !ringbackPlaying)
  }

  /// Called by [CallTonePlayer] when the ringback starts or stops. Re-enabling
  /// happens the moment the tone stops, which the telemetry puts 1 ms after the
  /// remote peer appears — and the peer's own media join finishes 267 ms later,
  /// so the unit is running again well before there is anyone to hear us.
  func setRingbackPlaying(_ playing: Bool) {
    lock.lock()
    ringbackPlaying = playing
    applyAudioUnitPolicy()
    lock.unlock()
  }

  /// CallKit's `provider(_:didDeactivate:)`.
  func didDeactivate(_ audioSession: AVAudioSession) {
    lock.lock()
    // The audio unit is stopped BEFORE the engine is told the session went away.
    active = false
    applyAudioUnitPolicy()
    handoff.audioSessionDidDeactivate(audioSession)
    try? session.setAllowHapticsAndSystemSoundsDuringRecording(false)
    lock.unlock()

    emitState()
  }

  /// Releases the session only once no call is left to own it, so ending one of
  /// two concurrent calls cannot take the route away from the other.
  func releaseIfIdle() {
    guard CallRegistry.shared.live().isEmpty else { return }

    lock.lock()
    defer { lock.unlock() }

    prepared = false
    desiredRoute = .automatic
    preferredBuiltInRoute = .earpiece
    // The ringback latch must not survive the call it belonged to. Its only
    // writer is JavaScript, and JavaScript is exactly the thing that may not be
    // there any more — a media-services reset or a bundle reload with this
    // native singleton alive would otherwise carry `ringbackPlaying == true`
    // into the NEXT call and keep WebRTC's audio unit disabled: a call silent
    // in both directions, with nothing on screen saying why.
    ringbackPlaying = false
    applyAudioUnitPolicy()
    try? session.setAllowHapticsAndSystemSoundsDuringRecording(false)
  }

  // MARK: - JavaScript surface

  /**
   * Republishes the state after the registry moved the audio owner: a
   * session reaching `joined`, a hold or unhold, or a call ending. Nothing
   * about the route changed; the `callId` in the snapshot did, and JavaScript
   * gates its route control on it.
   */
  func publishOwnerChange() {
    emitState()
  }

  func state() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }

    return stateLocked()
  }

  /// The session as the system has it, for the `audio.at-join` stage. Observed
  /// only; `active` is whether CallKit has activated it for us.
  func diagnosticSummary() -> String {
    lock.lock()
    defer { lock.unlock() }

    let category = session.category.rawValue.replacingOccurrences(of: "AVAudioSessionCategory", with: "")
    let mode = session.mode.rawValue.replacingOccurrences(of: "AVAudioSessionMode", with: "")

    return "category=\(category) mode=\(mode) active=\(active) otherAudio=\(session.isOtherAudioPlaying) silenceHint=\(session.secondaryAudioShouldBeSilencedHint)"
  }

  /// Publishes the current snapshot to an observer that has just registered,
  /// without a new revision: nothing changed, the observer was only absent.
  func replayState() {
    CallEventRelay.shared.emit("onAudioSessionChanged", state())
  }

  /// Builds one coherent snapshot while `lock` is held. Reading the revision,
  /// route, and available endpoints under separate locks allowed two concurrent
  /// route callbacks to publish different states with the same revision.
  private func stateLocked() -> [String: Any] {
    guard active else {
      return ["active": false, "availableRoutes": [], "owner": "none", "revision": revision]
    }

    let available = availableRoutes()
    var result: [String: Any] = [
      "active": true,
      "availableRoutes": available,
      "owner": "callkit",
      "revision": revision,
    ]
    if let owner = CallRegistry.shared.audioOwner() { result["callId"] = owner.callId }
    if let currentOutput = session.currentRoute.outputs.first {
      result["currentRoute"] = logicalRoute(for: currentOutput, available: available)
    }
    return result
  }

  func requestRoute(_ routeId: String) throws {
    lock.lock()
    guard active && prepared else {
      lock.unlock()
      throw CallAudioSessionError.inactive
    }

    switch routeId {
    case "speaker":
      desiredRoute = .speaker
      preferredBuiltInRoute = .speaker
    case "earpiece":
      desiredRoute = .earpiece
      preferredBuiltInRoute = .earpiece
    default:
      guard session.availableInputs?.contains(where: { $0.uid == routeId }) == true else {
        lock.unlock()
        throw CallAudioSessionError.routeUnavailable
      }
      desiredRoute = .external(uid: routeId)
    }

    do {
      try applyDesiredRoute()
      lock.unlock()
    } catch {
      lock.unlock()
      throw error
    }

    emitState()
  }

  // MARK: - Route policy

  /// Takes the route iOS chose as the call's route.
  ///
  /// Among connected devices the choice is the system's, not the app's. iOS
  /// routes a call from things an app cannot see — the class of a Bluetooth
  /// device, how the call was answered, the user's call-audio-routing setting —
  /// while an app sees only "a Bluetooth input". This used to pick the first
  /// connected external input itself, which sent a call to a paired watch the
  /// same way it would to earbuds. The category and its options already say
  /// which devices are eligible; that is the extent of an app's say.
  ///
  /// The one decision that is the app's is between the two built-in routes: when
  /// iOS lands on the receiver, a video call — or a user who last chose the
  /// speaker — moves to the speaker. That override lasts only until the next
  /// route change, so a device iOS routes to afterwards still takes over.
  private func adoptSystemRoute() {
    if session.currentRoute.outputs.first?.portType == .builtInReceiver, preferredBuiltInRoute == .speaker {
      desiredRoute = .speaker
      try? applyDesiredRoute()
      return
    }

    adoptCurrentRouteAsDesire()
  }

  /// Writes the desired route to the session. Only overrides and preferred
  /// inputs are used here; the category is never touched while the call is live.
  private func applyDesiredRoute() throws {
    guard active else { return }

    let route = desiredRoute
    try handoff.withConfigurationLock {
      switch route {
      case .automatic:
        // No route has been decided yet, so there is nothing to put back: the
        // route is whatever iOS chose.
        break
      case .speaker:
        // Never `.defaultToSpeaker`: speaker is always an explicit override.
        try session.overrideOutputAudioPort(.speaker)
      case .earpiece:
        try session.overrideOutputAudioPort(.none)
        if let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
          try session.setPreferredInput(builtInMic)
        }
      case .external(let uid):
        guard let input = session.availableInputs?.first(where: { $0.uid == uid }) else {
          throw CallAudioSessionError.routeUnavailable
        }
        try session.overrideOutputAudioPort(.none)
        try session.setPreferredInput(input)
      }
    }
  }

  /// Adopts the live route as the user's choice, regardless of which native
  /// surface or audio client initiated the change.
  private func adoptCurrentRouteAsDesire() {
    guard let output = session.currentRoute.outputs.first else { return }

    switch output.portType {
    case .builtInSpeaker:
      desiredRoute = .speaker
      preferredBuiltInRoute = .speaker
    case .builtInReceiver:
      desiredRoute = .earpiece
      preferredBuiltInRoute = .earpiece
    default:
      if let input = session.availableInputs?.first(where: { $0.portName == output.portName })
        ?? session.availableInputs?.first(where: { isExternal($0.portType) }) {
        desiredRoute = .external(uid: input.uid)
      }
    }
  }

  // MARK: - Configuration

  private func applyConfiguration() {
    // Manual audio again (a media-services reset or an engine re-init may have
    // cleared it), then the call category, through the engine when it has a
    // configuration entry point.
    handoff.prepareForCallKit(.call)
    handoff.applyConfiguration(.call)
  }

  // MARK: - Route reporting

  private static var earpieceName: String {
    MeetCallKitConfiguration.shared.label("earpieceRouteName", default: "Earpiece")
  }

  private static var speakerName: String {
    MeetCallKitConfiguration.shared.label("speakerRouteName", default: "Speaker")
  }

  private func availableRoutes() -> [[String: String]] {
    var routes: [[String: String]] = [
      ["id": "earpiece", "kind": "earpiece", "name": Self.earpieceName],
      ["id": "speaker", "kind": "speaker", "name": Self.speakerName],
    ]
    for input in session.availableInputs ?? [] where input.portType != .builtInMic {
      routes.append([
        "id": input.uid,
        "kind": routeKind(input.portType),
        "name": input.portName,
      ])
    }
    return routes
  }

  private func logicalRoute(
    for output: AVAudioSessionPortDescription,
    available: [[String: String]]
  ) -> [String: String] {
    let kind = routeKind(output.portType)
    switch kind {
    case "speaker": return ["id": "speaker", "kind": kind, "name": Self.speakerName]
    case "earpiece": return ["id": "earpiece", "kind": kind, "name": Self.earpieceName]
    default:
      // AVAudioSession exposes selectable endpoints as inputs but reports the
      // active endpoint as an output. Their UIDs are not the same namespace for
      // Bluetooth/wired routes, so expose the input's stable selection ID to JS
      // and use the output only to determine which logical route won.
      if let route = available.first(where: { $0["name"] == output.portName })
        ?? available.first(where: { route in
          route["kind"] == kind && route["id"] != "speaker" && route["id"] != "earpiece"
        }) {
        return route
      }
      return ["id": output.uid, "kind": kind, "name": output.portName]
    }
  }

  private func routeKind(_ port: AVAudioSession.Port) -> String {
    switch port {
    case .builtInReceiver, .builtInMic: return "earpiece"
    case .builtInSpeaker: return "speaker"
    case .bluetoothA2DP, .bluetoothHFP, .bluetoothLE: return "bluetooth"
    case .headphones, .headsetMic, .usbAudio, .lineIn, .lineOut: return "wired-headset"
    case .airPlay, .carAudio: return "streaming"
    default: return "unknown"
    }
  }

  private func isExternal(_ port: AVAudioSession.Port) -> Bool {
    port != .builtInSpeaker && port != .builtInReceiver && port != .builtInMic
  }

  private func emitState() {
    lock.lock()
    revision += 1
    let snapshot = stateLocked()
    lock.unlock()

    CallEventRelay.shared.emit("onAudioSessionChanged", snapshot)
  }
}

// MARK: - AVAudioSession notifications

extension CallAudioSessionCoordinator {
  /// The single place route ownership is reconciled. Observed straight from
  /// `AVAudioSession`, so it works with any engine, or none.
  @objc fileprivate func routeDidChange(_ notification: Notification) {
    let rawReason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
    let reason = rawReason.flatMap(AVAudioSession.RouteChangeReason.init(rawValue:))

    lock.lock()

    if active && prepared {
      if reason == .oldDeviceUnavailable {
        // The selected device disconnected and iOS has already moved the call,
        // to another connected device if there is one. Adopt that the way the
        // start does, including the last built-in choice when it fell back to
        // the receiver.
        adoptSystemRoute()
      } else {
        // The live AVAudioSession route is authoritative for changes initiated
        // by CallKit, the route picker, the engine, or a newly connected
        // accessory. Re-applying an older preference here is the feedback loop
        // that makes CallKit's speaker selection visibly switch and then revert.
        adoptCurrentRouteAsDesire()
      }
    }

    lock.unlock()
    emitState()
  }

  /// After a media-services reset the session has no configuration at all and
  /// must be rebuilt from scratch before the route can be re-applied.
  @objc fileprivate func mediaServicesWereReset(_ notification: Notification) {
    CallDiagnostics.shared.recordForLiveCalls(stage: "audio.media-services-reset")

    lock.lock()
    guard prepared else {
      lock.unlock()
      return
    }
    applyConfiguration()
    try? applyDesiredRoute()
    lock.unlock()

    emitState()
  }

  /// Observed only: interruptions stay with CallKit (hold) and the engine. The
  /// stages exist so a call that went silent can be told apart from one the
  /// system interrupted — and so an idle `interruption-ended` followed by a
  /// silent call points at another library re-activating the session.
  @objc fileprivate func interruption(_ notification: Notification) {
    let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
    switch rawType.flatMap(AVAudioSession.InterruptionType.init(rawValue:)) {
    case .began:
      CallDiagnostics.shared.recordForLiveCalls(stage: "audio.interruption-began")
    case .ended:
      let rawOptions = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
      let resume = AVAudioSession.InterruptionOptions(rawValue: rawOptions).contains(.shouldResume)
      CallDiagnostics.shared.recordForLiveCalls(stage: "audio.interruption-ended", reason: resume ? "resume" : "no-resume")
    default:
      break
    }
  }
}

private enum DesiredRoute: Equatable {
  case automatic
  case speaker
  case earpiece
  case external(uid: String)
}

enum CallAudioSessionError: Error {
  case inactive
  case routeUnavailable
}
