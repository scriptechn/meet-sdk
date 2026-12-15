import Foundation
import ReplayKit

/**
 * Broadcast upload extension principal class.
 *
 * ReplayKit runs this in its own process with a hard 50 MB memory limit, so it
 * deliberately does nothing but forward video sample buffers to the containing
 * app over the shared App Group socket. Audio is ignored: the call's microphone
 * is owned by CallKit and WebRTC in the app process, and mixing broadcast audio
 * in would fight it.
 *
 * The App Group identifier is read from the extension's own Info.plist so the
 * value stays owned by the config plugin rather than hard-coded here.
 */
open class MeetScreenBroadcastHandler: RPBroadcastSampleHandler {
  private static let appGroupInfoKey = "MeetCallKitAppGroupIdentifier"
  private static let connectionRetryInterval = DispatchTimeInterval.milliseconds(100)
  private static let connectionTimeout: TimeInterval = 10

  private var connection: MeetScreenBroadcastSocketConnection?
  private var uploader: MeetScreenBroadcastSampleUploader?
  private var connectionTimer: DispatchSourceTimer?
  private var connectionDeadline: DispatchTime?
  private var frameCount = 0

  override public func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
    guard let appGroupIdentifier = Bundle.main.object(forInfoDictionaryKey: Self.appGroupInfoKey) as? String,
          let connection = MeetScreenBroadcastSocketConnection(appGroupIdentifier: appGroupIdentifier) else {
      finish(reason: "Screen sharing is not configured for this build.")
      return
    }

    self.connection = connection
    uploader = MeetScreenBroadcastSampleUploader(connection: connection)
    frameCount = 0
    openConnection()
  }

  /**
   * ReplayKit and the containing app are separate processes. The app creates
   * react-native-webrtc's listening socket before opening the picker, but
   * process scheduling can still make the listener visible a little later.
   * Retrying here is the real cross-process connection boundary, not a
   * substitute for lifecycle synchronization.
   */
  private func openConnection() {
    let queue = DispatchQueue(label: "meet.callkit.broadcast.connect")
    let timer = DispatchSource.makeTimerSource(queue: queue)

    connectionTimer = timer
    connectionDeadline = .now() + Self.connectionTimeout
    timer.schedule(
      deadline: .now(),
      repeating: Self.connectionRetryInterval,
      leeway: .milliseconds(50)
    )
    timer.setEventHandler { [weak self] in
      guard let self else { return }

      if self.connection?.open(onClose: { [weak self] in
        // The app closed its end: the call ended, or the user stopped sharing
        // from inside the app. Ending the broadcast keeps the system indicator
        // consistent with what the call is actually sending.
        self?.finish(reason: "Screen sharing ended.")
      }) == true {
        // ReplayKit has started, but the app must not publish the track until
        // the extension can actually reach react-native-webrtc's socket.
        if let appGroupIdentifier = Bundle.main.object(
          forInfoDictionaryKey: Self.appGroupInfoKey
        ) as? String {
          self.postStartedNotification(appGroupIdentifier: appGroupIdentifier)
        }
        self.cancelConnectionTimer()
        return
      }

      if let deadline = self.connectionDeadline, DispatchTime.now() >= deadline {
        self.cancelConnectionTimer()
        self.finish(reason: "Could not connect to the call.")
      }
    }
    timer.resume()
  }

  override public func processSampleBuffer(
    _ sampleBuffer: CMSampleBuffer,
    with sampleBufferType: RPSampleBufferType
  ) {
    guard sampleBufferType == .video else { return }

    // ReplayKit commonly delivers 30 or 60 fps. A 10–20 fps screen share is
    // smoother than saturating the extension with JPEG work and matches the
    // upstream Jitsi integration's deliberate frame sampling.
    frameCount += 1
    if frameCount % 3 == 0 {
      uploader?.upload(sampleBuffer)
    }
  }

  override public func broadcastFinished() {
    cancelConnectionTimer()
    uploader = nil
    connection?.close()
    connection = nil
  }

  private func finish(reason: String) {
    cancelConnectionTimer()
    let error = NSError(
      domain: "meet.callkit.broadcast",
      code: -1,
      userInfo: [NSLocalizedDescriptionKey: reason]
    )
    finishBroadcastWithError(error)
  }

  private func cancelConnectionTimer() {
    connectionTimer?.cancel()
    connectionTimer = nil
    connectionDeadline = nil
  }

  private func postStartedNotification(appGroupIdentifier: String) {
    let name = CFNotificationName(
      "\(appGroupIdentifier).meet-callkit.screen-broadcast.started" as CFString
    )
    CFNotificationCenterPostNotification(
      CFNotificationCenterGetDarwinNotifyCenter(),
      name,
      nil,
      nil,
      true
    )
  }
}
