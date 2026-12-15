import Foundation

/**
 * Short-lived tombstones for calls the server has already ended.
 *
 * APNs and FCM do not order pushes: a caller who taps "call" and "cancel" in
 * quick succession can have the cancellation delivered first. Without a
 * tombstone, the late invite would then present a fresh call that rings for the
 * whole ringing timeout with nobody on the other end — the stale-ring half of
 * B8. With one, the late invite is still *reported* (PushKit requires it) but is
 * ended in the same breath, so the user sees at most a flicker.
 *
 * Bounded in both size and age; it is never a delivery mechanism.
 */
final class CancelledCallLedger {
  static let shared = CancelledCallLedger()

  private static let capacity = 64

  private let queue = DispatchQueue(label: "meet.callkit.cancelled-ledger")
  private var entries: [String: (reason: String, at: Date)] = [:]

  private init() {}

  func record(_ callId: String, reason: String) {
    queue.sync {
      prune()
      entries[callId] = (reason, Date())
      if entries.count > Self.capacity,
         let oldest = entries.min(by: { $0.value.at < $1.value.at })?.key {
        entries.removeValue(forKey: oldest)
      }
    }
  }

  /// The reason the call was cancelled, while its tombstone is still fresh.
  func reason(for callId: String) -> String? {
    queue.sync {
      prune()
      return entries[callId]?.reason
    }
  }

  func forget(_ callId: String) {
    queue.sync { _ = entries.removeValue(forKey: callId) }
  }

  /// Must be called on `queue`.
  private func prune() {
    let horizon = Date().addingTimeInterval(-MeetCallKitConfiguration.shared.cancellationMemory)
    entries = entries.filter { $0.value.at >= horizon }
  }
}
