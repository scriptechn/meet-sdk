package com.scriptechn.meet.callkit

import android.app.Activity
import android.app.Application
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import expo.modules.core.BasePackage
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.ReactActivityLifecycleListener
import java.util.WeakHashMap

/**
 * Applies call-only window behavior without requiring a generated MainActivity
 * edit. The main React activity may appear over keyguard only after a trusted
 * native call has been answered, and those privileges are removed when the
 * call ends.
 */
class MeetCallKitPackage : BasePackage() {
  override fun createApplicationLifecycleListeners(
    context: Context?,
  ): List<ApplicationLifecycleListener> = listOf(CallApplicationLifecycleListener)

  override fun createReactActivityLifecycleListeners(
    activityContext: Context?,
  ): List<ReactActivityLifecycleListener> = listOf(CallActivityLifecycleListener)
}

private object CallApplicationLifecycleListener : ApplicationLifecycleListener {
  override fun onCreate(application: Application) {
    MeetCallKitConfig.initialize(application)
    if (MeetCallKitConfig.enableScreenBroadcast) enableWebRTCMediaProjectionService()
  }

  /**
   * react-native-webrtc starts its media-projection foreground service after
   * Android grants getDisplayMedia consent. The upstream service is opt-in;
   * enable it at process startup so capture never starts without the required
   * API 29+ foreground-service ownership.
   *
   * Reflective on purpose: this package links no WebRTC library, so a host on
   * NitroWebRTC (or with no screen sharing) never needs react-native-webrtc.
   */
  private fun enableWebRTCMediaProjectionService() {
    runCatching {
      val optionsClass = Class.forName("com.oney.WebRTCModule.WebRTCModuleOptions")
      val options = optionsClass.getMethod("getInstance").invoke(null)
      runCatching { optionsClass.getField("enableMediaProjectionService").setBoolean(options, true) }
        .recoverCatching {
          optionsClass.getMethod("setEnableMediaProjectionService", Boolean::class.javaPrimitiveType).invoke(options, true)
        }
        .getOrThrow()
    }
  }
}

private object CallActivityLifecycleListener : ReactActivityLifecycleListener {
  override fun onCreate(activity: Activity?, savedInstanceState: Bundle?) {
    if (activity == null) return

    CallActivityWindowController.register(activity.application)
    CallActivityWindowController.bind(activity)
  }

  override fun onResume(activity: Activity?) {
    if (activity == null) return

    CallActivityWindowController.register(activity.application)
    CallActivityWindowController.bind(activity)
  }

  override fun onDestroy(activity: Activity?) {
    activity?.let(CallActivityWindowController::unbind)
  }

  override fun onContentChanged(activity: Activity?) {
    activity?.let(CallActivityWindowController::bind)
  }
}

/**
 * Expo development builds can place DevLauncherActivity in front of the React
 * activity. Track every host Activity so the trusted active-call window policy
 * follows the actual foreground surface instead of depending on MainActivity.
 */
private object CallActivityWindowController : Application.ActivityLifecycleCallbacks {
  private val activities = WeakHashMap<Activity, Unit>()
  private var registeredApplication: Application? = null
  private val callListener: (CallTransition) -> Unit = {
    activitySnapshot().forEach(::updateWindow)
  }

  init {
    CallRegistry.addListener(callListener)
  }

  @Synchronized
  fun register(application: Application) {
    if (registeredApplication === application) return

    registeredApplication?.unregisterActivityLifecycleCallbacks(this)
    registeredApplication = application
    application.registerActivityLifecycleCallbacks(this)
  }

  fun bind(activity: Activity) {
    synchronized(activities) {
      activities[activity] = Unit
    }
    updateWindow(activity)
  }

  fun unbind(activity: Activity) {
    synchronized(activities) {
      activities.remove(activity)
    }
    clearWindow(activity)
  }

  override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = bind(activity)

  override fun onActivityStarted(activity: Activity) = bind(activity)

  override fun onActivityResumed(activity: Activity) {
    bind(activity)
    CallForegroundService.claimCaptureTypes(activity.applicationContext)
  }

  override fun onActivityPaused(activity: Activity) = Unit

  override fun onActivityStopped(activity: Activity) = Unit

  override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit

  override fun onActivityDestroyed(activity: Activity) = unbind(activity)

  private fun activitySnapshot(): List<Activity> = synchronized(activities) {
    activities.keys.toList()
  }

  private fun updateWindow(activity: Activity) {
    val live = CallRegistry.live()
    // Only a call the OS has actually accepted may appear over the keyguard.
    val showOverKeyguard = live.any { it.system == SystemPhase.ACCEPTED }
    // Any live call holds the screen on, audio included: the user watches call
    // UI without touching it. Native owns this flag because it has to hold from
    // the moment Telecom accepts a call, before JavaScript has mounted, and
    // because Android exposes no second owner for FLAG_KEEP_SCREEN_ON.
    val keepScreenOn = live.isNotEmpty()

    activity.runOnUiThread {
      activity.setShowWhenLocked(showOverKeyguard)
      activity.setTurnScreenOn(showOverKeyguard)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        activity.window.setHideOverlayWindows(showOverKeyguard)
      } else {
        activity.findViewById<View>(android.R.id.content)?.filterTouchesWhenObscured = showOverKeyguard
      }
      if (keepScreenOn) {
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      } else {
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    }
  }

  private fun clearWindow(activity: Activity) {
    activity.setShowWhenLocked(false)
    activity.setTurnScreenOn(false)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      activity.window.setHideOverlayWindows(false)
    } else {
      activity.findViewById<View>(android.R.id.content)?.filterTouchesWhenObscured = false
    }
    activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
  }
}
