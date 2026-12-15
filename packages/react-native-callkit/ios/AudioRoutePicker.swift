import AVKit
import UIKit

/**
 * Presents the system audio route picker for the live call.
 *
 * It exists because the app cannot move a call from a hands-free Bluetooth
 * device to the receiver by itself. The only public API for that is
 * `setPreferredInput(builtInMic)`, and with a Bluetooth HFP device connected
 * iOS reads it as "clear the preference" and routes straight back to the
 * device — `userPreferredInputPort = (null), clearUserPreferredInputPort = YES`
 * in the system log, then `bluetoothd: Initiating SCO connection`, on every
 * attempt. The speaker override and a Bluetooth selection are
 * honoured; only the receiver is unreachable. The system picker switches through
 * the path CallKit's own audio button uses, which does reach it, so whenever an
 * external device is connected the route control opens this instead of the app's
 * list.
 *
 * Nothing here touches the session. The user's choice arrives as an ordinary
 * route change, and `CallAudioSessionCoordinator` adopts it like a choice made
 * from CallKit's button.
 *
 * `AVRoutePickerView` has no public API to open its sheet, so the button it
 * renders is located and activated — the same approach as
 * `ScreenBroadcastPicker`. The view stays alive while the sheet is up, because
 * the sheet is presented by it, and leaves the window when the sheet closes.
 */
@MainActor
final class AudioRoutePicker: NSObject, AVRoutePickerViewDelegate {
  static let shared = AudioRoutePicker()

  private lazy var picker: AVRoutePickerView = {
    let view = AVRoutePickerView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
    view.delegate = self
    view.isUserInteractionEnabled = false
    view.accessibilityElementsHidden = true
    view.alpha = 0.01
    return view
  }()

  /// Returns false when the sheet could not be requested, so the caller can fall
  /// back to its own list instead of leaving the control inert.
  func present() -> Bool {
    guard let window = Self.keyWindow() else { return false }

    if picker.superview !== window { window.addSubview(picker) }

    guard let button = Self.findButton(in: picker) else {
      picker.removeFromSuperview()
      return false
    }

    button.sendActions(for: .touchUpInside)
    return true
  }

  nonisolated func routePickerViewDidEndPresentingRoutes(_ routePickerView: AVRoutePickerView) {
    Task { @MainActor in routePickerView.removeFromSuperview() }
  }

  /// The button is a direct subview on current releases, but system pickers have
  /// moved theirs deeper before, so this searches the whole subtree.
  private static func findButton(in view: UIView) -> UIButton? {
    if let button = view as? UIButton { return button }

    for subview in view.subviews {
      if let button = findButton(in: subview) { return button }
    }
    return nil
  }

  private static func keyWindow() -> UIWindow? {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first { $0.isKeyWindow }
  }
}
