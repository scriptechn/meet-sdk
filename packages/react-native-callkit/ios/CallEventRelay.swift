import Foundation

/**
 * Forwards native events to JavaScript, in order, with nothing else.
 *
 * There is deliberately no pending queue here, and no coalescing, dedup or
 * reordering. Lifecycle delivery is guaranteed by the registry's ordered
 * transition log instead: JavaScript replays from its cursor with
 * `drainTransitions` and discards anything it has already seen by `seq`. An
 * event dropped here because nobody was listening is therefore not lost, and a
 * queue that tried to re-deliver it would only reorder it.
 */
final class CallEventRelay {
  static let shared = CallEventRelay()

  private let queue = DispatchQueue(label: "meet.callkit.events")
  private weak var module: MeetCallKitModule?
  private var observed = Set<String>()

  private init() {}

  func attach(_ module: MeetCallKitModule) {
    queue.sync { self.module = module }
  }

  func detach(_ module: MeetCallKitModule) {
    queue.sync {
      if self.module === module {
        self.module = nil
        observed.removeAll()
      }
    }
  }

  func startObserving(_ name: String) {
    queue.sync { _ = observed.insert(name) }
  }

  func stopObserving(_ name: String) {
    queue.sync { _ = observed.remove(name) }
  }

  /// Whether JavaScript is live and listening for call lifecycle transitions.
  func hasSubscribers() -> Bool {
    queue.sync { module != nil && observed.contains("onCallTransition") }
  }

  func emit(_ name: String, _ body: [String: Any]) {
    let module: MeetCallKitModule? = queue.sync {
      observed.contains(name) ? self.module : nil
    }
    guard let module else { return }

    DispatchQueue.main.async { module.sendEvent(name, body) }
  }
}
