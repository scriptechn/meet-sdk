import AVFAudio
import Foundation
#if canImport(NitroWebRTCSPI)
import NitroWebRTCSPI
#endif

/// The category configuration the call module applies, once per call, while the
/// session is still inactive. Handed to the media engine so its own
/// reconfigurations produce the same category instead of a competing one.
public struct MeetCallKitAudioConfiguration {
  public let category: AVAudioSession.Category
  public let mode: AVAudioSession.Mode
  public let options: AVAudioSession.CategoryOptions

  /// `playAndRecord` + `voiceChat`, Bluetooth HFP/A2DP and AirPlay allowed, and
  /// deliberately **never** `.defaultToSpeaker`: it is a category option, so
  /// honouring a later earpiece selection would need a category change, and a
  /// category change clears the active output override. Speaker is always an
  /// explicit `overrideOutputAudioPort(.speaker)`. `videoChat` is avoided for
  /// the same reason — it implies `defaultToSpeaker`.
  public static let call = MeetCallKitAudioConfiguration(
    category: .playAndRecord,
    mode: .voiceChat,
    options: [.allowBluetoothHFP, .allowBluetoothA2DP, .allowAirPlay]
  )
}

/**
 * How the call module hands CallKit's audio session to whatever WebRTC engine
 * the host links — **without** this package linking one.
 *
 * CallKit is the only activation authority while a managed call exists: the
 * engine must run with `useManualAudio = true`, never call `setActive` itself,
 * and start its audio unit only when CallKit's `provider(_:didActivate:)` is
 * forwarded to it. That forwarding is this protocol.
 *
 * Resolution order (see `MeetCallKitAudio.current`):
 *
 * 1. A handoff the host registered with `MeetCallKitAudio.register(_:)`.
 * 2. **NitroWebRTC** through `NitroWebRTCSPI.shared` — when the SPI module is
 *    importable at build time *and* Nitro's core is linked at runtime.
 * 3. **Any Chromium `RTCAudioSession`** found at runtime by Objective-C lookup —
 *    `react-native-webrtc` (JitsiWebRTC), LiveKit, or Nitro's own binary when the
 *    SPI is not importable from this pod. No symbol is linked.
 * 4. None: CallKit still activates the session; no engine is told.
 *
 * Exactly one handoff is used per process, so an activation is never forwarded
 * twice (RTCAudioSession counts activations).
 */
public protocol MeetCallKitAudioSessionHandoff: AnyObject {
  /// Short engine name for diagnostics.
  var engineName: String { get }
  /// Puts the engine in manual-audio mode and publishes `configuration` as its
  /// own, so any engine-initiated reconfigure matches the call's category.
  func prepareForCallKit(_ configuration: MeetCallKitAudioConfiguration)
  /// Applies `configuration` to the (inactive) session through the engine.
  func applyConfiguration(_ configuration: MeetCallKitAudioConfiguration)
  func audioSessionDidActivate(_ session: AVAudioSession)
  func audioSessionDidDeactivate(_ session: AVAudioSession)
  /// Permission for the engine to run its voice-processing audio unit. Not
  /// session activation.
  func setAudioEnabled(_ enabled: Bool)
  /// Runs `body` while holding the engine's configuration lock, so a route
  /// override never interleaves with an engine reconfigure.
  func withConfigurationLock(_ body: () throws -> Void) rethrows
}

public extension MeetCallKitAudioSessionHandoff {
  func applyConfiguration(_ configuration: MeetCallKitAudioConfiguration) {
    MeetCallKitAudio.applyDirectly(configuration)
  }

  func withConfigurationLock(_ body: () throws -> Void) rethrows {
    try body()
  }
}

/// Registry of the audio-session handoff.
public enum MeetCallKitAudio {
  private static let lock = NSLock()
  private static var registered: MeetCallKitAudioSessionHandoff?
  private static var detected: MeetCallKitAudioSessionHandoff?
  private static var didDetect = false

  /**
   * Registers the host's own handoff, replacing auto-detection. Call it early —
   * from `application(_:didFinishLaunchingWithOptions:)` — and before the first
   * call. Pass `nil` to return to auto-detection.
   */
  public static func register(_ handoff: MeetCallKitAudioSessionHandoff?) {
    lock.lock()
    registered = handoff
    lock.unlock()
    handoff?.prepareForCallKit(.call)
  }

  /// The handoff in effect. Never nil: a no-op handoff stands in when no engine is linked.
  public static var current: MeetCallKitAudioSessionHandoff {
    lock.lock()
    defer { lock.unlock() }

    if let registered { return registered }
    if !didDetect {
      detected = detect()
      didDetect = true
    }
    return detected ?? NoEngineAudioSessionHandoff.shared
  }

  private static func detect() -> MeetCallKitAudioSessionHandoff? {
    #if canImport(NitroWebRTCSPI)
    // The SPI facade is always importable when the product is linked, but its
    // provider exists only when Nitro's core is too.
    if NSClassFromString("NitroWebRTCSPIBootstrap") != nil {
      return NitroWebRTCAudioSessionHandoff()
    }
    #endif

    let prefix = (MeetCallKitConfiguration.shared.snapshot()["rtcClassPrefix"] as? String) ?? ""
    return RTCAudioSessionDynamicHandoff.make(classPrefix: prefix)
      ?? (prefix.isEmpty ? nil : RTCAudioSessionDynamicHandoff.make(classPrefix: ""))
  }

  /// Applies the category straight to `AVAudioSession`. Used when no engine is
  /// linked, or the engine exposes no configuration entry point.
  public static func applyDirectly(_ configuration: MeetCallKitAudioConfiguration) {
    try? AVAudioSession.sharedInstance().setCategory(
      configuration.category,
      mode: configuration.mode,
      options: configuration.options
    )
  }
}

// MARK: - No engine

final class NoEngineAudioSessionHandoff: MeetCallKitAudioSessionHandoff {
  static let shared = NoEngineAudioSessionHandoff()

  let engineName = "none"

  func prepareForCallKit(_ configuration: MeetCallKitAudioConfiguration) {}
  func audioSessionDidActivate(_ session: AVAudioSession) {}
  func audioSessionDidDeactivate(_ session: AVAudioSession) {}
  func setAudioEnabled(_ enabled: Bool) {}
}

// MARK: - Chromium RTCAudioSession, found at runtime

/**
 * Drives a Chromium `RTCAudioSession` purely through the Objective-C runtime, so
 * this pod builds and links with no WebRTC framework at all and works with
 * whichever one the host ships (react-native-webrtc's JitsiWebRTC, LiveKit's,
 * or NitroWebRTC's binary).
 *
 * Every selector is checked with `responds(to:)` before use; a missing one makes
 * that single step a no-op instead of an unrecognized-selector crash.
 */
final class RTCAudioSessionDynamicHandoff: MeetCallKitAudioSessionHandoff {
  let engineName: String
  private let session: NSObject
  private let configurationClass: NSObject.Type?

  private init(session: NSObject, configurationClass: NSObject.Type?, engineName: String) {
    self.session = session
    self.configurationClass = configurationClass
    self.engineName = engineName
  }

  static func make(classPrefix: String) -> RTCAudioSessionDynamicHandoff? {
    guard let sessionClass = NSClassFromString("\(classPrefix)RTCAudioSession") as? NSObject.Type else { return nil }

    let sharedSelector = NSSelectorFromString("sharedInstance")
    guard sessionClass.responds(to: sharedSelector),
          let shared = (sessionClass as AnyObject).perform(sharedSelector)?.takeUnretainedValue() as? NSObject else {
      return nil
    }

    return RTCAudioSessionDynamicHandoff(
      session: shared,
      configurationClass: NSClassFromString("\(classPrefix)RTCAudioSessionConfiguration") as? NSObject.Type,
      engineName: "\(classPrefix)RTCAudioSession"
    )
  }

  func prepareForCallKit(_ configuration: MeetCallKitAudioConfiguration) {
    withConfigurationLock {
      setBool("useManualAudio", setter: "setUseManualAudio:", true)
    }
    publishWebRTCConfiguration(configuration)
  }

  func applyConfiguration(_ configuration: MeetCallKitAudioConfiguration) {
    withConfigurationLock {
      setBool("useManualAudio", setter: "setUseManualAudio:", true)

      // `-[RTCAudioSession setConfiguration:error:]` applies the category,
      // mode, options *and* WebRTC's preferred sample rate / IO buffer duration.
      let selector = NSSelectorFromString("setConfiguration:error:")
      if let rtcConfiguration = makeRTCConfiguration(configuration),
         let method = class_getInstanceMethod(type(of: session), selector) {
        typealias SetConfiguration = @convention(c) (AnyObject, Selector, AnyObject, OpaquePointer?) -> ObjCBool
        let invoke = unsafeBitCast(method_getImplementation(method), to: SetConfiguration.self)
        if invoke(session, selector, rtcConfiguration, nil).boolValue { return }
      }

      MeetCallKitAudio.applyDirectly(configuration)
    }
  }

  func audioSessionDidActivate(_ session: AVAudioSession) {
    perform("audioSessionDidActivate:", with: session)
  }

  func audioSessionDidDeactivate(_ session: AVAudioSession) {
    perform("audioSessionDidDeactivate:", with: session)
  }

  func setAudioEnabled(_ enabled: Bool) {
    withConfigurationLock {
      setBool("isAudioEnabled", setter: "setIsAudioEnabled:", enabled)
    }
  }

  func withConfigurationLock(_ body: () throws -> Void) rethrows {
    let lockSelector = NSSelectorFromString("lockForConfiguration")
    let unlockSelector = NSSelectorFromString("unlockForConfiguration")
    let canLock = session.responds(to: lockSelector) && session.responds(to: unlockSelector)

    if canLock { _ = session.perform(lockSelector) }
    defer { if canLock { _ = session.perform(unlockSelector) } }
    try body()
  }

  // MARK: - Runtime helpers

  private func perform(_ selectorName: String, with argument: AnyObject) {
    let selector = NSSelectorFromString(selectorName)
    guard session.responds(to: selector) else { return }
    _ = session.perform(selector, with: argument)
  }

  private func setBool(_ key: String, setter: String, _ value: Bool) {
    guard session.responds(to: NSSelectorFromString(setter)) else { return }
    session.setValue(NSNumber(value: value), forKey: key)
  }

  private func makeRTCConfiguration(_ configuration: MeetCallKitAudioConfiguration) -> NSObject? {
    guard let configurationClass else { return nil }

    let rtcConfiguration = configurationClass.init()
    guard rtcConfiguration.responds(to: NSSelectorFromString("setCategory:")),
          rtcConfiguration.responds(to: NSSelectorFromString("setMode:")),
          rtcConfiguration.responds(to: NSSelectorFromString("setCategoryOptions:")) else { return nil }

    rtcConfiguration.setValue(configuration.category.rawValue, forKey: "category")
    rtcConfiguration.setValue(configuration.mode.rawValue, forKey: "mode")
    rtcConfiguration.setValue(NSNumber(value: configuration.options.rawValue), forKey: "categoryOptions")
    return rtcConfiguration
  }

  /// `+[RTCAudioSessionConfiguration setWebRTCConfiguration:]`: WebRTC
  /// reconfigures the session from its own audio-unit lifecycle, and must
  /// produce the call's category when it does, not a competing one that would
  /// drop the current route.
  private func publishWebRTCConfiguration(_ configuration: MeetCallKitAudioConfiguration) {
    guard let configurationClass, let rtcConfiguration = makeRTCConfiguration(configuration) else { return }

    let selector = NSSelectorFromString("setWebRTCConfiguration:")
    guard configurationClass.responds(to: selector) else { return }
    _ = (configurationClass as AnyObject).perform(selector, with: rtcConfiguration)
  }
}

// MARK: - NitroWebRTC SPI

#if canImport(NitroWebRTCSPI)
/**
 * Hands CallKit's session to NitroWebRTC through its Chromium-free SPI:
 * `NitroWebRTCSPI.shared.notifyAudioSessionDidActivate(_:)` /
 * `notifyAudioSessionDidDeactivate(_:)` / `setAudioPlayoutAndRecordingEnabled(_:)`.
 *
 * Going through the SPI rather than Chromium's `RTCAudioSession` directly keeps
 * Nitro's own `HybridAudioSession` bookkeeping (session-active flag, interruption
 * and route observers) in step with CallKit. Manual-audio mode and the shared
 * category are still set on Chromium's `RTCAudioSession` when its class can be
 * found, because Nitro forwards an activation to Chromium only while
 * `useManualAudio` is on.
 */
final class NitroWebRTCAudioSessionHandoff: MeetCallKitAudioSessionHandoff {
  let engineName = "NitroWebRTCSPI"
  private let chromium = RTCAudioSessionDynamicHandoff.make(classPrefix: "")

  func prepareForCallKit(_ configuration: MeetCallKitAudioConfiguration) {
    chromium?.prepareForCallKit(configuration)
  }

  func applyConfiguration(_ configuration: MeetCallKitAudioConfiguration) {
    if let chromium {
      chromium.applyConfiguration(configuration)
    } else {
      MeetCallKitAudio.applyDirectly(configuration)
    }
  }

  func audioSessionDidActivate(_ session: AVAudioSession) {
    NitroWebRTCSPI.shared.notifyAudioSessionDidActivate(session)
  }

  func audioSessionDidDeactivate(_ session: AVAudioSession) {
    NitroWebRTCSPI.shared.notifyAudioSessionDidDeactivate(session)
  }

  func setAudioEnabled(_ enabled: Bool) {
    NitroWebRTCSPI.shared.setAudioPlayoutAndRecordingEnabled(enabled)
  }

  func withConfigurationLock(_ body: () throws -> Void) rethrows {
    if let chromium {
      try chromium.withConfigurationLock(body)
    } else {
      try body()
    }
  }
}
#endif
