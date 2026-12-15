package com.scriptechn.meet.callkit

import android.app.Activity
import android.content.res.ColorStateList
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Capability-owned lock-screen surface. It displays only the generic call
 * descriptor, never application contacts, payloads, or media implementation.
 */
class IncomingCallActivity : Activity() {
  private var callId: String? = null
  private var isAnswering = false
  private val transitionListener: (CallTransition) -> Unit = { transition ->
    val record = transition.snapshot
    if (record.callId == callId &&
      record.system != SystemPhase.RINGING &&
      (!isAnswering || record.system == SystemPhase.ENDED)
    ) {
      runOnUiThread(::finishCallActivity)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    callId = intent.getStringExtra(EXTRA_CALL_ID)
    val call = callId?.let { CallRegistry.get(it) }
    if (call == null || !call.isIncoming || call.system != SystemPhase.RINGING) {
      finishCallActivity()
      return
    }
    // The component may be accidentally exported by a host manifest. Validate
    // the internal call state before allowing it to wake or appear over the keyguard.
    configureWindowForLockScreen()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      window.setHideOverlayWindows(true)
    }
    window.statusBarColor = Color.TRANSPARENT
    window.navigationBarColor = Color.TRANSPARENT
    CallRegistry.addListener(transitionListener)
    setContentView(content(call))
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
      findViewById<View>(android.R.id.content).filterTouchesWhenObscured = true
    }

    if (intent.action == ACTION_ANSWER) {
      answerAndOpenApplication()
    }
  }

  /**
   * The activity is `singleInstance`, so the ringing notification's Answer
   * arrives here, not in a new instance, while this screen is already up (the
   * full-screen intent showed it). Ignoring it left the call ringing.
   */
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    if (intent.action != ACTION_ANSWER) return
    val id = intent.getStringExtra(EXTRA_CALL_ID) ?: return

    // Another call's Answer: this screen keeps showing its own call, and is
    // visible, so the app may still be brought forward for the answered one.
    if (id == callId) answerAndOpenApplication() else MeetCallKitAndroid.answerIncomingCall(this, id)
  }

  override fun onResume() {
    super.onResume()
    val system = callId?.let { CallRegistry.get(it) }?.system
    if (system != SystemPhase.RINGING && (!isAnswering || system == SystemPhase.ENDED)) finishCallActivity()
  }

  override fun onBackPressed() {
    callId?.let { MeetCallKitAndroid.endCallFromSystem(this, it, "declined") }
    finishCallActivity()
  }

  override fun onDestroy() {
    CallRegistry.removeListener(transitionListener)
    super.onDestroy()
  }

  private fun content(call: CallRecord): FrameLayout = FrameLayout(this).apply {
    background = GradientDrawable(
      GradientDrawable.Orientation.TL_BR,
      intArrayOf(Color.rgb(34, 25, 65), Color.rgb(10, 12, 27)),
    )

    addView(View(context).apply {
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
      setBackgroundColor(Color.argb(92, 0, 0, 0))
    })

    addView(LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.TOP or Gravity.CENTER_HORIZONTAL,
      ).apply { topMargin = dp(100) }
      addView(avatar(call.displayName))
      addView(TextView(context).apply {
        text = call.displayName
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 28f)
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        layoutParams = LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(16) }
      })
      addView(TextView(context).apply {
        text = if (call.isVideo) MeetCallKitConfig.label("incomingVideoCallTitle", "Incoming video call") else MeetCallKitConfig.label("incomingAudioCallTitle", "Incoming audio call")
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
        gravity = Gravity.CENTER
        layoutParams = LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(8) }
      })
    })

    addView(LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
      ).apply { bottomMargin = dp(64) }
      addView(circleAction(android.R.drawable.ic_menu_close_clear_cancel, Color.rgb(244, 67, 54), MeetCallKitConfig.label("declineLabel", "Decline")).apply {
        setOnClickListener {
          callId?.let { MeetCallKitAndroid.endCallFromSystem(this@IncomingCallActivity, it, "declined") }
          finishCallActivity()
        }
      })
      addView(View(context), LinearLayout.LayoutParams(dp(100), 0))
      addView(circleAction(android.R.drawable.ic_menu_call, Color.rgb(76, 175, 80), MeetCallKitConfig.label("answerLabel", "Answer")).apply {
        setOnClickListener {
          answerAndOpenApplication()
        }
      })
    })
  }

  private fun avatar(displayName: String): FrameLayout {
    val size = dp(140)
    return FrameLayout(this).apply {
      layoutParams = LinearLayout.LayoutParams(size, size)
      background = GradientDrawable(
        GradientDrawable.Orientation.TL_BR,
        intArrayOf(Color.rgb(142, 36, 170), Color.rgb(206, 147, 216)),
      ).apply { shape = GradientDrawable.OVAL }
      clipToOutline = true
      addView(TextView(context).apply {
        layoutParams = FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        )
        gravity = Gravity.CENTER
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 32f)
        typeface = Typeface.DEFAULT_BOLD
        text = initials(displayName)
      })
    }
  }

  private fun circleAction(icon: Int, color: Int, label: String): FrameLayout = FrameLayout(this).apply {
    val size = dp(70)
    layoutParams = LinearLayout.LayoutParams(size, size)
    contentDescription = label
    isClickable = true
    isFocusable = true
    foreground = RippleDrawable(
      ColorStateList.valueOf(Color.argb(51, 255, 255, 255)),
      null,
      GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(Color.WHITE) },
    )
    addView(View(context).apply {
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
      background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(color) }
    })
    addView(ImageView(context).apply {
      layoutParams = FrameLayout.LayoutParams(dp(36), dp(36), Gravity.CENTER)
      setImageResource(icon)
      setColorFilter(Color.WHITE)
    })
  }

  private fun initials(name: String): String {
    val parts = name.trim().split(Regex("\\s+")).filter(String::isNotEmpty)
    return when (parts.size) {
      0 -> "?"
      1 -> parts.first().take(1).uppercase()
      else -> (parts[0].take(1) + parts[1].take(1)).uppercase()
    }
  }

  private fun finishCallActivity() {
    // Not finishAndRemoveTask(): removing a task delivers onTaskRemoved to every
    // started service of the package, and CallForegroundService kills the process
    // on that signal — mid-answer, while JavaScript is joining. This
    // activity is alone in its own excluded-from-recents task, so finishing its
    // only activity already disposes of the task.
    if (!isFinishing) finish()
  }

  @Suppress("DEPRECATION")
  private fun configureWindowForLockScreen() {
    setShowWhenLocked(true)
    setTurnScreenOn(true)
    window.addFlags(
      WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
        WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
        WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
    )
  }

  private fun answerAndOpenApplication() {
    if (isAnswering) return
    val id = callId ?: return
    isAnswering = true
    // TelecomCallCoordinator first transitions the call to connecting and then
    // launches the React activity. Its lifecycle listener can therefore apply
    // showWhenLocked before Android reveals the keyguard. Requesting keyguard
    // dismissal here would instead force the user through device authentication.
    MeetCallKitAndroid.answerIncomingCall(this, id) {
      runOnUiThread(::finishCallActivity)
    }
  }

  private fun dp(value: Int): Int = TypedValue.applyDimension(
    TypedValue.COMPLEX_UNIT_DIP,
    value.toFloat(),
    resources.displayMetrics,
  ).toInt()

  companion object {
    const val EXTRA_CALL_ID = "meet.callkit.incoming-call-id"
    const val ACTION_ANSWER = "meet.callkit.action.ANSWER"

    fun intent(context: Context, callId: String): Intent = Intent(context, IncomingCallActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS)
      .putExtra(EXTRA_CALL_ID, callId)

    fun answerIntent(context: Context, callId: String): Intent = intent(context, callId).setAction(ACTION_ANSWER)
  }
}
