import CallKit
import Foundation

/**
 * Every host-specific value this module needs, with nothing app-specific baked in.
 *
 * Values resolve in this order, first hit wins:
 *
 * 1. Runtime overrides written by JavaScript `configure()`, persisted in
 *    `UserDefaults` so a VoIP push that wakes a terminated app — before any
 *    JavaScript exists — still presents the call the way the app asked.
 * 2. The `MeetCallKit` dictionary in Info.plist, written by the Expo config
 *    plugin (`app.plugin.js`) at prebuild time.
 * 3. Neutral defaults.
 *
 * Reads are cheap and lock-protected; the snapshot is rebuilt only when
 * `apply(overrides:)` runs.
 */
public final class MeetCallKitConfiguration {
  public static let shared = MeetCallKitConfiguration()

  /// Info.plist dictionary written by the config plugin.
  static let infoPlistKey = "MeetCallKit"
  /// `UserDefaults` key holding JavaScript runtime overrides.
  static let defaultsKey = "com.scriptechn.meet.callkit.configuration"

  private let lock = NSLock()
  private var cached: [String: Any]?

  private init() {}

  // MARK: - Resolved values

  /// Placeholder title for a call iOS forces us to report before its payload
  /// could be interpreted (an unresolved or cancelled VoIP push).
  public var fallbackDisplayName: String { string("fallbackDisplayName") ?? "Incoming call" }

  /// The handle iOS shows for that placeholder call.
  public var fallbackHandle: String { string("fallbackHandle") ?? fallbackDisplayName }

  /// `generic` (default), `phoneNumber` or `emailAddress`.
  public var handleType: CXHandle.HandleType {
    switch string("handleType") {
    case "phoneNumber": return .phoneNumber
    case "emailAddress": return .emailAddress
    default: return .generic
    }
  }

  public var includesCallsInRecents: Bool { bool("includesCallsInRecents") ?? true }
  public var supportsVideo: Bool { bool("supportsVideo") ?? true }
  public var maximumCallGroups: Int { max(1, int("maximumCallGroups") ?? 8) }
  /// How long an unanswered call may ring before it ends `unanswered`.
  public var ringingTimeout: TimeInterval { TimeInterval(max(5, int("ringingTimeoutSeconds") ?? 45)) }
  /// Asset-catalog image (template, 40×40pt) CallKit shows on its call UI button.
  public var iconTemplateImageName: String? { string("iconTemplateImageName") }
  /// Bundled sound file (e.g. `ringtone.caf`) CallKit plays instead of the system ringtone.
  public var ringtoneSound: String? { string("ringtoneSound") }
  /// Class name of the host app's `MeetCallKitNativeAdapter`.
  public var nativeAdapterClass: String? { string("nativeAdapterClass") }
  /// Whether the built-in generic payload adapter may parse pushes when no
  /// custom adapter class is configured.
  public var usesDefaultPayloadAdapter: Bool { bool("useDefaultPayloadAdapter") ?? true }
  /// How long a cancelled call id stays tombstoned, so an invite that arrives
  /// after its own cancellation never rings.
  public var cancellationMemory: TimeInterval { TimeInterval(max(10, int("cancellationMemorySeconds") ?? 60)) }

  /// A user-visible label, overridable per key (e.g. `earpieceRouteName`).
  public func label(_ key: String, default fallback: String) -> String {
    string(key) ?? fallback
  }

  // MARK: - Overrides

  /// Persists JavaScript overrides. Unknown keys are kept, so the JS and native
  /// sides can evolve independently. `nil` values clear an override.
  public func apply(overrides: [String: Any?]) {
    lock.lock()
    var stored = UserDefaults.standard.dictionary(forKey: Self.defaultsKey) ?? [:]
    for (key, value) in overrides {
      if let value, !(value is NSNull) {
        stored[key] = value
      } else {
        stored.removeValue(forKey: key)
      }
    }
    UserDefaults.standard.set(stored, forKey: Self.defaultsKey)
    cached = nil
    lock.unlock()
  }

  /// The merged configuration, for diagnostics and the JS `getConfiguration()`.
  public func snapshot() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    if let cached { return cached }

    var merged = (Bundle.main.object(forInfoDictionaryKey: Self.infoPlistKey) as? [String: Any]) ?? [:]
    for (key, value) in UserDefaults.standard.dictionary(forKey: Self.defaultsKey) ?? [:] {
      merged[key] = value
    }
    cached = merged
    return merged
  }

  private func string(_ key: String) -> String? {
    guard let value = snapshot()[key] as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private func bool(_ key: String) -> Bool? {
    let value = snapshot()[key]
    if let value = value as? Bool { return value }
    if let value = value as? NSNumber { return value.boolValue }
    if let value = value as? String { return ["true", "yes", "1"].contains(value.lowercased()) }
    return nil
  }

  private func int(_ key: String) -> Int? {
    let value = snapshot()[key]
    if let value = value as? Int { return value }
    if let value = value as? NSNumber { return value.intValue }
    if let value = value as? String { return Int(value) }
    return nil
  }
}
