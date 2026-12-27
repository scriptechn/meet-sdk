package com.scriptechn.meet.callkit

import android.Manifest
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Process
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * The foreground service that carries the ongoing call notification.
 *
 * **This exists because the platform requires it, not because the app wants a
 * service.** Since Android 13, `NotificationManagerService` rejects a
 * `Notification.CallStyle` notification outright — `IllegalArgumentException`
 * from `notify()` — unless it either carries a full-screen intent or belongs to
 * a foreground service. The ringing notification satisfies that with its
 * full-screen intent. The ongoing one has neither, so every post of it threw,
 * was swallowed, and produced two symptoms at once: an answered call kept its
 * ringing notification (because `promote` gives up when the ongoing post fails)
 * and an outgoing call showed no call notification at all.
 *
 * Core Telecom's foreground *delegation* does not close this hole. It raises the
 * process's importance; it does not set `FLAG_FOREGROUND_SERVICE` on a
 * notification, and that flag is what the check reads. Only `startForeground`
 * sets it.
 *
 * One service, one foreground notification — that is all `startForeground`
 * offers. The call that owns it is tracked in [foregroundCallId]; any further
 * live call gets an ordinary ongoing notification instead (see
 * `CallNotificationPresenter.showOngoing`), which is legal without the flag.
 *
 * **It is also what keeps capture alive in the background.** `phoneCall` carries
 * no capture capability. Android silences the microphone of an app that is not
 * on screen unless one of its foreground services has the `microphone` type, and
 * the same holds for the camera. Telecom's delegation only covers this when it
 * is granted while the app is visible, which an outgoing call is and an incoming
 * call answered into a process the push started is not: on that path the far
 * side stopped hearing the user about five seconds after the app left the
 * screen (`AF::RecordTrack: setSilenced` in the system log).
 * Picture-in-picture hid this by keeping the Activity visible; see [claimCaptureTypes].
 */
internal class CallForegroundService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    try {
      handleStart(intent, startId)
    } finally {
      // Only now has this start reached `startForeground`, so only now may the service be stopped.
      onStartHandled()
    }

    return START_NOT_STICKY
  }

  private fun handleStart(intent: Intent?, startId: Int) {
    val callId = intent?.getStringExtra(EXTRA_CALL_ID) ?: foregroundCallId
    val record = callId?.let { CallRegistry.get(it) }

    // Android requires `startForeground` within a few seconds of
    // `startForegroundService`, even when the reason to start it has already
    // gone away, so the teardown path still has to post once before stopping.
    if (record == null || record.system.isTerminal) {
      promoteToAnyLiveCallOrStop(this, startId)

      return
    }

    foregroundCallId = record.callId
    startForegroundWithOngoing(this, record)
  }

  override fun onDestroy() {
    foregroundCallId = null
    heldTypes = 0
    claimedOnScreen = false
    super.onDestroy()
  }

  /**
   * The user swiped the app's task away. The call engine lives in the React runtime,
   * which dies with the task — this service used to outlive it, keeping the
   * process and the ongoing notification advertising a call whose media was
   * already dead, and the next launch resurrected the record without a media
   * session. Parity with iOS — where killing the app kills everything — is the
   * only honest behaviour for this architecture, so every call this process
   * knows about (a ringing one included) is torn down locally and the process
   * exits. No hangup is signalled on purpose: the socket drop reads as a
   * disconnect, and the backend removes this member from every call it was in.
   */
  override fun onTaskRemoved(rootIntent: Intent?) {
    super.onTaskRemoved(rootIntent)

    // Android reports the removal of *any* of the package's tasks here, and the
    // lock-screen IncomingCallActivity lives in its own task. Removing that task
    // must not kill a process whose React runtime is alive and mid-answer
    //. Any other root intent — a null or unrecognised one included —
    // falls through, so swipe-means-kill is preserved exactly.
    if (rootIntent?.component?.className == IncomingCallActivity::class.java.name) return

    // Non-foreground notifications survive process death, so each live call's
    // are cancelled explicitly before exiting.
    CallRegistry.live().forEach { record ->
      CallDiagnostics.record(record.callId, "lifecycle", "task-removed-local-teardown")
      CallNotificationPresenter.cancelAll(this, record.callId)
    }

    foregroundCallId = null
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    stopSelf()
    Process.killProcess(Process.myPid())
  }

  internal companion object {
    private const val TAG = "MeetCallKit"
    private const val EXTRA_CALL_ID = "com.scriptechn.meet.callkit.FOREGROUND_CALL_ID"
    /** Negative on purpose: every call-owned id is `callId.hashCode() and 0x7FFFFFFE` or that plus one, never below zero. */
    private const val TEARDOWN_NOTIFICATION_ID = -1

    /** The call whose notification is the foreground-service notification, if any. */
    @Volatile
    var foregroundCallId: String? = null
      private set

    /** The service types the last successful `startForeground` was granted. */
    @Volatile private var heldTypes: Int = 0

    /** Whether this service has been (re)started from a resumed Activity yet. */
    @Volatile private var claimedOnScreen = false

    private val mainHandler = Handler(Looper.getMainLooper())

    /** Guards [pendingStarts] together with the start or stop request it describes. */
    private val startLock = Any()

    /** `startForegroundService` requests whose `onStartCommand` has not finished yet. */
    private var pendingStarts = 0

    private fun onStartHandled() {
      synchronized(startLock) { pendingStarts = (pendingStarts - 1).coerceAtLeast(0) }
    }

    /**
     * Makes `callId`'s ongoing notification the foreground-service notification,
     * starting the service if it is not running. Re-entrant: an update for the
     * call that already owns it re-posts in place.
     */
    fun start(context: Context, callId: String): Boolean =
      runCatching {
        synchronized(startLock) {
          ContextCompat.startForegroundService(
            context,
            Intent(context, CallForegroundService::class.java).putExtra(EXTRA_CALL_ID, callId),
          )
          pendingStarts += 1
        }
        true
      }.onFailure { error ->
        // Starting a foreground service can be refused when the app has no
        // background-start exemption. The caller falls back to a plain
        // notification so the call is never left without one.
        Log.e(TAG, "Unable to start the call foreground service", error)
        CallDiagnostics.record(callId, "notification", "foreground-service-start-failed: ${error.message}")
      }.getOrDefault(false)

    /**
     * Called when `callId` ends. The service moves to another live call if there
     * is one, and stops otherwise, so the notification never outlives the calls.
     *
     * Calls end on background threads, while `onStartCommand` runs on the main
     * one. Running this there too means it never sees a start half done: with
     * the owner already set but `startForeground` still to come, stopping the
     * service made Android kill the app. That was the normal outcome of joining
     * without the notification permission, where the call is refused at once.
     */
    fun onCallEnded(context: Context, callId: String) {
      mainHandler.post {
        if (foregroundCallId == callId) promoteToAnyLiveCallOrStop(context)
      }
    }

    /**
     * Claims the capture types the service is entitled to but does not hold.
     *
     * Android decides whether a foreground service may capture in the background
     * at the moment `startForeground` runs, and refuses the `microphone` and
     * `camera` types outright when the app is not in a state that allows it. So
     * a service that had to start without them — the call began in the
     * background, or the permission was granted afterwards from the prompt —
     * claims them the next time the app is on screen. An Activity resuming is
     * that moment, and the only caller.
     *
     * Before Android 14 the refusal is silent: the type is accepted and the
     * capability withheld, so the held types say nothing. Each service therefore
     * restarts once from a resumed Activity whatever it holds, which is when
     * Android re-evaluates the capability; after that only a changed permission
     * restarts it.
     */
    fun claimCaptureTypes(context: Context) {
      val callId = foregroundCallId ?: return
      if (claimedOnScreen && heldTypes == desiredTypes(context)) return

      claimedOnScreen = start(context, callId)
    }

    private fun stop(context: Context) {
      synchronized(startLock) {
        // A start is on its way to `onStartCommand`. Stopping before it gets there
        // kills the app, and it finds the call over and stops the service itself.
        if (pendingStarts > 0) return

        foregroundCallId = null
        heldTypes = 0
        claimedOnScreen = false
        runCatching { context.stopService(Intent(context, CallForegroundService::class.java)) }
      }
    }

    /** Main thread only. [startId] is the start being handled when called from the service. */
    private fun promoteToAnyLiveCallOrStop(context: Context, startId: Int = 0) {
      // The active call first, so the rich notification follows the call the
      // user is on rather than whichever live call happens to come first.
      val next = CallRegistry.audioOwner()
        ?: CallRegistry.live().firstOrNull { it.system == SystemPhase.ACCEPTED || it.system == SystemPhase.DIALING }

      if (next == null) {
        if (context is Service) stopFromWithin(context, startId) else stop(context)

        return
      }

      foregroundCallId = next.callId

      if (context is Service) {
        startForegroundWithOngoing(context, next)
      } else {
        start(context, next.callId)
      }
    }

    /**
     * Stops the service from inside its own `onStartCommand`, for a start whose
     * call is already over.
     *
     * Android kills the process when a service started with
     * `startForegroundService` is brought down before it has called
     * `startForeground` once — "Bringing down service while still waiting for
     * start foreground" in the system log, then
     * `ForegroundServiceDidNotStartInTimeException` on the main thread. A call
     * that Telecom's `addCall` refuses ends a few milliseconds after its own
     * start request, so this path is ordinary, not exotic: post a silent
     * placeholder, which is what makes the stop legal, and remove it in the same
     * breath.
     *
     * Stops for this start only: a newer one already on its way keeps the service
     * running, because it has not called `startForeground` yet either.
     */
    private fun stopFromWithin(service: Service, startId: Int) {
      foregroundCallId = null
      // No capture types: the call is over, and a refused type here would leave
      // the service without the `startForeground` this path exists to make.
      startForeground(service, TEARDOWN_NOTIFICATION_ID, CallNotificationPresenter.buildTeardownPlaceholder(service), phoneCallType, null)
      ServiceCompat.stopForeground(service, ServiceCompat.STOP_FOREGROUND_REMOVE)
      service.stopSelf(startId)
    }

    private fun startForegroundWithOngoing(service: Service, record: CallRecord) {
      val notificationId = CallNotificationPresenter.ongoingId(record.callId)
      val desired = desiredTypes(service)

      // Two things can be refused independently, and neither may cost the other.
      // The capture types are refused when the app may not capture in the
      // background right now; the `CallStyle` build can be refused outright (see
      // the class comment). The types are given up first, because Telecom drops
      // its own delegation for a call that has no `CallStyle` notification. The
      // service must still reach the foreground, both for the process and
      // because a service that never does is killed with the same exception
      // `stopFromWithin` guards against; the plain ongoing notification with the
      // `phoneCall` type alone is always accepted.
      for (build in listOf(CallNotificationPresenter::buildOngoing, CallNotificationPresenter::buildSecondaryOngoing)) {
        for (types in listOf(desired, phoneCallType).distinct()) {
          if (!startForeground(service, notificationId, build(service, record), types, record.callId)) continue

          if (types != heldTypes) CallDiagnostics.record(record.callId, "notification", "foreground-types: held=$types desired=$desired")
          heldTypes = types

          return
        }
      }
    }

    private val phoneCallType: Int
      get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL else 0

    /**
     * `phoneCall`, plus `microphone` and `camera` for each runtime permission the
     * user has granted. Android 14 throws for a type whose permission is missing,
     * and an audio call must not depend on the camera permission. The capture
     * types exist from Android 11, which is also where the restriction begins.
     */
    private fun desiredTypes(context: Context): Int {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return phoneCallType

      var types = phoneCallType
      if (isGranted(context, Manifest.permission.RECORD_AUDIO)) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      if (isGranted(context, Manifest.permission.CAMERA)) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA

      return types
    }

    private fun isGranted(context: Context, permission: String): Boolean =
      ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    private fun startForeground(service: Service, notificationId: Int, notification: android.app.Notification, types: Int, callId: String?): Boolean =
      runCatching {
        ServiceCompat.startForeground(service, notificationId, notification, types)
        true
      }.onFailure { error ->
        Log.e(TAG, "Unable to post the ongoing call notification from the foreground service (types=$types)", error)
        callId?.let { CallDiagnostics.record(it, "notification", "foreground-notification-failed: types=$types ${error.message}") }
      }.getOrDefault(false)
  }
}
