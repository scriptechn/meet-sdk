import Foundation

/**
 * Client end of the Unix domain socket that react-native-webrtc's
 * `ScreenCapturer` listens on.
 *
 * The containing app creates the listening socket at `rtc_SSFD` inside the
 * shared App Group container when `getDisplayMedia()` starts capture. The app
 * opens that listener before presenting its broadcast picker.
 */
final class MeetScreenBroadcastSocketConnection: NSObject {
  /// File name react-native-webrtc's `ScreenCaptureController` binds to.
  static let socketFileName = "rtc_SSFD"

  private let filePath: String
  private var socketHandle: Int32 = -1
  private var inputStream: InputStream?
  private var outputStream: OutputStream?
  private var onClose: (() -> Void)?
  private var isClosed = false
  private let stateLock = NSLock()

  init?(appGroupIdentifier: String) {
    guard let container = FileManager.default
      .containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier) else { return nil }

    filePath = container.appendingPathComponent(Self.socketFileName).path
    super.init()
  }

  /// Connects and opens the streams. `onClose` fires once if the containing app
  /// later closes its side of the connection.
  func open(onClose: @escaping () -> Void) -> Bool {
    stateLock.lock()
    guard !isClosed else {
      stateLock.unlock()
      return false
    }
    self.onClose = onClose
    stateLock.unlock()

    guard connect() else { return false }

    var readStream: Unmanaged<CFReadStream>?
    var writeStream: Unmanaged<CFWriteStream>?
    CFStreamCreatePairWithSocket(kCFAllocatorDefault, socketHandle, &readStream, &writeStream)

    guard let input = readStream?.takeRetainedValue(),
          let output = writeStream?.takeRetainedValue() else {
      closeSocket()
      return false
    }

    stateLock.lock()
    inputStream = input as InputStream
    outputStream = output as OutputStream
    stateLock.unlock()

    for stream in [inputStream, outputStream].compactMap({ $0 }) {
      // The socket is owned by the stream pair from here on, so closing a
      // stream must also close the descriptor.
      stream.setProperty(
        kCFBooleanTrue,
        forKey: Stream.PropertyKey(kCFStreamPropertyShouldCloseNativeSocket as String)
      )
      stream.delegate = self
      stream.schedule(in: .main, forMode: .common)
      stream.open()
    }
    // Both streams now close the native socket. Relinquish the raw descriptor
    // so `close()` cannot accidentally close a later descriptor that reused
    // the same integer after the streams released it.
    socketHandle = -1

    return true
  }

  /// Writes one framed message. Returns the number of bytes accepted, which may
  /// be fewer than requested when the socket buffer is full.
  func write(_ buffer: UnsafePointer<UInt8>, maxLength: Int) -> Int {
    stateLock.lock()
    defer { stateLock.unlock() }
    guard !isClosed, let outputStream, outputStream.hasSpaceAvailable else { return 0 }

    return outputStream.write(buffer, maxLength: maxLength)
  }

  var canWrite: Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return !isClosed && outputStream?.hasSpaceAvailable == true
  }

  var isOpen: Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return !isClosed && outputStream != nil
  }

  func close() {
    close(notifyRemoteClosure: false)
  }

  private func close(notifyRemoteClosure: Bool) {
    stateLock.lock()
    guard !isClosed else {
      stateLock.unlock()
      return
    }
    isClosed = true
    let callback = notifyRemoteClosure ? onClose : nil
    onClose = nil
    stateLock.unlock()

    for stream in [inputStream, outputStream].compactMap({ $0 }) {
      stream.close()
      stream.remove(from: .main, forMode: .common)
      stream.delegate = nil
    }
    inputStream = nil
    outputStream = nil
    closeSocket()

    callback?()
  }

  private func connect() -> Bool {
    let handle = socket(AF_UNIX, SOCK_STREAM, 0)
    guard handle != -1 else { return false }

    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)

    let pathBytes = Array(filePath.utf8)
    // `sun_path` is a fixed C array; anything longer cannot be represented.
    guard pathBytes.count < MemoryLayout.size(ofValue: address.sun_path) else {
      Darwin.close(handle)
      return false
    }
    withUnsafeMutablePointer(to: &address.sun_path) { pointer in
      pointer.withMemoryRebound(to: UInt8.self, capacity: pathBytes.count) { destination in
        destination.update(from: pathBytes, count: pathBytes.count)
      }
    }

    let length = socklen_t(MemoryLayout<sockaddr_un>.size)
    let status = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(handle, $0, length) }
    }

    guard status == 0 else {
      Darwin.close(handle)
      return false
    }

    socketHandle = handle
    return true
  }

  private func closeSocket() {
    guard socketHandle != -1 else { return }

    Darwin.close(socketHandle)
    socketHandle = -1
  }
}

extension MeetScreenBroadcastSocketConnection: StreamDelegate {
  func stream(_ aStream: Stream, handle eventCode: Stream.Event) {
    switch eventCode {
    case .endEncountered, .errorOccurred:
      // The containing app stopped capturing, or the call ended. Either way the
      // broadcast has nowhere to send frames.
      close(notifyRemoteClosure: true)
    default:
      break
    }
  }
}
