package com.scriptechn.meet.callkit

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Generic CallStyle action receiver. PendingIntents remain executable while
 * JavaScript is not running, so incoming-call controls cannot depend on React.
 *
 * Answer is not handled here: it has to open the app, and a receiver run by a
 * notification action may not start an activity. It goes to
 * [IncomingCallActivity] instead (`CallNotificationPresenter.answerIntent`).
 */
class CallNotificationActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val callId = intent.getStringExtra(EXTRA_CALL_ID) ?: return
    // Telecom work is asynchronous. Keep this broadcast alive until the
    // native transaction has been submitted; otherwise Android may reclaim a
    // background process between tapping an action and handoff to Telecom.
    val pendingResult = goAsync()
    val finish = { pendingResult.finish() }
    when (intent.action) {
      ACTION_DECLINE, ACTION_END -> MeetCallKitAndroid.endCallFromSystem(
        context,
        callId,
        if (intent.action == ACTION_DECLINE) "declined" else "local-ended",
        finish,
      )
      ACTION_MUTE -> MeetCallKitAndroid.setMutedFromSystem(
        callId,
        muted = intent.requestedValueOrFinish(finish) ?: return,
        completion = finish,
      )
      ACTION_HOLD -> MeetCallKitAndroid.setHeldFromSystem(
        callId,
        held = intent.requestedValueOrFinish(finish) ?: return,
        completion = finish,
      )
      else -> finish()
    }
  }

  companion object {
    const val EXTRA_CALL_ID = "meet.callkit.call-id"
    const val EXTRA_REQUESTED_VALUE = "meet.callkit.requested-value"
    const val ACTION_DECLINE = "meet.callkit.DECLINE"
    const val ACTION_END = "meet.callkit.END"
    const val ACTION_MUTE = "meet.callkit.MUTE"
    const val ACTION_HOLD = "meet.callkit.HOLD"
  }

  private fun Intent.requestedValueOrFinish(finish: () -> Unit): Boolean? {
    if (!hasExtra(EXTRA_REQUESTED_VALUE)) {
      finish()
      return null
    }

    return getBooleanExtra(EXTRA_REQUESTED_VALUE, false)
  }
}
