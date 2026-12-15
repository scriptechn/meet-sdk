import Foundation

/**
 * Implemented by the app delegate of an app that adopts the UIKit scene life
 * cycle. Under that life cycle the app's JavaScript starts when a scene
 * connects, but a VoIP push that wakes a terminated app connects none, and a
 * call answered from the lock screen still needs the app's session layer to
 * join it. The call manager asks the host to start its runtime then.
 */
public protocol MeetCallKitRuntimeHost: AnyObject {
  /// Starts the app's runtime without a scene. Must be idempotent.
  func startRuntimeForCallWithoutScene()
}
