import Foundation

/**
 * Generic incoming-call descriptor resolved by injected app policy from a
 * PushKit payload. The capability owns CallKit, but never interprets the app
 * payload or depends on host-app models.
 */
public struct MeetCallKitIncomingCall {
  public let callId: String
  public let displayName: String
  public let handle: String
  public let mediaType: String
  public let opaqueContext: String?

  public init(callId: String, displayName: String, handle: String, mediaType: String, opaqueContext: String? = nil) {
    self.callId = callId
    self.displayName = displayName
    self.handle = handle
    self.mediaType = mediaType
    self.opaqueContext = opaqueContext
  }

  var descriptor: [String: Any] {
    var value: [String: Any] = [
      "callId": callId,
      "displayName": displayName,
      "handle": handle,
      "mediaType": mediaType,
    ]
    if let opaqueContext { value["opaqueContext"] = opaqueContext }
    return value
  }
}

/**
 * A push that says a call is over before this device answered it: the caller
 * cancelled (`EndCall` / `CancelCall`), the server timed the call out, or the
 * callee declined on another device.
 */
public struct MeetCallKitCancelledCall {
  public let callId: String
  /// One of the JS `CallEndReason` values. `remote-ended` for a caller cancel.
  public let reason: String

  public init(callId: String, reason: String = "remote-ended") {
    self.callId = callId
    self.reason = reason
  }
}

public struct MeetCallKitNativeAction {
  public let callId: String
  public let direction: String
  public let type: String
  /// The terminal reason for an `end`, so app policy can choose what to report.
  public let reason: String?
  public let requestedValue: Bool?
  public let opaqueContext: String?

  public init(
    callId: String,
    direction: String,
    type: String,
    reason: String? = nil,
    requestedValue: Bool? = nil,
    opaqueContext: String? = nil
  ) {
    self.callId = callId
    self.direction = direction
    self.type = type
    self.reason = reason
    self.requestedValue = requestedValue
    self.opaqueContext = opaqueContext
  }
}

/**
 * Application policy invoked when a system call action must complete before
 * JavaScript is available. Implementations live in the host app and are selected
 * by class name (`nativeAdapterClass` in the config plugin, which writes
 * `MeetCallKit.nativeAdapterClass` into Info.plist).
 *
 * Every payload method runs **synchronously inside the PushKit callback**, on the
 * main queue: parse, don't fetch. PushKit kills the app if a call is not
 * reported before its completion handler runs.
 */
public protocol MeetCallKitNativeAdapter: AnyObject {
  init()

  /// Turns an invite payload into a call, or `nil` when it is not one.
  func resolveIncomingCall(payload: [AnyHashable: Any], completion: @escaping (MeetCallKitIncomingCall?) -> Void)

  /**
   * The host's authenticated server call for an action taken while JavaScript is
   * not running — most importantly a decline from the lock screen, so the caller
   * stops ringing at once. Call `completion(true)` when it was delivered.
   */
  func perform(action: MeetCallKitNativeAction, completion: @escaping (Bool) -> Void)

  /**
   * The call a PushKit payload says the user answered on another device, or
   * `nil` when the payload is anything else. Ends the call here only while it is
   * still unanswered on this device.
   */
  func resolveAnsweredElsewhere(payload: [AnyHashable: Any]) -> String?

  /**
   * The call a PushKit payload says is over — an `EndCall` / `CancelCall` push —
   * or `nil` when the payload is anything else. Ends the call unconditionally,
   * so a killed iPhone never keeps ringing for a caller who already hung up.
   */
  func resolveCancelledCall(payload: [AnyHashable: Any]) -> MeetCallKitCancelledCall?
}

public extension MeetCallKitNativeAdapter {
  func resolveAnsweredElsewhere(payload: [AnyHashable: Any]) -> String? { nil }
  func resolveCancelledCall(payload: [AnyHashable: Any]) -> MeetCallKitCancelledCall? { nil }
}
