import ReplayKit
import UIKit

/**
 * Presents the system broadcast picker for this app's own upload extension.
 *
 * react-native-webrtc ships `ScreenCapturePickerView` for the same purpose, but
 * it is a legacy view manager whose `show` method reaches for
 * `self.bridge.uiManager`, which does not exist under the New Architecture.
 * Owning the picker here keeps it working and reduces the JavaScript surface to
 * a single function call instead of a hidden view plus a ref.
 *
 * `RPSystemBroadcastPickerView` still has no public API to open the sheet
 * programmatically, so the button it renders is located and activated. The
 * view must be in a window for that to take effect, so it is attached with zero
 * effective size and removed once the sheet has been requested.
 */
enum ScreenBroadcastPicker {
  /// Info.plist key react-native-webrtc also reads to find the extension.
  private static let extensionBundleIdKey = "RTCScreenSharingExtension"
  private static let appGroupIdentifierKey = "RTCAppGroupIdentifier"
  private static var pendingWaiter: ScreenBroadcastStartWaiter?
  private static let confirmationTimeout: TimeInterval = 30

  @MainActor
  static func presentAndWaitForBroadcast() async -> Bool {
    guard let extensionBundleId = Bundle.main
      .object(forInfoDictionaryKey: extensionBundleIdKey) as? String,
      let appGroupIdentifier = Bundle.main
        .object(forInfoDictionaryKey: appGroupIdentifierKey) as? String,
      let window = keyWindow() else { return false }

    return await withCheckedContinuation { continuation in
      pendingWaiter?.complete(false)

      let waiter = ScreenBroadcastStartWaiter(
        notificationName: "\(appGroupIdentifier).meet-callkit.screen-broadcast.started",
        timeout: confirmationTimeout
      ) { started in
        pendingWaiter = nil
        continuation.resume(returning: started)
      }
      pendingWaiter = waiter

      let picker = RPSystemBroadcastPickerView(
        frame: CGRect(x: 0, y: 0, width: 1, height: 1)
      )
      picker.preferredExtension = extensionBundleId
      // The call already owns the microphone through CallKit; the broadcast
      // must not capture a second audio source.
      picker.showsMicrophoneButton = false
      picker.isUserInteractionEnabled = false
      picker.accessibilityElementsHidden = true
      picker.alpha = 0.01
      window.addSubview(picker)

      guard let button = findButton(in: picker) else {
        picker.removeFromSuperview()
        waiter.complete(false)
        return
      }

      waiter.start()
      button.sendActions(for: .touchUpInside)

      // The system sheet is requested asynchronously from this tap, so the
      // view only has to outlive the current run-loop turn.
      DispatchQueue.main.async { picker.removeFromSuperview() }
    }
  }

  /// The button is a direct subview on current releases, but has moved deeper in
  /// past iOS versions, so this searches the whole subtree.
  private static func findButton(in view: UIView) -> UIButton? {
    if let button = view as? UIButton { return button }

    for subview in view.subviews {
      if let button = findButton(in: subview) { return button }
    }
    return nil
  }

  @MainActor
  private static func keyWindow() -> UIWindow? {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first { $0.isKeyWindow }
  }
}

/**
 * ReplayKit's picker has no completion callback. The upload extension is the
 * only authority that knows the user actually pressed "Start Broadcast", so it
 * posts a Darwin notification across the process boundary. A bounded timeout
 * covers picker cancellation, for which ReplayKit publishes no event.
 */
@MainActor
private final class ScreenBroadcastStartWaiter {
  private let notificationName: CFNotificationName
  private let timeout: TimeInterval
  private let completion: (Bool) -> Void
  private var timeoutWorkItem: DispatchWorkItem?
  private var isComplete = false

  init(
    notificationName: String,
    timeout: TimeInterval,
    completion: @escaping (Bool) -> Void
  ) {
    self.notificationName = CFNotificationName(notificationName as CFString)
    self.timeout = timeout
    self.completion = completion
  }

  func start() {
    let observer = Unmanaged.passUnretained(self).toOpaque()
    CFNotificationCenterAddObserver(
      CFNotificationCenterGetDarwinNotifyCenter(),
      observer,
      { _, observer, _, _, _ in
        guard let observer else { return }
        let waiter = Unmanaged<ScreenBroadcastStartWaiter>
          .fromOpaque(observer)
          .takeUnretainedValue()
        Task { @MainActor in waiter.complete(true) }
      },
      notificationName.rawValue,
      nil,
      .deliverImmediately
    )

    let workItem = DispatchWorkItem { [weak self] in
      self?.complete(false)
    }
    timeoutWorkItem = workItem
    DispatchQueue.main.asyncAfter(deadline: .now() + timeout, execute: workItem)
  }

  func complete(_ started: Bool) {
    guard !isComplete else { return }

    isComplete = true
    timeoutWorkItem?.cancel()
    timeoutWorkItem = nil
    CFNotificationCenterRemoveObserver(
      CFNotificationCenterGetDarwinNotifyCenter(),
      Unmanaged.passUnretained(self).toOpaque(),
      notificationName,
      nil
    )
    completion(started)
  }

  deinit {
    timeoutWorkItem?.cancel()
    CFNotificationCenterRemoveObserver(
      CFNotificationCenterGetDarwinNotifyCenter(),
      Unmanaged.passUnretained(self).toOpaque(),
      notificationName,
      nil
    )
  }
}
