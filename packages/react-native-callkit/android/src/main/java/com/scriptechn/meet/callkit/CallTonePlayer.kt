package com.scriptechn.meet.callkit

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.util.Log
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/**
 * The looping comfort tone played while every other member of a call is on hold.
 *
 * **It belongs here, next to the audio session, and not in a general-purpose app
 * audio player.** A media player publishes with media audio attributes, so
 * Android routes it to the media stream: during a call the tone came out of the
 * loudspeaker while the conversation was on the earpiece or a headset, and it
 * competed with Telecom for routing. `USAGE_VOICE_COMMUNICATION` puts it in the
 * call's own stream, so it follows whatever endpoint Telecom has selected and
 * changes with it, for free.
 *
 * The tone is synthesised rather than bundled. It is the standard 425 Hz
 * comfort tone, one second on and three off, and generating it keeps this module
 * free of any app asset — which is what lets the module stay publishable.
 * `AudioTrack` in static mode also means stopping is a direct call on the track
 * rather than the release of a refcounted shared object, so a stop is a stop.
 */
internal object CallTonePlayer {
  private const val TAG = "MeetCallKit"
  private const val SAMPLE_RATE = 8_000
  private const val FADE_SECONDS = 0.02
  private const val AMPLITUDE = 0.25

  /**
   * The two call tones, as the telephony conventions define them.
   *
   * `hold` is the 425 Hz comfort tone. `ringback` is the North American
   * dual-tone 440 + 480 Hz on a two-on / four-off cadence — the sound a caller
   * expects while the far end is ringing, and deliberately distinct from the
   * hold tone so the two are never confused.
   */
  private enum class Tone(val frequencies: List<Double>, val onSeconds: Double, val offSeconds: Double, val loops: Boolean = true) {
    HOLD(listOf(425.0), 1.0, 3.0),
    RINGBACK(listOf(440.0, 480.0), 2.0, 4.0),

    /** Played once when a call ends. 425 Hz, short, and unmistakably terminal. */
    END(listOf(425.0), 0.25, 0.15, loops = false),
  }

  /**
   * The one-shot cue that marks a member leaving while the call goes on: two
   * short blips stepping down, 620 Hz then 440 Hz, 120 ms each. Pitched away
   * from the 425 Hz family so it is never mistaken for the end tone, and short
   * so it reads as "someone left" rather than as something happening to the
   * call itself. A frequency of 0 is a rest.
   */
  private val PEER_LEFT_SEGMENTS = listOf(620.0 to 0.12, 0.0 to 0.04, 440.0 to 0.12)

  private val lock = Any()
  private var track: AudioTrack? = null
  private var playing: Tone? = null

  /**
   * The cue has its own track so it never touches `playing` or `track`: the
   * hold tone keeps looping underneath it when a held member leaves.
   */
  private var cueTrack: AudioTrack? = null

  /**
   * Plays the call-ended tone once.
   *
   * It shares this player, and therefore the call's audio stream, because it is
   * call audio like the others — the app's general player routed it to the
   * media stream, so it came out of the loudspeaker while the call was on the
   * earpiece. Any looping tone is stopped first: a call that ends while on hold
   * must not leave the hold tone running underneath.
   */
  fun playEndTone() {
    synchronized(lock) {
      stop()
      start(Tone.END)
    }
  }

  /**
   * Plays the member-left cue once, over whatever tone is looping. Call audio
   * like the others, so it goes out on the call's stream and follows Telecom's
   * endpoint. It never stops or restarts the looping tone.
   */
  fun playPeerLeftTone() {
    synchronized(lock) {
      releaseCue()

      runCatching {
        val samples = buildCueSamples(PEER_LEFT_SEGMENTS)
        val audioTrack = buildTrack(samples.size * 2)

        audioTrack.write(samples, 0, samples.size)
        // Static mode never reports completion on its own; the marker at the
        // last frame is what lets the track be released once it has played.
        audioTrack.setNotificationMarkerPosition(samples.size)
        audioTrack.setPlaybackPositionUpdateListener(
          object : AudioTrack.OnPlaybackPositionUpdateListener {
            override fun onMarkerReached(finished: AudioTrack) {
              synchronized(lock) { if (cueTrack === finished) releaseCue() }
            }

            override fun onPeriodicNotification(unused: AudioTrack) {}
          },
        )
        audioTrack.play()

        cueTrack = audioTrack
      }.onFailure { error ->
        Log.e(TAG, "Unable to play the member-left cue", error)
        cueTrack = null
      }
    }
  }

  private fun releaseCue() {
    val audioTrack = cueTrack ?: return

    cueTrack = null
    runCatching {
      audioTrack.pause()
      audioTrack.flush()
      audioTrack.stop()
    }
    runCatching { audioTrack.release() }
  }

  /** `tone` is `"hold"`, `"ringback"`, or anything else to stop. One tone at a time. */
  fun setTone(tone: String?) {
    val next = when (tone) {
      "hold" -> Tone.HOLD
      "ringback" -> Tone.RINGBACK
      else -> null
    }

    synchronized(lock) {
      if (next == playing) return

      stop()
      playing = next
      next?.let(::start)
    }
  }

  private fun start(tone: Tone) {
    if (track != null) return

    runCatching {
      val samples = buildToneSamples(tone)
      val audioTrack = buildTrack(samples.size * 2)

      audioTrack.write(samples, 0, samples.size)

      if (tone.loops) audioTrack.setLoopPoints(0, samples.size, -1)

      audioTrack.play()

      track = audioTrack
    }.onFailure { error ->
      Log.e(TAG, "Unable to start the call hold tone", error)
      track = null
    }
  }

  /** A static track on the call's own stream, sized for exactly one buffer. */
  private fun buildTrack(sizeInBytes: Int): AudioTrack =
    AudioTrack.Builder()
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build(),
      )
      .setAudioFormat(
        AudioFormat.Builder()
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setSampleRate(SAMPLE_RATE)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build(),
      )
      .setTransferMode(AudioTrack.MODE_STATIC)
      .setBufferSizeInBytes(sizeInBytes)
      .build()

  private fun stop() {
    playing = null

    val audioTrack = track ?: return

    track = null
    runCatching {
      audioTrack.pause()
      audioTrack.flush()
      audioTrack.stop()
    }
    runCatching { audioTrack.release() }
  }

  /**
   * One full cycle: a faded burst followed by silence. The fades are what stop
   * the loop clicking at the seam, and summing the frequencies is what makes a
   * ringback sound like a ringback rather than a plain beep.
   */
  private fun buildToneSamples(tone: Tone): ShortArray {
    val toneFrames = (SAMPLE_RATE * tone.onSeconds).toInt()
    val silenceFrames = (SAMPLE_RATE * tone.offSeconds).toInt()
    val samples = ShortArray(toneFrames + silenceFrames)

    renderBurst(tone.frequencies, samples, 0, toneFrames)

    return samples
  }

  /**
   * A sequence of bursts, each its own faded segment, for a multi-note cue.
   * Each pair is frequency to seconds; a frequency of 0 is a rest.
   */
  private fun buildCueSamples(segments: List<Pair<Double, Double>>): ShortArray {
    val frames = segments.map { (_, seconds) -> (SAMPLE_RATE * seconds).toInt() }
    val samples = ShortArray(frames.sum())
    var offset = 0

    segments.zip(frames).forEach { (segment, count) ->
      if (segment.first > 0) renderBurst(listOf(segment.first), samples, offset, count)
      offset += count
    }

    return samples
  }

  private fun renderBurst(frequencies: List<Double>, samples: ShortArray, offset: Int, toneFrames: Int) {
    val fadeFrames = (SAMPLE_RATE * FADE_SECONDS).toInt().coerceAtLeast(1)
    val gain = AMPLITUDE / frequencies.size

    for (frame in 0 until toneFrames) {
      val envelope = (min(frame, min(toneFrames - frame - 1, fadeFrames)).toDouble() / fadeFrames).coerceIn(0.0, 1.0)
      val value = frequencies.sumOf { sin(2.0 * PI * it * frame / SAMPLE_RATE) } * gain * envelope

      samples[offset + frame] = (value * Short.MAX_VALUE).toInt().toShort()
    }
  }
}
