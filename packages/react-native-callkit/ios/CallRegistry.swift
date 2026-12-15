import CryptoKit
import Foundation

/// Owned by the OS, through this module. It says nothing about the app session.
enum SystemPhase: String {
  case reported
  case ringing
  case dialing
  case accepted
  case ended

  var isTerminal: Bool { self == .ended }

  func canAdvance(to next: SystemPhase) -> Bool {
    switch self {
    case .reported: return next == .ringing || next == .dialing || next == .ended
    case .ringing, .dialing: return next == .accepted || next == .ended
    case .accepted: return next == .ended
    case .ended: return false
    }
  }
}

/// Owned by the JavaScript session layer. `joined` means backend and media are both up.
enum SessionPhase: String {
  case idle
  case joining
  case joined
  case leaving
  case left
}

struct CallRecord {
  let callId: String
  /// The CallKit identity. Internal to this module and derived from `callId`, so
  /// a push and a socket event for one call always resolve to the same UUID.
  let systemId: UUID
  let direction: String
  let mediaType: String
  var displayName: String
  var handle: String
  let opaqueContext: String?
  var system: SystemPhase
  var session: SessionPhase
  var isMuted = false
  var isHeld = false
  var seq: Int64 = 0
  let createdAt: Double
  var connectedAt: Double?
  var endedAt: Double?
  var endReason: String?

  var isVideo: Bool { mediaType == "video" }
  var isIncoming: Bool { direction == "incoming" }

  func dictionary() -> [String: Any] {
    var result: [String: Any] = [
      "callId": callId,
      "direction": direction,
      "mediaType": mediaType,
      "displayName": displayName,
      "handle": handle,
      "system": system.rawValue,
      "session": session.rawValue,
      "isMuted": isMuted,
      "isHeld": isHeld,
      "seq": seq,
      "createdAt": createdAt,
    ]
    if let opaqueContext { result["opaqueContext"] = opaqueContext }
    if let connectedAt { result["connectedAt"] = connectedAt }
    if let endedAt { result["endedAt"] = endedAt }
    if let endReason { result["endReason"] = endReason }
    return result
  }
}

struct CallTransition {
  let seq: Int64
  let at: Double
  let callId: String
  let kind: String
  let owner: String
  let reason: String?
  let snapshot: CallRecord

  func dictionary() -> [String: Any] {
    var result: [String: Any] = [
      "seq": seq,
      "at": at,
      "callId": callId,
      "kind": kind,
      "owner": owner,
      "snapshot": snapshot.dictionary(),
    ]
    if let reason { result["reason"] = reason }
    return result
  }
}

struct CommandOutcome {
  let snapshot: CallRecord
  let changed: Bool

  func dictionary() -> [String: Any] {
    ["snapshot": snapshot.dictionary(), "changed": changed]
  }
}

enum CallDescriptorError: LocalizedError {
  case invalid(String)

  var errorDescription: String? {
    switch self {
    case .invalid(let message): return message
    }
  }
}

/// A command for a call this process has no record of is a successful no-op.
func commandResult(_ outcome: CommandOutcome?) -> [String: Any] {
  outcome?.dictionary() ?? ["snapshot": NSNull(), "changed": false]
}

/**
 * The single source of truth for every managed call, keyed by `callId`.
 *
 * There are no singletons here: N records may exist concurrently, in any phase.
 * Admission policy — "one active call at a time" — belongs to the app's session
 * layer, not to this capability.
 *
 * Every mutation appends one entry to a bounded, append-only log carrying a
 * process-wide monotonic `seq`. That log is the whole delivery mechanism:
 * subscribers replay from a cursor, in original order, exactly once, and learn
 * from `truncated` when they must resynchronise instead of silently continuing.
 */
final class CallRegistry {
  static let shared = CallRegistry()

  /// Bounded so a long-lived process cannot grow the log without limit.
  private static let logCapacity = 512

  /// How many terminal records stay observable for late reads and diagnostics.
  private static let retainedEndedRecords = 8

  private let queue = DispatchQueue(label: "meet.callkit.registry")
  private var records: [String: CallRecord] = [:]
  private var order: [String] = []
  private var log: [CallTransition] = []
  private var listeners: [(CallTransition) -> Void] = []
  private var seq: Int64 = 0

  private init() {}

  func addListener(_ listener: @escaping (CallTransition) -> Void) {
    queue.sync { listeners.append(listener) }
  }

  func record(_ callId: String) -> CallRecord? {
    queue.sync { records[callId] }
  }

  func record(forSystemId systemId: UUID) -> CallRecord? {
    queue.sync { records.values.first { $0.systemId == systemId } }
  }

  func all() -> [CallRecord] {
    queue.sync { order.compactMap { records[$0] } }
  }

  func live() -> [CallRecord] {
    all().filter { !$0.system.isTerminal }
  }

  /**
   * The call that owns the audio session: live, joined and not held. At most one
   * exists.
   *
   * `live()` rather than `all()` is load-bearing. A record keeps its session
   * phase when it goes terminal, so an ended call that was joined still matches
   * "joined and not held" — and being earlier in the order, it shadowed the call
   * that was actually running. That published a dead call's audio state to
   * JavaScript, and route ids from its endpoint list, so every route the user
   * picked was rejected by the live call as unknown.
   */
  func audioOwner() -> CallRecord? {
    live().first { $0.session == .joined && !$0.isHeld }
  }

  func currentSeq() -> Int64 {
    queue.sync { seq }
  }

  func drain(since cursor: Int64) -> [String: Any] {
    queue.sync {
      // A cursor older than the oldest retained entry means entries were evicted
      // between the two reads. Say so rather than delivering a partial history.
      let truncated = log.first.map { cursor + 1 < $0.seq } ?? false
      return [
        "transitions": log.filter { $0.seq > cursor }.map { $0.dictionary() },
        "truncated": truncated,
        "seq": seq,
      ]
    }
  }

  /**
   * Creates the record for a new call, or returns the existing live one
   * untouched. A push and a socket event for one `callId` therefore converge on
   * a single record, and the second caller sees `changed == false`.
   */
  func create(
    _ descriptor: [String: Any],
    direction: String,
    system: SystemPhase
  ) throws -> CommandOutcome {
    guard let callId = text(descriptor, "callId") else { throw CallDescriptorError.invalid("callId is required.") }
    guard let displayName = text(descriptor, "displayName") else {
      throw CallDescriptorError.invalid("displayName is required.")
    }
    guard let handle = text(descriptor, "handle") else { throw CallDescriptorError.invalid("handle is required.") }

    let (outcome, transition): (CommandOutcome, CallTransition?) = queue.sync {
      if let existing = records[callId], !existing.system.isTerminal {
        return (CommandOutcome(snapshot: existing, changed: false), nil)
      }

      // A terminal record stays observable for late reads, but it must never
      // reserve the call ID against a genuinely new call with the same identity.
      remove(callId)
      evictOldestEndedRecords()

      let record = CallRecord(
        callId: callId,
        systemId: Self.systemId(for: callId),
        direction: direction,
        mediaType: descriptor["mediaType"] as? String == "video" ? "video" : "audio",
        displayName: displayName,
        handle: handle,
        opaqueContext: descriptor["opaqueContext"] as? String,
        system: system,
        session: .idle,
        createdAt: Self.now()
      )
      let committed = commit(record, kind: "created", owner: "system")
      return (committed.0, committed.1)
    }

    publish(transition)
    return outcome
  }

  /**
   * Advances the system phase. Anything the phase graph does not allow — most
   * importantly any write after `ended` — is a no-op reporting the current
   * state, never an error.
   */
  @discardableResult
  func setSystem(_ callId: String, _ phase: SystemPhase, reason: String? = nil) -> CommandOutcome? {
    mutate(callId) { record in
      guard record.system.canAdvance(to: phase) else { return nil }

      var next = record
      next.system = phase
      if phase == .ended {
        next.endedAt = Self.now()
        next.endReason = reason
        // A held call still owns a media session; an ended one owns nothing.
        next.isHeld = false
      }
      return (next, "system", "system", phase == .ended ? reason : nil)
    }
  }

  /**
   * The session layer's only phase write. `joined` is the single edge that may
   * promote a system call to connected, and this registry never writes it.
   */
  @discardableResult
  func setSession(_ callId: String, _ phase: SessionPhase) -> CommandOutcome? {
    mutate(callId) { record in
      guard record.session != phase else { return nil }

      var next = record
      next.session = phase
      if phase == .joined, next.connectedAt == nil { next.connectedAt = Self.now() }
      return (next, "session", "session", nil)
    }
  }

  @discardableResult
  func setMuted(_ callId: String, _ muted: Bool) -> CommandOutcome? {
    mutate(callId) { record in
      guard record.isMuted != muted, !record.system.isTerminal else { return nil }

      var next = record
      next.isMuted = muted
      return (next, "muted", "system", nil)
    }
  }

  @discardableResult
  func setHeld(_ callId: String, _ held: Bool) -> CommandOutcome? {
    mutate(callId) { record in
      guard record.isHeld != held, !record.system.isTerminal else { return nil }

      var next = record
      next.isHeld = held
      return (next, "held", "system", nil)
    }
  }

  @discardableResult
  func setDisplay(_ callId: String, displayName: String, handle: String?) -> CommandOutcome? {
    mutate(callId) { record in
      let trimmedName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmedName.isEmpty else { return nil }

      let trimmedHandle = handle?.trimmingCharacters(in: .whitespacesAndNewlines)
      let nextHandle = (trimmedHandle?.isEmpty == false ? trimmedHandle! : record.handle)
      guard record.displayName != trimmedName || record.handle != nextHandle else { return nil }

      var next = record
      next.displayName = trimmedName
      next.handle = nextHandle
      return (next, "display", "system", nil)
    }
  }

  // MARK: - Internals

  /// Applies one mutation under the queue and publishes its transition after
  /// leaving it. Listeners drive CallKit and the audio session, so they must
  /// never run while the registry is locked.
  private func mutate(
    _ callId: String,
    _ change: (CallRecord) -> (CallRecord, String, String, String?)?
  ) -> CommandOutcome? {
    let (outcome, transition): (CommandOutcome?, CallTransition?) = queue.sync {
      guard let record = records[callId] else { return (nil, nil) }
      guard let (next, kind, owner, reason) = change(record) else {
        return (CommandOutcome(snapshot: record, changed: false), nil)
      }

      let committed = commit(next, kind: kind, owner: owner, reason: reason)
      return (committed.0, committed.1)
    }

    publish(transition)
    return outcome
  }

  private func publish(_ transition: CallTransition?) {
    guard let transition else { return }

    CallDiagnostics.shared.record(transition)
    queue.sync { listeners }.forEach { $0(transition) }
  }

  /// Must be called on `queue`. Assigns the seq, stores the record, appends the log entry.
  private func commit(
    _ record: CallRecord,
    kind: String,
    owner: String,
    reason: String? = nil
  ) -> (CommandOutcome, CallTransition) {
    seq += 1

    var next = record
    next.seq = seq
    if records[next.callId] == nil { order.append(next.callId) }
    records[next.callId] = next

    let transition = CallTransition(
      seq: seq,
      at: Self.now(),
      callId: next.callId,
      kind: kind,
      owner: owner,
      reason: reason,
      snapshot: next
    )
    log.append(transition)
    if log.count > Self.logCapacity { log.removeFirst(log.count - Self.logCapacity) }

    return (CommandOutcome(snapshot: next, changed: true), transition)
  }

  /// Must be called on `queue`.
  private func remove(_ callId: String) {
    records.removeValue(forKey: callId)
    order.removeAll { $0 == callId }
    CallDiagnostics.shared.forget(callId)
  }

  /// Must be called on `queue`.
  private func evictOldestEndedRecords() {
    let ended = order.compactMap { records[$0] }.filter { $0.system.isTerminal }
    guard ended.count >= Self.retainedEndedRecords else { return }

    ended.prefix(ended.count - Self.retainedEndedRecords + 1).forEach { remove($0.callId) }
  }

  private func text(_ input: [String: Any], _ key: String) -> String? {
    guard let value = input[key] as? String else { return nil }

    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  /// A stable UUIDv5-shaped identity derived from the application call ID, so no
  /// mapping has to survive a process restart for CallKit to stay consistent.
  static func systemId(for callId: String) -> UUID {
    var bytes = Array(SHA256.hash(data: Data(callId.utf8)).prefix(16))
    bytes[6] = (bytes[6] & 0x0F) | 0x50
    bytes[8] = (bytes[8] & 0x3F) | 0x80
    return UUID(uuid: (
      bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
      bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    ))
  }

  private static func now() -> Double { Date().timeIntervalSince1970 * 1000 }
}
