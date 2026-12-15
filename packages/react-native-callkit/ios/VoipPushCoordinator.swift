import Foundation
import PushKit
import UIKit

/**
 * Owns PushKit registration and reports valid app-resolved invitations to
 * CallKit immediately. It neither parses app payload fields (the injected
 * `MeetCallKitNativeAdapter` does) nor activates an audio session.
 *
 * Only started when the host enables VoIP push (`enableVoipPush` in the config
 * plugin). A scheduled-visit-only app never registers with PushKit at all.
 *
 * Three payload families are handled, in this order, all synchronously inside
 * the PushKit callback:
 *
 * 1. **Cancelled** (`EndCall` / `CancelCall`) — the caller hung up, or the
 *    server ended the call, before this device answered. Ends the ring at once.
 * 2. **Answered elsewhere** — the user picked up on another device. Ends the
 *    ring here only while it is still unanswered.
 * 3. **Invite** — presents the call.
 */
final class VoipPushCoordinator: NSObject {
  static let shared = VoipPushCoordinator()

  /// Whether the host opted into VoIP push. Written by the config plugin into
  /// `MeetCallKit.enableVoipPush`; defaults to off so scheduled-only apps never
  /// create a `PKPushRegistry` (and never need the `voip` background mode).
  static var isEnabled: Bool {
    let value = MeetCallKitConfiguration.shared.snapshot()["enableVoipPush"]
    return (value as? Bool) ?? (value as? NSNumber)?.boolValue ?? false
  }

  private let queue = DispatchQueue(label: "meet.callkit.pushkit")
  private var registry: PKPushRegistry?
  private var cachedToken: String?

  private override init() { super.init() }

  func start() {
    guard Self.isEnabled else { return }

    queue.sync {
      guard registry == nil else { return }
      let nextRegistry = PKPushRegistry(queue: .main)
      nextRegistry.delegate = self
      nextRegistry.desiredPushTypes = [.voIP]
      registry = nextRegistry
    }
  }

  func token() -> String? {
    queue.sync { cachedToken }
  }

  private func setToken(_ token: String?) {
    queue.sync { cachedToken = token }
    CallEventRelay.shared.emit("onVoipTokenChanged", ["token": token ?? ""])
  }
}

extension VoipPushCoordinator: PKPushRegistryDelegate {
  func pushRegistry(
    _ registry: PKPushRegistry,
    didUpdate pushCredentials: PKPushCredentials,
    for type: PKPushType
  ) {
    guard type == .voIP else { return }
    setToken(pushCredentials.token.map { String(format: "%02.2hhx", $0) }.joined())
  }

  func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
    guard type == .voIP else { return }
    setToken(nil)
  }

  func pushRegistry(
    _ registry: PKPushRegistry,
    didReceiveIncomingPushWith payload: PKPushPayload,
    for type: PKPushType,
    completion: @escaping () -> Void
  ) {
    guard type == .voIP else {
      completion()
      return
    }

    let finish = Once(completion)

    // Everything below is synchronous and on the main queue, which is the queue
    // `PKPushRegistry` was created with. Reporting from a `Task` instead runs the
    // report on a cooperative executor while the main queue is already inside
    // PushKit's `_terminateAppIfThereAreUnhandledVoIPPushes`, and the app is
    // killed on every push with "never posted an incoming call to the system".
    //
    // The adapter parses the payload without touching storage, so resolution
    // is synchronous in practice. The 8-second guard remains for an adapter that
    // is not, and it ends a call that was reported rather than completing
    // without one.
    guard let adapter = MeetCallKitNativeAdapterResolver.makeAdapter() else {
      reportUnresolvedCall(reason: "no-adapter")
      finish.call()
      return
    }

    // B8 fix: a cancellation is checked first, so an `EndCall` push can never be
    // mistaken for — or fall through to — an invite.
    if let cancelled = adapter.resolveCancelledCall(payload: payload.dictionaryPayload) {
      resolveCancelledCall(callId: cancelled.callId, reason: cancelled.reason)
      finish.call()
      return
    }

    if let callId = adapter.resolveAnsweredElsewhere(payload: payload.dictionaryPayload) {
      stopRingingAnsweredElsewhere(callId: callId)
      finish.call()
      return
    }

    var reportedSynchronously = false

    let deadline = DispatchWorkItem { [weak self] in
      guard !reportedSynchronously else { return }

      self?.reportUnresolvedCall(reason: "timeout")
      finish.call()
    }

    adapter.resolveIncomingCall(payload: payload.dictionaryPayload) { [weak self] descriptor in
      reportedSynchronously = true
      deadline.cancel()

      guard let descriptor else {
        self?.reportUnresolvedCall(reason: "unresolved-payload")
        finish.call()
        return
      }

      // The invite lost the race with its own cancellation (APNs does not order
      // pushes). PushKit still needs a report; it is ended in the same breath.
      if let cancelledReason = CancelledCallLedger.shared.reason(for: descriptor.callId) {
        self?.reportAndEndImmediately(callId: descriptor.callId, reason: cancelledReason, stage: "invite-after-cancel")
        finish.call()
        return
      }

      // Reported here, before any suspension point, so PushKit sees the call
      // within its callback. The system id is derived from the call id, so the
      // registry work below addresses this same CallKit call and updates it.
      CallDiagnostics.shared.record(descriptor.callId, stage: "voip-push", reason: "received")
      _ = CallKitCoordinator.shared.reportProvisionalIncomingCall(
        callId: descriptor.callId,
        displayName: descriptor.displayName,
        handle: descriptor.handle,
        isVideo: descriptor.mediaType == "video"
      )
      finish.call()

      // A push that woke a terminated app connects no scene, so a scene-based
      // app has not started its JavaScript, which joins the call once it is
      // answered. After the report, never before it.
      DispatchQueue.main.async {
        guard UIApplication.shared.connectedScenes.isEmpty else { return }

        (UIApplication.shared.delegate as? MeetCallKitRuntimeHost)?.startRuntimeForCallWithoutScene()
      }

      Task {
        // There is no busy rule: several calls may be presented at once, and
        // admission is the app session layer's decision. A repeat push for the
        // same call is a no-op returning the existing snapshot.
        _ = try? await CallCommands.shared.reportIncoming(descriptor.descriptor)
      }
    }

    DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: deadline)
  }

  /**
   * **B8 fix.** The caller cancelled — or the server otherwise ended the call —
   * before this device answered, and this VoIP push is the only thing that
   * reaches a killed or locked iPhone that has no JavaScript and no socket.
   *
   * Without this handler a killed iPhone kept ringing until the 45 s ringing
   * timeout for a caller who had already hung up, and the late answer then
   * joined an empty room.
   *
   * PushKit's contract (iOS 13+) holds for this push too: **every** VoIP push
   * must report a call inside its callback, or iOS kills the app and eventually
   * stops delivering VoIP pushes to it. The call is therefore reported under the
   * identity derived from the call id:
   *
   * - **It is ringing here** (or was reported provisionally by an invite whose
   *   record is still being created): CallKit refuses the report as a duplicate,
   *   which satisfies PushKit because a call for this push exists. The live call
   *   is then ended with `CXCallEndedReason.remoteEnded`, through the registry
   *   when it has a record, directly through the provider when it does not yet.
   * - **No live call** (the cancel outran the invite, or the ring already
   *   ended): the report creates a placeholder, which is ended at once.
   *
   * Either way the call id is tombstoned in `CancelledCallLedger`, so an invite
   * that arrives after its own cancellation — by push or from JavaScript — is
   * never presented as a ringing call.
   */
  func resolveCancelledCall(callId: String, reason: String) {
    CancelledCallLedger.shared.record(callId, reason: reason)
    reportAndEndImmediately(callId: callId, reason: reason, stage: "cancelled")
  }

  /// Reports a call under `callId`'s identity and ends it immediately, ending a
  /// live record for that call too.
  private func reportAndEndImmediately(callId: String, reason: String, stage: String) {
    let configuration = MeetCallKitConfiguration.shared
    let record = CallRegistry.shared.record(callId)
    let systemId = CallKitCoordinator.shared.reportProvisionalIncomingCall(
      callId: callId,
      displayName: record?.displayName ?? configuration.fallbackDisplayName,
      handle: record?.handle ?? configuration.fallbackHandle,
      isVideo: record?.isVideo ?? false
    )

    CallDiagnostics.shared.record(callId, stage: "voip-push", reason: stage)

    if let record, !record.system.isTerminal {
      // Commits `ended` in the registry; the cleanup that transition triggers
      // reports the end to CallKit and releases timers and the audio session.
      CallCommands.shared.end(callId, reason: reason)
    } else {
      CallKitCoordinator.shared.endProvisionalCall(systemId, reason: CallKitCoordinator.endedReason(reason))
    }
  }

  /// The user answered on another device, and this push is the only thing that
  /// reaches a process with no JavaScript and no socket.
  ///
  /// PushKit's contract holds for this push too: a call must be reported inside
  /// the callback. It is reported under the identity derived from the call id.
  /// While the call is ringing here CallKit refuses that as a duplicate, which
  /// is the same no-op a repeated incoming push already relies on; when it is
  /// not — the push outran the ring, or the ring already ended, with or without a
  /// retained record — the placeholder is ended at once, as `reportUnresolvedCall` does.
  ///
  /// A call this device has accepted is left alone: the call itself goes on, and
  /// this device may be in it.
  private func stopRingingAnsweredElsewhere(callId: String) {
    let configuration = MeetCallKitConfiguration.shared
    let systemId = CallKitCoordinator.shared.reportProvisionalIncomingCall(
      callId: callId,
      displayName: configuration.fallbackDisplayName,
      handle: configuration.fallbackHandle,
      isVideo: false
    )

    CallDiagnostics.shared.record(callId, stage: "voip-push", reason: "answered-elsewhere")

    // A record that already ended is the same case as no record: its CallKit
    // call is gone, so the placeholder above was accepted as a new call, and
    // `endIfUnanswered` leaves a terminal record alone.
    guard let record = CallRegistry.shared.record(callId), !record.system.isTerminal else {
      CallKitCoordinator.shared.endProvisionalCall(systemId, reason: .answeredElsewhere)
      return
    }

    Task { _ = await CallCommands.shared.endIfUnanswered(callId, reason: "answered-elsewhere") }
  }

  /// Satisfies PushKit's contract when the real call could not be resolved.
  ///
  /// The system's requirement is that a call is *reported*, not that it
  /// survives, so this presents a placeholder and ends it immediately. The user
  /// may see a call appear and vanish; the alternative is the OS killing the
  /// process and eventually revoking VoIP push delivery, which is unrecoverable
  /// without a reinstall.
  private func reportUnresolvedCall(reason: String) {
    let configuration = MeetCallKitConfiguration.shared
    let callId = "unresolved-\(UUID().uuidString)"
    let systemId = CallKitCoordinator.shared.reportProvisionalIncomingCall(
      callId: callId,
      displayName: configuration.fallbackDisplayName,
      handle: configuration.fallbackHandle,
      isVideo: false
    )

    CallDiagnostics.shared.record(callId, stage: "voip-push", reason: reason)
    CallKitCoordinator.shared.endProvisionalCall(systemId)
  }
}

private final class Once {
  private let queue = DispatchQueue(label: "meet.callkit.pushkit.completion")
  private var hasRun = false
  private let block: () -> Void

  init(_ block: @escaping () -> Void) {
    self.block = block
  }

  func call() {
    queue.sync {
      guard !hasRun else { return }
      hasRun = true
      block()
    }
  }
}
