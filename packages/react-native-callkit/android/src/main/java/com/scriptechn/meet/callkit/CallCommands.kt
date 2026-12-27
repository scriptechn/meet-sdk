package com.scriptechn.meet.callkit

import android.content.Context
import android.content.Intent
import android.telecom.DisconnectCause
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

/**
 * The command surface of the call capability, shared by JavaScript, the
 * notification receiver, the lock-screen activity and the app's native adapter.
 *
 * Four rules hold for everything in this file, and each of them replaces a class
 * of bug rather than a single defect:
 *
 * 1. Every command is keyed by `callId` and idempotent, and returns the current
 *    snapshot. Re-issuing one is a no-op, never an error.
 * 2. Single-flight is **per `callId`**, so a command for call B is never
 *    blocked by, queued behind, or rejected because of call A.
 * 3. [end] is total. It succeeds with no record, when already ended, and while
 *    the call is still being established. Teardown cannot be skipped.
 * 4. Cleanup is unconditional and happens at exactly one place: the transition
 *    that makes a record `ENDED`. Timers, notifications, Telecom sessions and
 *    single-flight entries are all released there, for that `callId` only.
 */
object CallCommands {
  private const val ADAPTER_TIMEOUT_MS = 7_000L

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
  private val singleFlight = ConcurrentHashMap<String, Mutex>()
  private val ringingTimers = ConcurrentHashMap<String, Job>()

  init {
    CallRegistry.addListener(::onTransition)
  }

  // MARK: - Creation

  /**
   * Presents an incoming call. A VoIP push, an FCM data message and a socket
   * event all land here, and a second arrival for one `callId` is a no-op that
   * returns the existing snapshot.
   */
  suspend fun reportIncoming(context: Context, descriptor: Map<String, Any?>): CommandOutcome =
    present(context, descriptor, direction = "incoming", phase = SystemPhase.RINGING)

  suspend fun startOutgoing(context: Context, descriptor: Map<String, Any?>): CommandOutcome =
    present(context, descriptor, direction = "outgoing", phase = SystemPhase.DIALING)

  /**
   * Joins a call the server has already confirmed. One idempotent command covers
   * all three cases so no caller has to branch — branching here is what produced
   * the "Telecom could not prepare this joined call" failure.
   */
  suspend fun join(context: Context, descriptor: Map<String, Any?>): CommandOutcome {
    val callId = requireCallId(descriptor)
    val existing = CallRegistry.get(callId)

    return when {
      // Nobody is being rung, so there is nothing to time out: the person may stay on the
      // pre-join screen for as long as they like.
      existing == null || existing.system == SystemPhase.ENDED ->
        present(context, descriptor, direction = "outgoing", phase = SystemPhase.DIALING, timesOut = false)

      existing.system == SystemPhase.RINGING && existing.isIncoming ->
        answer(callId) ?: CommandOutcome(existing, false)

      // Already presented or already accepted: nothing to do.
      else -> CommandOutcome(existing, false)
    }
  }

  private suspend fun present(
    context: Context,
    descriptor: Map<String, Any?>,
    direction: String,
    phase: SystemPhase,
    timesOut: Boolean = true,
  ): CommandOutcome {
    val callId = requireCallId(descriptor)

    return withCall(callId) {
      TelecomCallCoordinator.initialize(context)
      MeetCallKitConfig.initialize(context)

      // The server already ended this call — its cancellation outran the
      // invite. Recorded straight to `ENDED`, so it is observable and never rings.
      if (direction == "incoming") {
        CancelledCallLedger.reason(callId)?.let { cancelledReason ->
          val created = CallRegistry.create(descriptor, direction, SystemPhase.REPORTED)
          if (!created.changed) return@withCall created
          CallDiagnostics.record(callId, "present", "suppressed: cancelled before presentation")
          return@withCall endLocked(callId, cancelledReason) ?: created
        }
      }

      val created = CallRegistry.create(descriptor, direction, phase)
      if (!created.changed) return@withCall created

      if (!TelecomCallCoordinator.addCall(context, created.snapshot)) {
        return@withCall endLocked(callId, "failed") ?: created
      }

      if (timesOut) {
        armRingingTimer(callId)
      } else if (!TelecomCallCoordinator.activate(callId)) {
        // Android ends a call that stays "dialing" for two minutes, and a patient may wait longer
        CallDiagnostics.record(callId, "telecom.activate", "refused")
      }
      CallRegistry.get(callId)?.let { CommandOutcome(it, true) } ?: created
    }
  }

  // MARK: - Answer

  /** Answers a ringing call on behalf of the app: the join button, or a notification action. */
  suspend fun answer(callId: String): CommandOutcome? = withCall(callId) { answerLocked(callId) }

  private suspend fun answerLocked(callId: String): CommandOutcome? {
    val record = CallRegistry.get(callId) ?: return null
    if (record.system != SystemPhase.RINGING) return CommandOutcome(record, false)

    if (!TelecomCallCoordinator.answer(callId)) {
      CallDiagnostics.record(callId, "telecom.answer", "refused")
      return endLocked(callId, "failed")
    }

    return CallRegistry.setSystem(callId, SystemPhase.ACCEPTED)
  }

  // MARK: - Termination

  /**
   * Total termination. Writing the registry is the commit point; everything else
   * — Telecom, notifications, timers, single-flight entries — is released by the
   * cleanup that transition triggers.
   */
  suspend fun end(callId: String, reason: String): CommandOutcome? = withCall(callId) { endLocked(callId, reason) }

  private fun endLocked(callId: String, reason: String): CommandOutcome? =
    CallRegistry.setSystem(callId, SystemPhase.ENDED, reason)

  /**
   * The server ended this call before this device answered it — a caller
   * cancel (`EndCall` / `CancelCall`) by socket or push. Ends it unconditionally
   * and tombstones its id, so an invite delivered after its own cancellation is
   * never presented.
   */
  suspend fun endIncoming(callId: String, reason: String): CommandOutcome? {
    CancelledCallLedger.record(callId, reason)
    return end(callId, reason)
  }

  /**
   * The user answered this call on another of their devices. Ends it here only
   * while it is still unanswered on this device: the call itself goes on, so a
   * device that has accepted it — it may be in the same call — is left alone.
   * Decided under the per-call lock, so it cannot interleave with a local answer.
   */
  suspend fun endIfUnanswered(callId: String, reason: String): CommandOutcome? = withCall(callId) {
    val record = CallRegistry.get(callId) ?: return@withCall null

    if (record.system != SystemPhase.REPORTED && record.system != SystemPhase.RINGING) {
      return@withCall CommandOutcome(record, false)
    }

    endLocked(callId, reason)
  }

  /**
   * Termination that originates in the OS or in a failed Telecom session. It
   * deliberately does not take the per-call lock: it can run while a command for
   * the same call is in flight, and the registry write is already atomic and
   * idempotent.
   */
  fun endFromSystem(callId: String, reason: String) {
    CallRegistry.setSystem(callId, SystemPhase.ENDED, reason)
  }

  // MARK: - Session, media flags and display

  /**
   * The session layer's only write. `JOINED` is the single edge that promotes
   * the system call to connected — neither this module nor the registry ever
   * reports a call connected on the session layer's behalf.
   */
  suspend fun setSession(callId: String, phase: SessionPhase): CommandOutcome? = withCall(callId) {
    val record = CallRegistry.get(callId) ?: return@withCall null
    if (record.system.isTerminal) return@withCall CommandOutcome(record, false)

    if (phase == SessionPhase.JOINED && record.system != SystemPhase.ACCEPTED) {
      // An answered incoming call is already active in Telecom, and a joined one since it was
      // presented. An outgoing call becomes active here, and only here.
      if (!record.isIncoming) TelecomCallCoordinator.activate(callId)
      CallRegistry.setSystem(callId, SystemPhase.ACCEPTED)
    }

    CallRegistry.setSession(callId, phase)
  }

  suspend fun setHeld(callId: String, held: Boolean): CommandOutcome? = withCall(callId) {
    val record = CallRegistry.get(callId) ?: return@withCall null
    if (record.system.isTerminal || record.isHeld == held) return@withCall CommandOutcome(record, false)

    if (!TelecomCallCoordinator.setHeld(callId, held)) {
      CallDiagnostics.record(callId, "telecom.set-held", "refused")
      return@withCall CommandOutcome(record, false)
    }

    CallRegistry.setHeld(callId, held)
  }

  /**
   * Telecom exposes mute as an observable that a self-managed call cannot set,
   * and the microphone belongs to the media engine, so the record is the single
   * source of truth that the notification and JavaScript both render.
   */
  fun setMuted(callId: String, muted: Boolean): CommandOutcome? = CallRegistry.setMuted(callId, muted)

  fun setDisplay(callId: String, displayName: String, handle: String?): CommandOutcome? =
    CallRegistry.setDisplay(callId, displayName, handle)

  suspend fun requestAudioRoute(callId: String, routeId: String): Boolean =
    TelecomCallCoordinator.requestRoute(callId, routeId)

  // MARK: - Operating-system callbacks

  /** Telecom asked the app to answer, from a headset button or another system surface. */
  suspend fun onSystemAnswer(callId: String) {
    CallRegistry.setSystem(callId, SystemPhase.ACCEPTED)
    bringApplicationToForeground(callId)
  }

  suspend fun onSystemDisconnect(callId: String, cause: DisconnectCause) {
    val reason = endReason(cause)
    endFromSystem(callId, reason)
    notifyAdapter(callId, reason)
  }

  fun onSystemHold(callId: String, held: Boolean) {
    CallRegistry.setHeld(callId, held)
  }

  fun onSystemMute(callId: String, muted: Boolean) {
    CallRegistry.setMuted(callId, muted)
  }

  /** A system surface ended the call: notification, lock-screen activity or Telecom UI. */
  fun endFromSurface(context: Context, callId: String, reason: String, completion: () -> Unit = {}) {
    TelecomCallCoordinator.initialize(context)
    scope.launch {
      try {
        end(callId, reason)
        notifyAdapter(callId, reason)
      } finally {
        runCatching(completion)
      }
    }
  }

  /** A system surface answered the call: notification action or lock-screen activity. */
  fun answerFromSurface(context: Context, callId: String, completion: () -> Unit = {}) {
    TelecomCallCoordinator.initialize(context)
    scope.launch {
      try {
        if (answer(callId)?.changed == true) bringApplicationToForeground(callId)
      } finally {
        runCatching(completion)
      }
    }
  }

  fun setMutedFromSurface(callId: String, muted: Boolean, completion: () -> Unit = {}) {
    setMuted(callId, muted)
    runCatching(completion)
  }

  fun setHeldFromSurface(callId: String, held: Boolean, completion: () -> Unit = {}) {
    scope.launch {
      try {
        setHeld(callId, held)
      } finally {
        runCatching(completion)
      }
    }
  }

  // MARK: - Transition fan-out and cleanup

  /**
   * The one place a transition becomes visible outside the registry, and the one
   * place a terminal record releases its resources.
   */
  private fun onTransition(transition: CallTransition) {
    CallEventRelay.emit("onCallTransition", transition.toMap())

    val record = transition.snapshot
    val context = TelecomCallCoordinator.context() ?: return

    when (record.system) {
      SystemPhase.ENDED -> cleanup(context, record.callId)

      SystemPhase.RINGING -> if (transition.kind == "created") CallNotificationPresenter.showRinging(context, record)

      SystemPhase.ACCEPTED, SystemPhase.DIALING -> {
        ringingTimers.remove(record.callId)?.cancel()
        // Promotion swaps channels without ever leaving the call without a valid
        // notification; a later mute/hold/display change only re-renders.
        if (transition.kind == "system") {
          CallNotificationPresenter.promote(context, record)
        } else {
          CallNotificationPresenter.showOngoing(context, record)
        }
        TelecomCallCoordinator.emitAudioState()
      }

      SystemPhase.REPORTED -> Unit
    }
  }

  private fun cleanup(context: Context, callId: String) {
    ringingTimers.remove(callId)?.cancel()
    CallNotificationPresenter.cancelAll(context, callId)
    // The ongoing notification of a live call is a foreground-service
    // notification, so it is torn down by stopping (or re-targeting) the
    // service, not by cancelling an id.
    CallForegroundService.onCallEnded(context, callId)
    singleFlight.remove(callId)
    scope.launch {
      TelecomCallCoordinator.disconnect(callId, CallRegistry.get(callId)?.endReason ?: "local-ended")
      TelecomCallCoordinator.emitAudioState()
    }
  }

  private fun armRingingTimer(callId: String) {
    val timer = scope.launch {
      delay(MeetCallKitConfig.ringingTimeoutMs)
      end(callId, "unanswered")
    }
    ringingTimers.put(callId, timer)?.cancel()
    // The call can end while the timer is being installed.
    if (CallRegistry.get(callId)?.system?.isTerminal != false) ringingTimers.remove(callId)?.cancel()
  }

  /**
   * Lets the app perform its authenticated server-side rejection while
   * JavaScript is not running, so the caller stops ringing immediately instead
   * of waiting out the ringing timeout. When JavaScript *is* running it owns that
   * message, and this is skipped.
   */
  private suspend fun notifyAdapter(callId: String, reason: String) {
    if (reason != "declined" && reason != "local-ended" && reason != "unanswered") return
    if (CallEventRelay.hasSubscribers()) return

    val context = TelecomCallCoordinator.context() ?: return
    val record = CallRegistry.get(callId) ?: return
    val adapter = MeetCallKitNativeAdapterResolver.makeAdapter(context) ?: return

    val handled = withTimeoutOrNull(ADAPTER_TIMEOUT_MS) {
      suspendCancellableCoroutine { continuation ->
        adapter.perform(
          context,
          MeetCallKitNativeAction(
            callId = callId,
            direction = record.direction,
            type = "end",
            reason = reason,
            opaqueContext = record.opaqueContext,
          ),
        ) { succeeded -> if (continuation.isActive) continuation.resume(succeeded) }
      }
    }
    CallDiagnostics.record(callId, "adapter.end", if (handled == true) "ok" else "unhandled")
  }

  private fun bringApplicationToForeground(callId: String) {
    val context = TelecomCallCoordinator.context() ?: return
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return

    intent
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      .putExtra(IncomingCallActivity.EXTRA_CALL_ID, callId)
    runCatching { context.startActivity(intent) }
  }

  /**
   * Per-`callId` single flight. `withLock` releases in a `finally`, and the
   * entry itself is dropped by [cleanup] once the call is terminal.
   */
  private suspend fun <T> withCall(callId: String, block: suspend () -> T): T =
    singleFlight.getOrPut(callId) { Mutex() }.withLock { block() }

  private fun requireCallId(descriptor: Map<String, Any?>): String =
    (descriptor["callId"] as? String)?.trim()?.takeIf(String::isNotEmpty)
      ?: throw CallDescriptorException("callId is required.")

  private fun endReason(cause: DisconnectCause): String = when (cause.code) {
    DisconnectCause.REJECTED -> "declined"
    DisconnectCause.MISSED -> "unanswered"
    DisconnectCause.REMOTE -> "remote-ended"
    DisconnectCause.LOCAL -> "local-ended"
    else -> "failed"
  }
}
