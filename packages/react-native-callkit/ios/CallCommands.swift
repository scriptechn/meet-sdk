import Foundation

/**
 * The command surface of the call capability, shared by JavaScript, PushKit and
 * the app's native adapter.
 *
 * Four rules hold for everything in this file, and each of them replaces a class
 * of bug rather than a single defect:
 *
 * 1. Every command is keyed by `callId` and idempotent, and returns the current
 *    snapshot. Re-issuing one is a no-op, never an error.
 * 2. Single-flight is **per `callId`**, so a command for call B is never
 *    blocked by, queued behind, or rejected because of call A.
 * 3. `end` is total. It succeeds with no record, when already ended, and while
 *    the call is still being established. Teardown cannot be skipped.
 * 4. Cleanup is unconditional and happens at exactly one place: the transition
 *    that makes a record `ended`. Timers, CallKit state and single-flight
 *    entries are all released there, for that `callId` only.
 */
final class CallCommands {
  static let shared = CallCommands()

  private let queue = DispatchQueue(label: "meet.callkit.commands")
  private var inFlight: [String: (token: UUID, barrier: Task<Void, Never>)] = [:]
  private var ringingTimers: [String: DispatchWorkItem] = [:]

  private init() {}

  /// Installed once, from the module's `OnCreate`.
  func start() {
    CallRegistry.shared.addListener { [weak self] transition in
      self?.onTransition(transition)
    }
  }

  // MARK: - Creation

  /**
   * Presents an incoming call. A VoIP push and a socket event both land here,
   * and a second arrival for one `callId` is a no-op returning the existing
   * snapshot.
   */
  func reportIncoming(_ descriptor: [String: Any]) async throws -> CommandOutcome {
    try await present(descriptor, direction: "incoming", phase: .ringing)
  }

  func startOutgoing(_ descriptor: [String: Any]) async throws -> CommandOutcome {
    try await present(descriptor, direction: "outgoing", phase: .dialing)
  }

  /**
   * Joins a call the server has already confirmed. One idempotent command covers
   * all three cases so no caller has to branch — branching here is what produced
   * a duplicate system call for an already-ringing join.
   */
  func join(_ descriptor: [String: Any]) async throws -> CommandOutcome {
    let callId = try Self.requireCallId(descriptor)

    guard let existing = CallRegistry.shared.record(callId), !existing.system.isTerminal else {
      // Nobody is being rung, so there is nothing to time out: the person may stay on the
      // pre-join screen for as long as they like.
      return try await present(descriptor, direction: "outgoing", phase: .dialing, timesOut: false)
    }

    if existing.system == .ringing, existing.isIncoming {
      return await answer(callId) ?? CommandOutcome(snapshot: existing, changed: false)
    }

    // Already presented or already accepted: nothing to do.
    return CommandOutcome(snapshot: existing, changed: false)
  }

  private func present(
    _ descriptor: [String: Any],
    direction: String,
    phase: SystemPhase,
    timesOut: Bool = true
  ) async throws -> CommandOutcome {
    let callId = try Self.requireCallId(descriptor)

    return try await withCall(callId) {
      // B8: the server already ended this call — its cancellation outran the
      // invite. Record it, but straight to `ended`, so it is observable to
      // JavaScript and never rings.
      if direction == "incoming", let cancelledReason = CancelledCallLedger.shared.reason(for: callId) {
        let created = try CallRegistry.shared.create(descriptor, direction: direction, system: .reported)
        guard created.changed else { return created }
        CallDiagnostics.shared.record(callId, stage: "present", reason: "suppressed: cancelled before presentation")
        return CallRegistry.shared.setSystem(callId, .ended, reason: cancelledReason) ?? created
      }

      let created = try CallRegistry.shared.create(descriptor, direction: direction, system: phase)
      guard created.changed else { return created }

      let startedAt = Date()

      do {
        if direction == "incoming" {
          try await CallKitCoordinator.shared.reportIncoming(created.snapshot)
        } else {
          try await CallKitCoordinator.shared.startOutgoing(created.snapshot)
        }
      } catch {
        CallDiagnostics.shared.record(callId, stage: "callkit.present", reason: "refused: \(CallDiagnostics.describe(error)) after \(Int(Date().timeIntervalSince(startedAt) * 1000))ms")
        CallDiagnostics.shared.record(callId, stage: "callkit.system-calls", reason: CallKitCoordinator.shared.systemCallsSummary())
        return CallRegistry.shared.setSystem(callId, .ended, reason: "failed") ?? created
      }

      // How long CallKit took to admit the call. The production refusals took
      // 10.675 s both times, a system timeout no app-side stage explained.
      CallDiagnostics.shared.record(callId, stage: "callkit.present", reason: "ok \(Int(Date().timeIntervalSince(startedAt) * 1000))ms")

      // The call can end while it is being presented, and its cleanup would
      // then have run before CallKit knew the call existed. Ending a call that
      // is still being established must never be skipped.
      guard let presented = CallRegistry.shared.record(callId), !presented.system.isTerminal else {
        let terminal = CallRegistry.shared.record(callId) ?? created.snapshot
        CallKitCoordinator.shared.reportEnded(terminal)
        return CommandOutcome(snapshot: terminal, changed: true)
      }

      if timesOut { self.armRingingTimer(callId) }
      return CommandOutcome(snapshot: presented, changed: true)
    }
  }

  // MARK: - Answer

  /// Answers a ringing call on behalf of the app: the join button, or a push action.
  func answer(_ callId: String) async -> CommandOutcome? {
    try? await withCall(callId) {
      guard let record = CallRegistry.shared.record(callId) else { return nil }
      guard record.system == .ringing else { return CommandOutcome(snapshot: record, changed: false) }

      do {
        try await CallKitCoordinator.shared.answer(record)
      } catch {
        CallDiagnostics.shared.record(callId, stage: "callkit.answer", reason: "refused: \(CallDiagnostics.describe(error))")
        return CallRegistry.shared.setSystem(callId, .ended, reason: "failed")
      }

      return CallRegistry.shared.setSystem(callId, .accepted)
    }
  }

  // MARK: - Termination

  /**
   * Total termination. Writing the registry is the commit point; everything else
   * — CallKit, timers, single-flight entries — is released by the cleanup that
   * transition triggers.
   */
  @discardableResult
  func end(_ callId: String, reason: String) -> CommandOutcome? {
    CallRegistry.shared.setSystem(callId, .ended, reason: reason)
  }

  /**
   * The server says this call is over before this device answered it — a caller
   * cancel (`EndCall` / `CancelCall`) delivered by socket or push. Unlike `end`
   * it also tombstones the call id, so an invite that arrives *after* its own
   * cancellation is never presented, and it ends a call CallKit is ringing from
   * a VoIP push whose record does not exist yet.
   */
  @discardableResult
  func endIncoming(_ callId: String, reason: String) -> CommandOutcome? {
    CancelledCallLedger.shared.record(callId, reason: reason)
    CallKitCoordinator.shared.endProvisionalCallIfReported(callId: callId, reason: reason)
    return CallRegistry.shared.setSystem(callId, .ended, reason: reason)
  }

  /**
   * The user answered this call on another of their devices. Ends it here only
   * while it is still unanswered on this device: the call itself goes on, so a
   * device that has accepted it — it may be in the same call — is left alone.
   * Ordered behind the call's other commands, so it cannot interleave with a
   * local answer.
   */
  func endIfUnanswered(_ callId: String, reason: String) async -> CommandOutcome? {
    try? await withCall(callId) {
      guard let record = CallRegistry.shared.record(callId) else { return nil }
      guard record.system == .reported || record.system == .ringing else {
        return CommandOutcome(snapshot: record, changed: false)
      }

      return CallRegistry.shared.setSystem(callId, .ended, reason: reason)
    }
  }

  // MARK: - Session, media flags and display

  /**
   * The session layer's only write. `joined` is the single edge that promotes
   * the system call to connected — neither this module nor the registry ever
   * reports a call connected on the session layer's behalf.
   */
  func setSession(_ callId: String, _ phase: SessionPhase) async -> CommandOutcome? {
    try? await withCall(callId) {
      guard let record = CallRegistry.shared.record(callId) else { return nil }
      guard !record.system.isTerminal else { return CommandOutcome(snapshot: record, changed: false) }

      if phase == .joined, record.system != .accepted {
        // An answered incoming call is already connected in CallKit. An outgoing
        // or joined call becomes connected here, and only here.
        CallKitCoordinator.shared.reportConnected(record)
        CallRegistry.shared.setSystem(callId, .accepted)
      }

      if phase == .joined {
        // Observed only: for a joined call that never sees `audio.activated`,
        // what held audio at the join tells the possible causes apart.
        CallDiagnostics.shared.record(
          callId,
          stage: "audio.at-join",
          reason: "\(CallAudioSessionCoordinator.shared.diagnosticSummary()) calls=\(CallKitCoordinator.shared.systemCallsSummary())"
        )
      }

      return CallRegistry.shared.setSession(callId, phase)
    }
  }

  func setHeld(_ callId: String, _ held: Bool) async -> CommandOutcome? {
    try? await withCall(callId) {
      guard let record = CallRegistry.shared.record(callId) else { return nil }
      guard !record.system.isTerminal, record.isHeld != held else {
        return CommandOutcome(snapshot: record, changed: false)
      }

      do {
        try await CallKitCoordinator.shared.setHeld(record, held: held)
      } catch {
        CallDiagnostics.shared.record(callId, stage: "callkit.set-held", reason: "refused: \(CallDiagnostics.describe(error))")
        return CommandOutcome(snapshot: record, changed: false)
      }

      return CallRegistry.shared.setHeld(callId, held)
    }
  }

  func setMuted(_ callId: String, _ muted: Bool) async -> CommandOutcome? {
    try? await withCall(callId) {
      guard let record = CallRegistry.shared.record(callId) else { return nil }
      guard !record.system.isTerminal, record.isMuted != muted else {
        return CommandOutcome(snapshot: record, changed: false)
      }

      do {
        try await CallKitCoordinator.shared.setMuted(record, muted: muted)
      } catch {
        CallDiagnostics.shared.record(callId, stage: "callkit.set-muted", reason: "refused: \(CallDiagnostics.describe(error))")
        return CommandOutcome(snapshot: record, changed: false)
      }

      return CallRegistry.shared.setMuted(callId, muted)
    }
  }

  @discardableResult
  func setDisplay(_ callId: String, displayName: String, handle: String?) -> CommandOutcome? {
    CallRegistry.shared.setDisplay(callId, displayName: displayName, handle: handle)
  }

  // MARK: - Operating-system callbacks

  /// CallKit committed an answer the user made on a system surface.
  func onSystemAnswer(_ callId: String) {
    CallRegistry.shared.setSystem(callId, .accepted)
  }

  func onSystemEnd(_ callId: String, reason: String) {
    CallRegistry.shared.setSystem(callId, .ended, reason: reason)
    Task { await self.notifyAdapter(callId, reason: reason) }
  }

  func onSystemHold(_ callId: String, held: Bool) {
    CallRegistry.shared.setHeld(callId, held)
  }

  func onSystemMute(_ callId: String, muted: Bool) {
    CallRegistry.shared.setMuted(callId, muted)
  }

  // MARK: - Transition fan-out and cleanup

  /// The one place a transition leaves the registry, and the one place a
  /// terminal record releases its resources.
  private func onTransition(_ transition: CallTransition) {
    CallEventRelay.shared.emit("onCallTransition", transition.dictionary())

    let record = transition.snapshot
    switch record.system {
    case .ended:
      cleanup(record)
    case .accepted, .dialing:
      cancelRingingTimer(record.callId)
    case .reported, .ringing:
      break
    }

    // The audio owner is a registry fact — the joined, unheld call — and
    // it moves on exactly these edges. The session coordinator publishes only
    // on route events, so a call used to become the owner silently: nothing
    // told JavaScript which call may steer the route until an accessory or
    // WebRTC route change happened to fire. On a video call every route event
    // came before the join, so the dialing call's route control stayed inert
    // until the callee answered.
    switch transition.kind {
    case "session", "held", "system":
      CallAudioSessionCoordinator.shared.publishOwnerChange()
    default:
      break
    }
  }

  private func cleanup(_ record: CallRecord) {
    cancelRingingTimer(record.callId)
    queue.sync { inFlight.removeValue(forKey: record.callId) }
    CallKitCoordinator.shared.reportEnded(record)
  }

  private func armRingingTimer(_ callId: String) {
    let timer = DispatchWorkItem { [weak self] in
      self?.end(callId, reason: "unanswered")
    }
    queue.sync {
      ringingTimers.removeValue(forKey: callId)?.cancel()
      ringingTimers[callId] = timer
    }
    DispatchQueue.global().asyncAfter(
      deadline: .now() + MeetCallKitConfiguration.shared.ringingTimeout,
      execute: timer
    )
  }

  private func cancelRingingTimer(_ callId: String) {
    queue.sync { ringingTimers.removeValue(forKey: callId) }?.cancel()
  }

  /**
   * Lets the app perform its authenticated server-side rejection while
   * JavaScript is not running, so the caller stops ringing immediately instead
   * of waiting out the ringing timeout. When JavaScript *is* running it owns that
   * message, and this is skipped.
   */
  private func notifyAdapter(_ callId: String, reason: String) async {
    guard ["declined", "local-ended", "unanswered"].contains(reason) else { return }
    guard !CallEventRelay.shared.hasSubscribers() else { return }
    guard let record = CallRegistry.shared.record(callId) else { return }
    guard let adapter = MeetCallKitNativeAdapterResolver.makeAdapter() else { return }

    let handled = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
      adapter.perform(
        action: MeetCallKitNativeAction(
          callId: callId,
          direction: record.direction,
          type: "end",
          reason: reason,
          opaqueContext: record.opaqueContext
        )
      ) { succeeded in
        continuation.resume(returning: succeeded)
      }
    }
    CallDiagnostics.shared.record(callId, stage: "adapter.end", reason: handled ? "ok" : "unhandled")
  }

  // MARK: - Single flight

  /**
   * Per-`callId` single flight, as a chain of tasks.
   *
   * Each call has its own chain, so a command for call B is never blocked by,
   * queued behind, or rejected because of call A. The entry is released in a
   * `defer` — and only when it is still the newest link, so a command already
   * waiting behind this one is never dropped.
   */
  private func withCall<T>(_ callId: String, _ operation: @escaping () async throws -> T) async throws -> T {
    let token = UUID()
    let work: Task<T, Error> = queue.sync {
      let previous = inFlight[callId]?.barrier
      let work = Task<T, Error> {
        await previous?.value
        return try await operation()
      }
      inFlight[callId] = (token, Task { _ = await work.result })
      return work
    }

    defer {
      queue.sync {
        if inFlight[callId]?.token == token { inFlight.removeValue(forKey: callId) }
      }
    }
    return try await work.value
  }

  private static func requireCallId(_ descriptor: [String: Any]) throws -> String {
    guard let callId = (descriptor["callId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !callId.isEmpty else {
      throw CallDescriptorError.invalid("callId is required.")
    }
    return callId
  }
}
