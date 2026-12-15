import AVFAudio
import CallKit
import Foundation
import UIKit

/**
 * Owns the CallKit provider and its system actions, for any number of
 * concurrent calls.
 *
 * It deliberately never activates, deactivates or resets `AVAudioSession`:
 * CallKit is the audio-session authority while a managed call exists, and
 * `CallAudioSessionCoordinator` owns everything else about the route.
 *
 * There is no bookkeeping here for "did the app or the system start this
 * action". Every provider callback writes the registry, and every registry
 * write is idempotent, so an app-requested transaction and the delegate
 * callback it produces converge on the same state instead of racing.
 *
 * The CallKit objects are replaced together, because `providerDidReset` means
 * the connection to `callservicesd` was lost and every existing provider,
 * controller and observer is dead from then on .
 */
final class CallKitCoordinator: NSObject {
  static let shared = CallKitCoordinator()

  /// The CallKit objects of one connection to `callservicesd`.
  private struct Stack {
    let provider: CXProvider
    let controller: CXCallController
    let observer: CXCallObserver
  }

  /// Guards `stack` and `provisionallyReported`. Only the main queue replaces
  /// the stack.
  private let lock = NSLock()
  private var stack: Stack
  /// System calls reported straight from a VoIP push, before their payload resolved.
  private var provisionallyReported = Set<UUID>()

  private var provider: CXProvider { lock.withLock { stack.provider } }

  private override init() {
    stack = Self.makeStack()
    super.init()
    stack.provider.setDelegate(self, queue: nil)
  }

  private static func makeStack() -> Stack {
    Stack(
      provider: CXProvider(configuration: makeProviderConfiguration()),
      controller: CXCallController(),
      observer: CXCallObserver()
    )
  }

  /// Built from `MeetCallKitConfiguration`, so nothing about how the call is
  /// presented — handle type, recents, icon, ringtone — is hardcoded here.
  private static func makeProviderConfiguration() -> CXProviderConfiguration {
    let settings = MeetCallKitConfiguration.shared
    let configuration = CXProviderConfiguration()
    configuration.supportsVideo = settings.supportsVideo
    // Each managed call is its own group: several calls may be presented at
    // once, but CallKit must never merge them into a conference.
    configuration.maximumCallsPerCallGroup = 1
    // How many calls this app can hold at once. CallKit's default is 2, which is
    // a limit of this configuration, not of the system: with it, a third call
    // that rings while the user is in two can be refused (`maximumCallGroups-
    // Reached`), end `failed` here, and leave its caller ringing until the
    // server's backstop. CallKit has no documented system limit beyond this
    // value; its call UI offers "End & Accept" rather than "Hold & Accept" for a
    // third call (Apple DTS, developer.apple.com/forums/thread/805255), and the
    // swap path holds every other call before resuming one.
    configuration.maximumCallGroups = settings.maximumCallGroups
    configuration.supportedHandleTypes = [settings.handleType]
    configuration.includesCallsInRecents = settings.includesCallsInRecents
    if let iconName = settings.iconTemplateImageName, let icon = UIImage(named: iconName) {
      configuration.iconTemplateImageData = icon.pngData()
    }
    if let ringtone = settings.ringtoneSound {
      configuration.ringtoneSound = ringtone
    }
    return configuration
  }

  /// Re-applies the provider configuration after JavaScript `configure()`.
  /// `CXProvider.configuration` is settable on a live provider, so no rebuild —
  /// and no loss of the calls it tracks — is needed.
  func applyConfiguration() {
    let configuration = Self.makeProviderConfiguration()
    DispatchQueue.main.async { self.provider.configuration = configuration }
  }

  // MARK: - Presentation

  /**
   * Reports an incoming call to CallKit **synchronously**, on the caller's
   * thread.
   *
   * PushKit terminates the process if a VoIP push's completion handler runs
   * before `reportNewIncomingCall`. Our previous path resolved the payload and
   * reported from a `Task`, so the report ran on a cooperative executor while
   * the main queue was already inside `_terminateAppIfThereAreUnhandledVoIPPushes`
   * — the report then had to wait for the main queue that was waiting on it, and
   * the app was killed on every push. `PKPushRegistry` is created with the main
   * queue, so reporting straight from its callback is both synchronous and on
   * the right thread.
   *
   * The `systemId` is derived from the `callId`, so the full presentation that
   * follows addresses the same CallKit call; [reportIncoming] then updates it
   * rather than reporting a second one.
   */
  func reportProvisionalIncomingCall(callId: String, displayName: String, handle: String, isVideo: Bool) -> UUID {
    let systemId = CallRegistry.systemId(for: callId)
    let update = CXCallUpdate()

    update.remoteHandle = CXHandle(type: MeetCallKitConfiguration.shared.handleType, value: handle)
    update.localizedCallerName = displayName
    update.hasVideo = isVideo
    update.supportsHolding = true
    update.supportsGrouping = false
    update.supportsUngrouping = false
    update.supportsDTMF = false

    markProvisional(systemId)
    provider.reportNewIncomingCall(with: systemId, update: update) { [weak self] error in
      guard let error else { return }

      self?.unmarkProvisional(systemId)
      // Expected for a repeated push (the call already exists); anything else
      // is a push that produced no system call at all.
      CallDiagnostics.shared.record(callId, stage: "callkit.report-provisional", reason: "refused: \(CallDiagnostics.describe(error))")
    }

    return systemId
  }

  /// Ends a call that was only ever reported provisionally, because its payload never resolved.
  func endProvisionalCall(_ systemId: UUID, reason: CXCallEndedReason = .failed) {
    unmarkProvisional(systemId)
    provider.reportCall(with: systemId, endedAt: Date(), reason: reason)
  }

  /// Ends a call CallKit is ringing from a VoIP push whose record does not exist
  /// yet. A no-op when no such provisional call was reported.
  func endProvisionalCallIfReported(callId: String, reason: String) {
    let systemId = CallRegistry.systemId(for: callId)
    guard unmarkProvisional(systemId) else { return }

    provider.reportCall(with: systemId, endedAt: Date(), reason: Self.endedReason(reason))
  }

  func reportIncoming(_ record: CallRecord) async throws {
    CallAudioSessionCoordinator.shared.prepare(for: record)

    // Already on screen from the push path: update it instead of reporting a
    // second call under the same identity, which CallKit refuses.
    if unmarkProvisional(record.systemId) {
      provider.reportCall(with: record.systemId, updated: callUpdate(for: record))
      return
    }

    do {
      try await reportNewIncomingCall(record)
    } catch {
      CallAudioSessionCoordinator.shared.releaseIfIdle()
      throw error
    }
  }

  func startOutgoing(_ record: CallRecord) async throws {
    CallAudioSessionCoordinator.shared.prepare(for: record)
    let action = CXStartCallAction(
      call: record.systemId,
      handle: CXHandle(type: MeetCallKitConfiguration.shared.handleType, value: record.handle)
    )
    action.isVideo = record.isVideo
    do {
      try await request(action)
    } catch {
      CallAudioSessionCoordinator.shared.releaseIfIdle()
      throw error
    }
  }

  func answer(_ record: CallRecord) async throws {
    try await request(CXAnswerCallAction(call: record.systemId))
  }

  func setHeld(_ record: CallRecord, held: Bool) async throws {
    try await request(CXSetHeldCallAction(call: record.systemId, onHold: held))
  }

  func setMuted(_ record: CallRecord, muted: Bool) async throws {
    try await request(CXSetMutedCallAction(call: record.systemId, muted: muted))
  }

  func updateDisplay(_ record: CallRecord) {
    provider.reportCall(with: record.systemId, updated: callUpdate(for: record))
  }

  /**
   * The single promotion to connected, driven by the session layer reaching
   * `joined`. An answered incoming call is already connected the moment CallKit
   * fulfils its answer action, so only an outgoing call needs reporting.
   */
  func reportConnected(_ record: CallRecord) {
    guard !record.isIncoming else { return }

    provider.reportOutgoingCall(with: record.systemId, connectedAt: Date())
  }

  /// Called from the one place a record becomes terminal.
  func reportEnded(_ record: CallRecord) {
    // A call presented from a push and ended before its full report (a B8
    // cancellation) must not leave its provisional mark behind, or a later
    // call with the same id would be "updated" instead of reported.
    unmarkProvisional(record.systemId)
    provider.reportCall(with: record.systemId, endedAt: Date(), reason: Self.endedReason(record.endReason))
    CallAudioSessionCoordinator.shared.releaseIfIdle()
  }

  // MARK: - Audio

  func audioSessionState() -> [String: Any] {
    CallAudioSessionCoordinator.shared.state()
  }

  /**
   * Applies a route selection for `callId`. Only the audio owner may steer the
   * shared session (exactly one call owns it): a request from an
   * ended, held, or not-yet-joined call is a no-op rather than an error, so a
   * stale caller can neither move the surviving call's route nor fail its own
   * teardown — the same refusal shape Telecom gives Android, where an unknown
   * `callId` returns `false` and changes nothing.
   */
  func requestAudioRoute(_ callId: String, _ routeId: String) throws {
    guard CallRegistry.shared.audioOwner()?.callId == callId else { return }

    try CallAudioSessionCoordinator.shared.requestRoute(routeId)
  }

  // MARK: - Diagnostics

  /// Every call the system tracks — this app's, other apps', cellular — as
  /// owner and state, never an identity. Observed only: what else the system
  /// holds explains a `maximumCallGroupsReached` refusal or a call with no audio.
  func systemCallsSummary() -> String {
    let (observer, provisional) = lock.withLock { (stack.observer, provisionallyReported) }
    let calls = observer.calls

    guard !calls.isEmpty else { return "none" }

    return calls.map { call in
      let ours = provisional.contains(call.uuid) || CallRegistry.shared.record(forSystemId: call.uuid) != nil
      var flags = [ours ? "ours" : "other", call.isOutgoing ? "out" : "in"]
      if call.hasConnected { flags.append("connected") }
      if call.isOnHold { flags.append("held") }
      if call.hasEnded { flags.append("ended") }
      return flags.joined(separator: "+")
    }
    .joined(separator: ",")
  }

  /// Whether any call the system tracks — this app's, another app's, cellular —
  /// is still live. While one is, iOS gives the microphone to that call and
  /// refuses to activate a recording session for anything else (`'!pri'`).
  func hasLiveSystemCall() -> Bool {
    let observer = lock.withLock { stack.observer }
    return observer.calls.contains { !$0.hasEnded }
  }

  #if DEBUG
  /// Invalidates the current provider, standing in for a `callservicesd`
  /// relaunch, so the rebuild can be exercised on a device.
  func debugInvalidateProvider() {
    DispatchQueue.main.async { self.provider.invalidate() }
  }
  #endif

  // MARK: - Transactions

  private func markProvisional(_ systemId: UUID) {
    lock.withLock { _ = provisionallyReported.insert(systemId) }
  }

  /// Whether `systemId` was reported provisionally, forgetting it either way.
  @discardableResult
  private func unmarkProvisional(_ systemId: UUID) -> Bool {
    lock.withLock { provisionallyReported.remove(systemId) != nil }
  }

  private func request(_ action: CXCallAction) async throws {
    let current = lock.withLock { stack }

    do {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        current.controller.request(CXTransaction(action: action)) { error in
          if let error {
            continuation.resume(throwing: error)
          } else {
            continuation.resume()
          }
        }
      }
    } catch {
      rebuildIfProviderUnknown(error, provider: current.provider)
      throw error
    }
  }

  /// `unknownCallProvider` is the same fact as a reset, reported on a request
  /// instead of the delegate, so it is handled the same way. The request still
  /// fails; the rebuild lets the next one succeed.
  private func rebuildIfProviderUnknown(_ error: Error, provider: CXProvider) {
    guard (error as? CXErrorCodeRequestTransactionError)?.code == .unknownCallProvider else { return }

    DispatchQueue.main.async { self.providerLost(provider, reason: "unknown-call-provider") }
  }

  /// A dead provider took its calls with it: each live record fails and the stack is rebuilt so the next call works.
  private func providerLost(_ lost: CXProvider, reason: String) {
    dispatchPrecondition(condition: .onQueue(.main))

    guard lost === provider else { return }

    CallRegistry.shared.live().forEach { CallCommands.shared.onSystemEnd($0.callId, reason: "failed") }
    CallAudioSessionCoordinator.shared.releaseIfIdle()
    rebuildStack(retiring: lost, reason: reason)
    CallDiagnostics.shared.record(CallDiagnostics.systemScope, stage: "callkit.system-calls", reason: systemCallsSummary())
  }

  /**
   * Replaces every CallKit object with a fresh set and invalidates the old
   * provider. The old provider's delegate is detached first, so the reset that
   * invalidating it may produce never reaches this type. Its provisional calls
   * died with it, so a later full report presents them anew.
   *
   * Main queue only, which serialises rebuilds; `retiring` makes a second
   * request for the same dead provider a no-op.
   */
  private func rebuildStack(retiring retired: CXProvider, reason: String) {
    dispatchPrecondition(condition: .onQueue(.main))

    guard provider === retired else { return }

    let fresh = Self.makeStack()
    fresh.provider.setDelegate(self, queue: nil)

    let old = lock.withLock {
      let old = stack
      stack = fresh
      provisionallyReported.removeAll()
      return old
    }

    old.provider.setDelegate(nil, queue: nil)
    old.provider.invalidate()
    CallDiagnostics.shared.record(CallDiagnostics.systemScope, stage: "callkit.provider-rebuilt", reason: reason)
  }

  private func reportNewIncomingCall(_ record: CallRecord) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      provider.reportNewIncomingCall(with: record.systemId, update: callUpdate(for: record)) { error in
        if let error {
          continuation.resume(throwing: error)
        } else {
          continuation.resume()
        }
      }
    }
  }

  private func callUpdate(for record: CallRecord) -> CXCallUpdate {
    let update = CXCallUpdate()
    update.remoteHandle = CXHandle(type: MeetCallKitConfiguration.shared.handleType, value: record.handle)
    update.localizedCallerName = record.displayName
    update.hasVideo = record.isVideo
    update.supportsHolding = true
    update.supportsGrouping = false
    update.supportsUngrouping = false
    update.supportsDTMF = false
    return update
  }

  static func endedReason(_ reason: String?) -> CXCallEndedReason {
    switch reason {
    case "failed", "remote-failed": return .failed
    case "unanswered": return .unanswered
    case "answered-elsewhere": return .answeredElsewhere
    case "declined", "busy": return .declinedElsewhere
    default: return .remoteEnded
    }
  }
}

// MARK: - CXProviderDelegate

extension CallKitCoordinator: CXProviderDelegate {
  /// The provider lost every call it was tracking, and the provider itself is
  /// dead. Nothing is recoverable, so each live record fails at once, and the CallKit stack is rebuilt so the next call works.
  func providerDidReset(_ provider: CXProvider) {
    // Already replaced: a reset it queued before its delegate was detached
    // must not fail calls on, or rebuild, the new stack.
    guard provider === self.provider else { return }

    CallDiagnostics.shared.recordForLiveCalls(stage: "callkit.provider-reset")
    providerLost(provider, reason: "provider-reset")
  }

  func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    guard let record = CallRegistry.shared.record(forSystemId: action.callUUID) else {
      CallDiagnostics.shared.record(CallDiagnostics.systemScope, stage: "callkit.unknown-call", reason: "CXStartCallAction")
      action.fail()
      return
    }

    // A start action carries only the handle, and the system call screen titles
    // a call by its handle until it is told a name. The handle is the
    // conversation's id, not a name, so an outgoing call showed that raw id as
    // its title. An incoming call gets its name from the report that presents
    // it; this is the same update for a call the user started.
    provider.reportCall(with: action.callUUID, updated: callUpdate(for: record))

    // Dialing, not connected: the call is promoted only when the session layer
    // reports that backend and media are actually up.
    provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
    guard let record = CallRegistry.shared.record(forSystemId: action.callUUID) else {
      CallDiagnostics.shared.record(CallDiagnostics.systemScope, stage: "callkit.unknown-call", reason: "CXAnswerCallAction")
      action.fail()
      return
    }

    CallCommands.shared.onSystemAnswer(record.callId)
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    guard let record = CallRegistry.shared.record(forSystemId: action.callUUID) else {
      CallDiagnostics.shared.record(CallDiagnostics.systemScope, stage: "callkit.unknown-call", reason: "CXEndCallAction")
      action.fail()
      return
    }

    // CallKit does not distinguish declining from hanging up; the phase does.
    CallCommands.shared.onSystemEnd(record.callId, reason: record.system == .ringing ? "declined" : "local-ended")
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
    guard let record = CallRegistry.shared.record(forSystemId: action.callUUID) else {
      CallDiagnostics.shared.record(CallDiagnostics.systemScope, stage: "callkit.unknown-call", reason: "CXSetHeldCallAction")
      action.fail()
      return
    }

    CallCommands.shared.onSystemHold(record.callId, held: action.isOnHold)
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    guard let record = CallRegistry.shared.record(forSystemId: action.callUUID) else {
      CallDiagnostics.shared.record(CallDiagnostics.systemScope, stage: "callkit.unknown-call", reason: "CXSetMutedCallAction")
      action.fail()
      return
    }

    CallCommands.shared.onSystemMute(record.callId, muted: action.isMuted)
    action.fulfill()
  }

  func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
    // The absence of this stage in a joined call's timeline is a classic
    // production failure: the call connected, CallKit never activated audio, and the
    // device sent no packets and offered no route.
    CallDiagnostics.shared.recordForLiveCalls(stage: "audio.activated")
    CallAudioSessionCoordinator.shared.didActivate(audioSession)
  }

  func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    CallDiagnostics.shared.recordForLiveCalls(stage: "audio.deactivated")
    CallAudioSessionCoordinator.shared.didDeactivate(audioSession)
  }

  /// Observed only. CallKit gave up waiting for an action to be fulfilled and
  /// has already failed it; nothing here changes what happens to the call.
  func provider(_ provider: CXProvider, timedOutPerforming action: CXAction) {
    let callId = (action as? CXCallAction).flatMap { CallRegistry.shared.record(forSystemId: $0.callUUID)?.callId }

    CallDiagnostics.shared.record(
      callId ?? CallDiagnostics.systemScope,
      stage: "callkit.action-timed-out",
      reason: String(describing: type(of: action))
    )
  }
}
