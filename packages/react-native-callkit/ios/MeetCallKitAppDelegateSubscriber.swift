import ExpoModulesCore
import UIKit

/** Starts PushKit at every app launch, including a background VoIP launch. */
public final class MeetCallKitAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    VoipPushCoordinator.shared.start()
    return false
  }
}
