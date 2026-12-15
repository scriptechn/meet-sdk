import CoreImage
import CoreMedia
import Foundation
import ReplayKit

/**
 * Encodes ReplayKit sample buffers into the framing react-native-webrtc's
 * `ScreenCapturer` expects and writes them to the shared socket.
 *
 * The wire format is fixed by the reader side: a CFHTTPMessage whose
 * `Content-Length`, `Buffer-Width`, `Buffer-Height` and `Buffer-Orientation`
 * headers describe a body that `CIImage(data:)` can decode. Frames are dropped
 * rather than queued while a previous one is still being written — a broadcast
 * must never build a backlog, because ReplayKit terminates an extension that
 * falls behind or exceeds its 50 MB memory limit.
 */
final class MeetScreenBroadcastSampleUploader {
  /// Downscale target for the long edge. Full-resolution device frames are far
  /// larger than any call needs and are the main driver of the extension's
  /// memory and CPU budget.
  private static let maximumLongEdge: CGFloat = 1280
  private static let jpegQuality: CGFloat = 0.7

  private let connection: MeetScreenBroadcastSocketConnection
  private let serialQueue = DispatchQueue(label: "meet.callkit.broadcast.upload")
  private let context = CIContext(options: [.useSoftwareRenderer: false])
  private let stateLock = NSLock()

  private var isUploading = false

  init(connection: MeetScreenBroadcastSocketConnection) {
    self.connection = connection
  }

  func upload(_ sampleBuffer: CMSampleBuffer) {
    guard connection.canWrite, beginUpload() else { return }
    guard let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
      finishUpload()
      return
    }

    let orientation = orientation(of: sampleBuffer)
    // ReplayKit owns the sample buffer and only guarantees it for the duration
    // of processSampleBuffer. Prepare an owned Data value synchronously, then
    // let the serial queue perform only the potentially blocking socket write.
    guard let message = message(for: imageBuffer, orientation: orientation),
          let data = CFHTTPMessageCopySerializedMessage(message)?.takeRetainedValue() as Data? else {
      finishUpload()
      return
    }

    serialQueue.async { [weak self] in
      guard let self else { return }
      defer { self.finishUpload() }

      self.write(data)
    }
  }

  private func beginUpload() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }

    guard !isUploading else { return false }
    isUploading = true
    return true
  }

  private func finishUpload() {
    stateLock.lock()
    isUploading = false
    stateLock.unlock()
  }

  private func message(for imageBuffer: CVImageBuffer, orientation: CGImagePropertyOrientation) -> CFHTTPMessage? {
    CVPixelBufferLockBaseAddress(imageBuffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(imageBuffer, .readOnly) }

    let image = CIImage(cvPixelBuffer: imageBuffer)
    let scale = min(
      1,
      Self.maximumLongEdge / max(image.extent.width, image.extent.height)
    )
    let scaled = scale < 1
      ? image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
      : image

    guard let colorSpace = image.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB),
          let body = context.jpegRepresentation(
            of: scaled,
            colorSpace: colorSpace,
            options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: Self.jpegQuality]
          ) else { return nil }

    let message = CFHTTPMessageCreateResponse(kCFAllocatorDefault, 200, nil, kCFHTTPVersion1_1).takeRetainedValue()
    CFHTTPMessageSetHeaderFieldValue(message, "Content-Length" as CFString, String(body.count) as CFString)
    CFHTTPMessageSetHeaderFieldValue(message, "Buffer-Width" as CFString, String(Int(scaled.extent.width)) as CFString)
    CFHTTPMessageSetHeaderFieldValue(message, "Buffer-Height" as CFString, String(Int(scaled.extent.height)) as CFString)
    CFHTTPMessageSetHeaderFieldValue(message, "Buffer-Orientation" as CFString, String(orientation.rawValue) as CFString)
    CFHTTPMessageSetBody(message, body as CFData)

    return message
  }

  /// Writes the whole message, tolerating partial writes when the socket buffer
  /// fills up mid-frame. Giving up on a partial frame would desynchronise the
  /// reader's framing, so this only stops when the socket is gone.
  private func write(_ data: Data) {
    var offset = 0

    while offset < data.count {
      let written = data.withUnsafeBytes { raw -> Int in
        guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return -1 }
        return connection.write(base.advanced(by: offset), maxLength: data.count - offset)
      }

      if written < 0 { return }
      if written == 0 {
        // A zero-length write means either backpressure or that the app closed
        // its listener while this frame was in flight. Stop permanently for a
        // closed socket; only bounded backpressure should yield and retry.
        guard connection.isOpen else { return }
        Thread.sleep(forTimeInterval: 0.005)
        continue
      }

      offset += written
    }
  }

  private func orientation(of sampleBuffer: CMSampleBuffer) -> CGImagePropertyOrientation {
    let attachment = CMGetAttachment(
      sampleBuffer,
      key: RPVideoSampleOrientationKey as CFString,
      attachmentModeOut: nil
    ) as? NSNumber

    return attachment.flatMap { CGImagePropertyOrientation(rawValue: $0.uint32Value) } ?? .up
  }
}
