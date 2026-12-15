import AVFoundation
import Foundation
import os

/// The call tones' unified-log channel. A dedicated subsystem lets a host app's support tooling collect it from an
/// OS-log snapshot; `NSLog` writes at the default level with no subsystem.
private let toneLog = Logger(subsystem: "com.scriptechn.meet.callkit", category: "tones")

/// The looping comfort tone played while every other member of a call is on hold.
///
/// **It belongs here, next to the audio session, and not in a general-purpose app
/// audio player.** CallKit owns the call's `AVAudioSession`; a separate player
/// that configures its own session takes the route away from the call, which is
/// exactly what CallKit ownership forbids. `AVAudioPlayer` created here plays into the session
/// as CallKit has already configured it, so the tone follows the call's route —
/// earpiece, speaker or Bluetooth — and follows it across a route change without
/// being told.
///
/// The tone is synthesised rather than bundled: it is the standard 425 Hz comfort
/// tone, one second on and three off, and generating it keeps this module free of
/// any app asset, which is what lets it stay publishable.
internal final class CallTonePlayer {
  static let shared = CallTonePlayer()

  /// The two call tones, as the telephony conventions define them.
  ///
  /// `hold` is the 425 Hz comfort tone. `ringback` is the North American
  /// dual-tone 440 + 480 Hz on a two-on / four-off cadence — what a caller
  /// expects while the far end rings, and deliberately distinct from the hold
  /// tone so the two are never confused.
  private enum Tone: String {
    case hold
    case ringback
    /// Played once when a call ends. 425 Hz, short, and unmistakably terminal.
    case end

    var frequencies: [Double] { self == .ringback ? [440, 480] : [425] }
    var onSeconds: Double {
      switch self {
      case .hold: return 1
      case .ringback: return 2
      case .end: return 0.25
      }
    }
    var offSeconds: Double {
      switch self {
      case .hold: return 3
      case .ringback: return 4
      case .end: return 0.15
      }
    }
    var loops: Bool { self != .end }
  }

  /// The one-shot cue that marks a member leaving while the call goes on.
  ///
  /// Two short blips stepping down, 620 Hz then 440 Hz, 120 ms each. It is
  /// pitched away from the 425 Hz family so it can never be mistaken for the
  /// end tone, and it is short so it reads as "someone left" rather than as
  /// something happening to the call itself.
  private static let peerLeftSegments: [(frequency: Double, seconds: Double)] = [
    (620, 0.12), (0, 0.04), (440, 0.12),
  ]

  private let queue = DispatchQueue(label: "meet.callkit.tone")
  private var player: AVAudioPlayer?
  private var playing: Tone?
  /// The cue has its own player so it never touches `playing` or `player`: the
  /// hold tone keeps looping underneath it when a held member leaves.
  private var cuePlayer: AVAudioPlayer?

  private init() {}

  /// Plays the call-ended tone once.
  ///
  /// It shares this player, and therefore the call's audio session, because it
  /// is call audio like the others. Any looping tone is stopped first: a call
  /// that ends while on hold must not leave the hold tone running underneath.
  func playEndTone() {
    queue.async {
      self.stop()
      self.setPlaying(.end)
      self.start(.end)
    }
  }

  /// Plays the member-left cue once, over whatever tone is looping.
  ///
  /// It is call audio like the others, so it plays into CallKit's session and
  /// follows the call route. It never stops or restarts the looping tone, and it
  /// is never retried by `audioSessionDidActivate`: a cue that missed its
  /// moment is stale, not pending.
  func playPeerLeftTone() {
    queue.async {
      self.cuePlayer?.stop()
      self.cuePlayer = nil

      do {
        let player = try AVAudioPlayer(data: Self.makeCueFile(Self.peerLeftSegments))

        player.numberOfLoops = 0
        player.volume = 1.0
        player.prepareToPlay()
        player.play()

        self.cuePlayer = player
      } catch {
        toneLog.error("Unable to play the member-left cue: \(error.localizedDescription, privacy: .public)")
      }
    }
  }

  /// CallKit has just activated the call's audio session.
  ///
  /// A tone asked for before that moment made no sound: `AVAudioPlayer.play()`
  /// on an inactive session reports success and stays silent. `setTone` is
  /// edge-triggered, so nothing ever asked again and the outgoing ringback was
  /// silent for the whole of the dialing period — the hold tone was never
  /// affected because it can only start mid-call, long after activation.
  ///
  /// Restarting here is the retry that was missing. It is a no-op when no tone
  /// is playing, which is every call that is not dialing.
  func audioSessionDidActivate() {
    queue.async {
      guard let playing = self.playing else { return }

      self.player?.stop()
      self.player = nil
      self.start(playing)
    }
  }

  /// `tone` is `"hold"`, `"ringback"`, or anything else to stop. One tone at a time.
  func setTone(_ tone: String?) {
    queue.async {
      let next = tone.flatMap(Tone.init(rawValue:))

      guard next != self.playing else { return }

      self.stop()
      self.setPlaying(next)

      if let next { self.start(next) }
    }
  }

  /// The only writer of `playing`, so the audio-session coordinator always
  /// learns when the ringback starts and stops. See
  /// `CallAudioSessionCoordinator.applyAudioUnitPolicy` for why it cares.
  private func setPlaying(_ tone: Tone?) {
    playing = tone
    CallAudioSessionCoordinator.shared.setRingbackPlaying(tone == .ringback)
  }

  private func start(_ tone: Tone) {
    guard player == nil else { return }

    do {
      let player = try AVAudioPlayer(data: Self.makeToneFile(tone))

      // Negative means loop forever. The session is CallKit's; nothing here
      // activates or configures it.
      player.numberOfLoops = tone.loops ? -1 : 0
      // The hold tone sits under live call audio, so it stays quiet. Ringback
      // and the end tone are the only thing playing, and a `.voiceChat` session
      // on the earpiece is already attenuated, so 0.25 was inaudible.
      player.volume = tone == .hold ? 0.25 : 1.0
      player.prepareToPlay()
      player.play()

      self.player = player
    } catch {
      toneLog.error("Unable to start the call hold tone: \(error.localizedDescription, privacy: .public)")
      player = nil
    }
  }

  private func stop() {
    setPlaying(nil)
    player?.stop()
    player = nil
  }

  // MARK: - Tone synthesis

  /// How hard the waveform is driven into `tanh`. 1.0 is almost no shaping;
  /// beyond ~4 the tone starts sounding buzzy rather than like a ringback.
  private static let SATURATION = 3.0
  private static let sampleRate = 8_000
  private static let fadeSeconds = 0.02

  /// One full cycle as a little-endian 16-bit mono WAV. The fades stop the loop
  /// clicking at the seam; summing the frequencies is what makes a ringback
  /// sound like a ringback rather than a plain beep.
  private static func makeToneFile(_ tone: Tone) -> Data {
    let toneFrames = Int(Double(sampleRate) * tone.onSeconds)
    let silenceFrames = Int(Double(sampleRate) * tone.offSeconds)
    var samples = [Int16](repeating: 0, count: toneFrames + silenceFrames)

    renderBurst(tone.frequencies, into: &samples, from: 0, frames: toneFrames)

    return wavFile(samples: samples)
  }

  /// A sequence of bursts, each its own faded segment; a frequency of 0 is a
  /// rest. This is what a multi-note cue needs and a looping tone does not.
  private static func makeCueFile(_ segments: [(frequency: Double, seconds: Double)]) -> Data {
    let frames = segments.map { Int(Double(sampleRate) * $0.seconds) }
    var samples = [Int16](repeating: 0, count: frames.reduce(0, +))
    var offset = 0

    for (segment, count) in zip(segments, frames) {
      if segment.frequency > 0 { renderBurst([segment.frequency], into: &samples, from: offset, frames: count) }
      offset += count
    }

    return wavFile(samples: samples)
  }

  private static func renderBurst(_ frequencies: [Double], into samples: inout [Int16], from offset: Int, frames toneFrames: Int) {
    let fadeFrames = max(Int(Double(sampleRate) * fadeSeconds), 1)
    let gain = 1.0 / Double(frequencies.count)

    for frame in 0..<toneFrames {
      let ramp = Double(min(frame, min(toneFrames - frame - 1, fadeFrames))) / Double(fadeFrames)
      let envelope = min(max(ramp, 0), 1)
      let sum = frequencies.reduce(0.0) { $0 + sin(2 * .pi * $1 * Double(frame) / Double(sampleRate)) } * gain
      // Soft saturation, then the envelope.
      //
      // The peak was already at full scale and the player is already at full
      // volume, so there is no headroom left to make this louder the ordinary
      // way. What there IS is headroom in *average* level: a pure sine spends
      // most of its time far below its peak (its RMS is ~3 dB down), and
      // loudness follows RMS, not peak. `tanh` rounds the tops of the waveform
      // instead of raising them, which lifts the average while the peak stays
      // exactly where it was — no clipping, and nothing outside this function
      // changes. It also warms the tone with odd harmonics, which land in the
      // band the ear is most sensitive to and the earpiece reproduces best.
      let shaped = tanh(sum * SATURATION) / tanh(SATURATION)
      let value = shaped * envelope
      // The old conversion used Swift's trapping `Int16(_: Double)` with the
      // peak sitting exactly on 32767.0 — any rounding above it would have
      // crashed the app. Clamping costs nothing and removes that edge entirely.
      let scaled = (value * Double(Int16.max)).rounded()

      samples[offset + frame] = Int16(min(max(scaled, Double(Int16.min)), Double(Int16.max)))
    }
  }

  private static func wavFile(samples: [Int16]) -> Data {
    let dataBytes = samples.count * MemoryLayout<Int16>.size
    var data = Data(capacity: 44 + dataBytes)

    func appendASCII(_ value: String) { data.append(contentsOf: Array(value.utf8)) }
    func appendUInt32(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
    func appendUInt16(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }

    appendASCII("RIFF")
    appendUInt32(UInt32(36 + dataBytes))
    appendASCII("WAVE")
    appendASCII("fmt ")
    appendUInt32(16)
    appendUInt16(1) // PCM
    appendUInt16(1) // mono
    appendUInt32(UInt32(sampleRate))
    appendUInt32(UInt32(sampleRate * 2)) // byte rate
    appendUInt16(2) // block align
    appendUInt16(16) // bits per sample
    appendASCII("data")
    appendUInt32(UInt32(dataBytes))

    for sample in samples {
      withUnsafeBytes(of: sample.littleEndian) { data.append(contentsOf: $0) }
    }

    return data
  }
}
