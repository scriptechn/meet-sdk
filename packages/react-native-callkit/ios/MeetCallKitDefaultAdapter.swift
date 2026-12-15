import Foundation

/**
 * Built-in adapter for hosts that adopt the package's documented push schema and
 * need no native code of their own:
 *
 * ```json
 * {
 *   "meetCallKit": {
 *     "type": "incoming" | "cancel" | "answered-elsewhere",
 *     "callId": "visit-42",
 *     "displayName": "Dr. Rivera",
 *     "handle": "visit-42",
 *     "mediaType": "video",
 *     "context": "<opaque string, handed back to JS untouched>",
 *     "reason": "remote-ended"
 *   }
 * }
 * ```
 *
 * The same keys are also accepted flat at the top level of the payload. `type`
 * accepts the common backend spellings (`IncomingCall`, `EndCall`, `CancelCall`,
 * `CallAnswered`), case-insensitively.
 *
 * It never contacts a server, so `perform` reports `false`: a lock-screen
 * decline is then delivered by JavaScript on its next launch, or by the
 * server's own ringing timeout. Hosts that need an immediate background reject
 * supply their own adapter.
 */
public final class MeetCallKitDefaultAdapter: NSObject, MeetCallKitNativeAdapter {
  public required override init() { super.init() }

  public func resolveIncomingCall(
    payload: [AnyHashable: Any],
    completion: @escaping (MeetCallKitIncomingCall?) -> Void
  ) {
    guard let fields = Self.fields(payload), Self.kind(fields) == .incoming,
          let callId = Self.text(fields, "callId") else {
      completion(nil)
      return
    }

    let fallback = MeetCallKitConfiguration.shared.fallbackDisplayName
    let displayName = Self.text(fields, "displayName") ?? fallback
    completion(
      MeetCallKitIncomingCall(
        callId: callId,
        displayName: displayName,
        handle: Self.text(fields, "handle") ?? displayName,
        mediaType: Self.text(fields, "mediaType") == "video" ? "video" : "audio",
        opaqueContext: Self.text(fields, "context") ?? Self.text(fields, "opaqueContext")
      )
    )
  }

  public func perform(action: MeetCallKitNativeAction, completion: @escaping (Bool) -> Void) {
    completion(false)
  }

  public func resolveAnsweredElsewhere(payload: [AnyHashable: Any]) -> String? {
    guard let fields = Self.fields(payload), Self.kind(fields) == .answeredElsewhere else { return nil }
    return Self.text(fields, "callId")
  }

  public func resolveCancelledCall(payload: [AnyHashable: Any]) -> MeetCallKitCancelledCall? {
    guard let fields = Self.fields(payload), Self.kind(fields) == .cancel,
          let callId = Self.text(fields, "callId") else { return nil }
    return MeetCallKitCancelledCall(callId: callId, reason: Self.text(fields, "reason") ?? "remote-ended")
  }

  // MARK: - Parsing

  enum Kind { case incoming, cancel, answeredElsewhere }

  static func kind(_ fields: [String: Any]) -> Kind? {
    switch text(fields, "type")?.lowercased() {
    case "incoming", "invite", "incomingcall", "incoming-call", "ring": return .incoming
    case "cancel", "cancelled", "canceled", "end", "ended", "endcall", "end-call", "cancelcall", "cancel-call":
      return .cancel
    case "answered-elsewhere", "answeredelsewhere", "callanswered", "call-answered": return .answeredElsewhere
    default: return nil
    }
  }

  static func fields(_ payload: [AnyHashable: Any]) -> [String: Any]? {
    if let nested = payload["meetCallKit"] as? [String: Any] { return nested }
    if let json = payload["meetCallKit"] as? String,
       let data = json.data(using: .utf8),
       let nested = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
      return nested
    }

    var flat: [String: Any] = [:]
    for (key, value) in payload {
      if let key = key as? String { flat[key] = value }
    }
    return flat["type"] == nil ? nil : flat
  }

  static func text(_ fields: [String: Any], _ key: String) -> String? {
    guard let value = fields[key] as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
}
