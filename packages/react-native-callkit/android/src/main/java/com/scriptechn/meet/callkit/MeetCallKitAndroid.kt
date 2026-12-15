package com.scriptechn.meet.callkit

import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Native-only entry point for the host's FCM receiver, injected app adapters
 * and the capability's own system surfaces.
 *
 * It is deliberately not an Expo module: JavaScript talks to [MeetCallKitModule],
 * while a killed-app push needs this path. Both reach the same commands and
 * therefore the same state machine.
 */
object MeetCallKitAndroid {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

  /**
   * Routes a high-priority FCM data message through the configured adapter (the
   * host's, or the built-in schema adapter). Call it from the host's
   * `FirebaseMessagingService.onMessageReceived`:
   *
   * ```kotlin
   * override fun onMessageReceived(message: RemoteMessage) {
   *   if (MeetCallKitAndroid.handleRemoteMessage(this, message.data)) return
   *   // …the app's other messages
   * }
   * ```
   *
   * Cancellations are checked first, so an `EndCall` is never mistaken for an
   * invite. Returns true when the message was a call message this module handled.
   */
  fun handleRemoteMessage(context: Context, data: Map<String, String>): Boolean {
    val applicationContext = context.applicationContext
    val adapter = MeetCallKitNativeAdapterResolver.makeAdapter(applicationContext) ?: return false

    adapter.resolveCancelledCall(applicationContext, data)?.let { cancelled ->
      endIncomingCall(applicationContext, cancelled.callId, cancelled.reason)
      return true
    }

    adapter.resolveAnsweredElsewhere(applicationContext, data)?.let { callId ->
      reportAnsweredElsewhere(applicationContext, callId)
      return true
    }

    var handled = false
    adapter.resolveIncomingCall(applicationContext, data) { call ->
      if (call != null) {
        handled = true
        reportIncomingCall(applicationContext, call)
      }
    }
    return handled
  }

  /**
   * Presents an incoming call resolved from a push payload by app policy. Safe
   * to call for a call that is already presented: it is a no-op reporting the
   * existing state.
   */
  fun reportIncomingCall(
    context: Context,
    call: MeetCallKitIncomingCall,
    completion: (Boolean) -> Unit = {},
  ) {
    val applicationContext = context.applicationContext
    scope.launch {
      val presented = runCatching {
        CallCommands.reportIncoming(applicationContext, call.toDescriptor()).snapshot.system != SystemPhase.ENDED
      }.getOrDefault(false)

      runCatching { completion(presented) }
    }
  }

  /** The call ended somewhere else: a remote hangup, another device, or a server failure. */
  fun reportEnded(context: Context, callId: String, reason: String = "remote-ended") {
    TelecomCallCoordinator.initialize(context)
    scope.launch { CallCommands.end(callId, reason) }
  }

  /**
   * The caller cancelled (`EndCall` / `CancelCall`) before this device answered.
   * Ends the ring at once and tombstones the call id, so an invite delivered
   * after its own cancellation never rings.
   */
  fun endIncomingCall(context: Context, callId: String, reason: String = "remote-ended") {
    TelecomCallCoordinator.initialize(context)
    MeetCallKitConfig.initialize(context)
    scope.launch { CallCommands.endIncoming(callId, reason) }
  }

  /** The user answered on another device: stops the ring here, and never a call this device accepted. */
  fun reportAnsweredElsewhere(context: Context, callId: String) {
    TelecomCallCoordinator.initialize(context)
    scope.launch { CallCommands.endIfUnanswered(callId, "answered-elsewhere") }
  }

  fun answerIncomingCall(context: Context, callId: String, completion: () -> Unit = {}) =
    CallCommands.answerFromSurface(context, callId, completion)

  fun endCallFromSystem(context: Context, callId: String, reason: String, completion: () -> Unit = {}) =
    CallCommands.endFromSurface(context, callId, reason, completion)

  fun setMutedFromSystem(callId: String, muted: Boolean, completion: () -> Unit = {}) =
    CallCommands.setMutedFromSurface(callId, muted, completion)

  fun setHeldFromSystem(callId: String, held: Boolean, completion: () -> Unit = {}) =
    CallCommands.setHeldFromSurface(callId, held, completion)

  /** Same SHA-256 → UUIDv5-shaped derivation as iOS and the JS `deriveSystemCallUUID`. */
  fun systemCallUUID(callId: String): String {
    val bytes = java.security.MessageDigest.getInstance("SHA-256").digest(callId.toByteArray(Charsets.UTF_8)).copyOf(16)
    bytes[6] = ((bytes[6].toInt() and 0x0F) or 0x50).toByte()
    bytes[8] = ((bytes[8].toInt() and 0x3F) or 0x80).toByte()
    val hex = bytes.joinToString("") { "%02X".format(it) }
    return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}"
  }
}
