package com.scriptechn.meet.callkit

import android.content.Context
import android.media.AudioManager

/**
 * Click feedback for in-call controls that cannot disturb the call.
 *
 * This deliberately uses the platform's own sound-effect path instead of an
 * app-owned player. `playSoundEffect` never requests audio focus, never touches
 * the audio session, mode or route, and is already gated by the system
 * touch-sounds setting and by silent/vibrate mode — which is precisely the
 * behaviour expected from a phone app. Playing the same click through an
 * expo-audio player would call `setAudioMode`, and that takes the call's audio
 * session away from Telecom.
 */
internal object CallFeedbackPlayer {
  @Volatile private var effectsLoaded = false

  fun play(context: Context) {
    val audioManager = context.getSystemService(AudioManager::class.java) ?: return

    // The platform loads sound effects lazily. Without this the first click of
    // a process is silent.
    if (!effectsLoaded) {
      effectsLoaded = true
      runCatching { audioManager.loadSoundEffects() }
    }

    runCatching { audioManager.playSoundEffect(AudioManager.FX_KEY_CLICK) }
  }
}
