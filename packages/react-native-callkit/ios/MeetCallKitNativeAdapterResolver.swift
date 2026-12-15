import Foundation

enum MeetCallKitNativeAdapterResolver {
  /// Legacy flat key, still honoured so a hand-written Info.plist keeps working.
  private static let legacyInfoPlistKey = "MeetCallKitAdapterClass"

  /// The host adapter named in configuration, else the built-in generic one
  /// (unless the host disabled it), else none.
  static func makeAdapter() -> MeetCallKitNativeAdapter? {
    let configuration = MeetCallKitConfiguration.shared
    let className = configuration.nativeAdapterClass
      ?? (Bundle.main.object(forInfoDictionaryKey: legacyInfoPlistKey) as? String)

    if let className, let adapterType = resolveClass(className) as? MeetCallKitNativeAdapter.Type {
      return adapterType.init()
    }

    return configuration.usesDefaultPayloadAdapter ? MeetCallKitDefaultAdapter() : nil
  }

  private static func resolveClass(_ className: String) -> AnyClass? {
    if let direct = NSClassFromString(className) { return direct }
    guard let executableName = Bundle.main.object(forInfoDictionaryKey: "CFBundleExecutable") as? String else { return nil }
    return NSClassFromString("\(executableName.replacingOccurrences(of: "-", with: "_")).\(className)")
  }
}
