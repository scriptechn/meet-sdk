import Foundation

/**
 * Bounded, per-call, sanitised timeline of what each layer did and when.
 *
 * This is observability and nothing else. It must never become a delivery,
 * retry or recovery mechanism, and it never performs network I/O — JavaScript
 * reads it with `getDiagnostics(callId)` and decides what to ship.
 *
 * On by default: the stages that matter most (a VoIP push, a CallKit refusal)
 * happen before JavaScript exists to switch it on, and a production failure could not be
 * explained because nothing had. The cost is bounded by
 * `capacityPerCall` and by the registry forgetting a call's timeline with its
 * record.
 *
 * Nothing recorded here carries a payload, handle, display name, token or any
 * other contact data: only a stage name, an owner, the two phases, and a short
 * reason.
 */
final class CallDiagnostics {
  static let shared = CallDiagnostics()

  private static let capacityPerCall = 64

  /// Timeline for events that belong to no single call: a provider reset, a
  /// media-services reset, an action for a call the registry does not know.
  static let systemScope = "_system"

  private let queue = DispatchQueue(label: "meet.callkit.diagnostics")
  private var enabled = true
  private var timelines: [String: [[String: Any]]] = [:]

  private init() {}

  func setEnabled(_ value: Bool) {
    queue.sync {
      enabled = value
      if !value { timelines.removeAll() }
    }
  }

  func isEnabled() -> Bool {
    queue.sync { enabled }
  }

  func record(_ transition: CallTransition) {
    append(
      transition.callId,
      entry: [
        "at": transition.at,
        "seq": transition.seq,
        "stage": transition.kind,
        "owner": transition.owner,
        "system": transition.snapshot.system.rawValue,
        "session": transition.snapshot.session.rawValue,
      ],
      reason: transition.reason
    )
  }

  /// A native stage with no phase change of its own, such as a CallKit refusal.
  func record(_ callId: String, stage: String, reason: String? = nil) {
    let record = CallRegistry.shared.record(callId)
    append(
      callId,
      entry: [
        "at": Date().timeIntervalSince1970 * 1000,
        "seq": record?.seq ?? 0,
        "stage": stage,
        "owner": "native",
        "system": record?.system.rawValue ?? SystemPhase.reported.rawValue,
        "session": record?.session.rawValue ?? SessionPhase.idle.rawValue,
      ],
      reason: reason
    )
  }

  /// An event every live call was exposed to, such as the audio session being
  /// activated or the provider resetting. Also kept under [systemScope], so it
  /// is still readable when it happened between calls.
  func recordForLiveCalls(stage: String, reason: String? = nil) {
    record(Self.systemScope, stage: stage, reason: reason)
    CallRegistry.shared.live().forEach { record($0.callId, stage: stage, reason: reason) }
  }

  /// `domain#code` of an error: enough to look a CallKit or AVFoundation failure
  /// up, and free of any user data a localized description could carry.
  static func describe(_ error: Error) -> String {
    let error = error as NSError
    return "\(error.domain)#\(error.code)"
  }

  func timeline(_ callId: String) -> [[String: Any]] {
    queue.sync { timelines[callId] ?? [] }
  }

  func forget(_ callId: String) {
    queue.sync { timelines.removeValue(forKey: callId) }
  }

  private func append(_ callId: String, entry: [String: Any], reason: String?) {
    queue.sync {
      guard enabled else { return }

      var complete = entry
      if let reason { complete["reason"] = reason }

      var timeline = timelines[callId] ?? []
      timeline.append(complete)
      if timeline.count > Self.capacityPerCall {
        timeline.removeFirst(timeline.count - Self.capacityPerCall)
      }
      timelines[callId] = timeline
    }
  }
}
