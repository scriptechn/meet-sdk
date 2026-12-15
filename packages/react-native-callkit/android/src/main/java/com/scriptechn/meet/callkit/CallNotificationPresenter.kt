package com.scriptechn.meet.callkit

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationManagerCompat

/**
 * The CallStyle notification for each managed call.
 *
 * Two platform rules shape everything here, and both were previously violated:
 *
 * 1. **A notification's channel is fixed at its first post.** Re-posting an
 *    "ongoing" notification under the ringing notification's ID leaves it on the
 *    ringtone channel, so the call keeps alerting after it is answered.
 *    Ringing and ongoing therefore use two IDs on two channels.
 * 2. **Core Telecom requires a valid notification within 5s of `addCall`** and
 *    withdraws foreground priority when the notification becomes invalid. It
 *    does *not* require a stable ID. Answering therefore enqueues the ongoing
 *    post before the ringing cancel and lets the notification manager's own
 *    ordering close the gap — see [promote].
 *
 * Each call owns its own pair of IDs, so several calls can be presented at once.
 */
internal object CallNotificationPresenter {
  private const val TAG = "MeetCallKit"
  // Channel IDs and names, and every label below, come from [MeetCallKitConfig]
  // (config plugin + JS `configure()`), so nothing user-visible is hardcoded.
  private val INCOMING_CHANNEL_ID get() = MeetCallKitConfig.incomingChannelId
  private val ONGOING_CHANNEL_ID get() = MeetCallKitConfig.ongoingChannelId
  private val INCOMING_CHANNEL_NAME get() = MeetCallKitConfig.incomingChannelName
  private val ONGOING_CHANNEL_NAME get() = MeetCallKitConfig.ongoingChannelName

  /**
   * Whether a call can be presented at all: [TelecomCallCoordinator.addCall]
   * refuses every call while this is false, and JS reads the same answer
   * through `canPostCallNotifications`. False while the app's notifications, or
   * the incoming-calls channel alone, are off. A channel that does not exist yet
   * (fresh install) is created at high importance first, so it never reads as off.
   */
  fun canPost(context: Context): Boolean {
    MeetCallKitConfig.initialize(context)
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false

    ensureChannels(context)
    return context.getSystemService(NotificationManager::class.java)
      .getNotificationChannel(INCOMING_CHANNEL_ID)
      ?.importance != NotificationManager.IMPORTANCE_NONE
  }

  /**
   * The settings screen that turns [canPost] back on: the app's notification
   * settings while its notifications are off, otherwise the incoming-calls channel.
   */
  fun settingsIntent(context: Context): Intent {
    val intent = if (NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_CHANNEL_ID, INCOMING_CHANNEL_ID)
    } else {
      Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
    }

    return intent.putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
  }

  /**
   * The alerting incoming-call notification. Its full-screen intent is what puts [IncomingCallActivity] over a locked
   * screen; Android 14+ gates that on the full-screen-intent access, which the app reports as `fullScreenCalls`.
   */
  fun showRinging(context: Context, record: CallRecord): Boolean {
    ensureChannels(context)
    return post(context, ringingId(record.callId), buildRinging(context, record))
  }

  /**
   * Posts or re-renders the silent ongoing notification. `setOnlyAlertOnce`
   * means the mute/hold/display refreshes this receives for the rest of the call
   * update the notification in place instead of re-alerting.
   *
   * The post goes through [CallForegroundService] rather than straight to the
   * notification manager, because since Android 13 a `CallStyle` notification
   * with no full-screen intent is only accepted when it belongs to a foreground
   * service — see that class for the whole story. A second concurrent call
   * cannot also be a foreground-service notification (there is only one), so it
   * falls back to an ordinary ongoing notification, which needs no flag.
   */
  fun showOngoing(context: Context, record: CallRecord): Boolean {
    ensureChannels(context)

    val currentOwner = CallForegroundService.foregroundCallId

    // The one rich `CallStyle` slot follows the active call. It used to be
    // claimed by whichever call started first and never reassigned, so after a
    // switch the *held* call kept the full-featured notification while the
    // active one was left with the plain secondary.
    //
    // The owner is resolved from the registry rather than from `record`, because
    // a switch produces one transition per call and either may arrive first:
    // deciding from the triggering record alone let the second transition hand
    // the slot straight back.
    val desiredOwner = CallRegistry.audioOwner()?.callId ?: currentOwner ?: record.callId

    if (desiredOwner == record.callId) {
      CallForegroundService.start(context, record.callId)

      if (currentOwner != null && currentOwner != record.callId) demoteToSecondary(context, currentOwner)

      return true
    }

    if (currentOwner != desiredOwner) {
      CallForegroundService.start(context, desiredOwner)
      currentOwner?.let { demoteToSecondary(context, it) }
    }

    return post(context, ongoingId(record.callId), buildSecondaryOngoing(context, record))
  }

  /**
   * Re-posts the previous slot owner as a plain ongoing notification. Its
   * `CallStyle` build is only legal while it belongs to the foreground service,
   * so once the slot moves, the next update of that notification would be
   * rejected outright.
   */
  private fun demoteToSecondary(context: Context, callId: String) {
    val record = CallRegistry.get(callId)?.takeUnless { it.system.isTerminal } ?: return

    post(context, ongoingId(callId), buildSecondaryOngoing(context, record))
  }

  /**
   * Moves a call from ringing to ongoing without ever leaving it without a valid
   * notification, which is what Telecom's foreground delegation depends on.
   *
   * **The ordering owner is NotificationManagerService's worker handler, not
   * this function.** Both `notify` and `cancel` are enqueued on it and it runs
   * them first-in-first-out, so enqueuing the ongoing post before the ringing
   * cancel is the whole guarantee — there is no state in which the system has
   * processed the cancel but not seen the post.
   *
   * This deliberately does **not** read `activeNotifications` back to confirm
   * the post first. `notify` returns once the notification is *enqueued*;
   * NotificationManagerService adds it to the active list later, on that same
   * handler. A same-tick read therefore almost always missed it, `promote`
   * returned early, and the ringing notification was never cancelled — the call
   * kept ringing after it was answered. Waiting for the read to succeed would
   * only be a poll around the same race.
   *
   * The rejection cases the read-back was guarding against are handled where
   * they can actually be observed: [canPost] refuses before a call is ever
   * presented when notifications are disabled or the channel is muted, and
   * [post] returns false if the system throws. A failed post leaves the ringing
   * notification alone, which is the safe direction — a stale ringing
   * notification is recoverable, a call with no notification is not.
   */
  fun promote(context: Context, record: CallRecord): Boolean {
    if (!showOngoing(context, record)) return false

    cancel(context, ringingId(record.callId))
    return true
  }

  fun cancelAll(context: Context, callId: String) {
    cancel(context, ringingId(callId))
    cancel(context, ongoingId(callId))
  }

  private fun post(context: Context, notificationId: Int, notification: Notification): Boolean =
    runCatching {
      NotificationManagerCompat.from(context).notify(notificationId, notification)
      true
    }.onFailure { error ->
      Log.e(TAG, "Unable to post a managed call notification", error)
    }.getOrDefault(false)

  private fun cancel(context: Context, notificationId: Int) {
    runCatching { NotificationManagerCompat.from(context).cancel(notificationId) }
  }

  private fun buildRinging(context: Context, record: CallRecord): Notification {
    val fullScreenIntent = incomingCallIntent(context, record.callId)
    val declineIntent = actionIntent(context, record.callId, CallNotificationActionReceiver.ACTION_DECLINE)
    val answerIntent = answerIntent(context, record.callId)

    val builder = baseBuilder(context, record, INCOMING_CHANNEL_ID)
      .setContentText(MeetCallKitConfig.label("incomingCallText", "Incoming call"))
      .setContentIntent(fullScreenIntent)
      .setFullScreenIntent(fullScreenIntent, true)

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setStyle(
        Notification.CallStyle
          .forIncomingCall(person(record), declineIntent, answerIntent)
          .setIsVideo(record.isVideo),
      )
    } else {
      builder
        .addAction(android.R.drawable.ic_menu_close_clear_cancel, MeetCallKitConfig.label("declineLabel", "Decline"), declineIntent)
        .addAction(android.R.drawable.sym_action_call, MeetCallKitConfig.label("answerLabel", "Answer"), answerIntent)
    }
    return builder.build()
  }

  /**
   * The ongoing notification for a call that is not the foreground-service one.
   *
   * Identical to [buildOngoing] except that it is not `CallStyle`: only one
   * notification per process can carry `FLAG_FOREGROUND_SERVICE`, and without it
   * `CallStyle` is rejected. A held second call still gets its name, its state
   * and its End / Mute / Hold actions.
   */
  internal fun buildSecondaryOngoing(context: Context, record: CallRecord): Notification {
    val endIntent = actionIntent(context, record.callId, CallNotificationActionReceiver.ACTION_END)

    val builder = baseBuilder(context, record, ONGOING_CHANNEL_ID)
      .setContentText(ongoingText(record))
      .setContentIntent(launcherIntent(context, record.callId))
      .setOnlyAlertOnce(true)

    addOngoingActions(context, record, builder)
    builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, MeetCallKitConfig.label("endLabel", "End"), endIntent)

    return builder.build()
  }

  internal fun buildOngoing(context: Context, record: CallRecord): Notification {
    ensureChannels(context)

    return buildOngoingNotification(context, record)
  }

  /**
   * What [CallForegroundService] posts when it is started for a call that has
   * already ended: `startForeground` must still run once before the service may
   * stop, or Android kills the process. Silent, on the ongoing channel, and
   * removed by the service in the same call, so it is never meant to be seen.
   */
  internal fun buildTeardownPlaceholder(context: Context): Notification {
    ensureChannels(context)

    return Notification.Builder(context, ONGOING_CHANNEL_ID)
      .setSmallIcon(smallIcon(context))
      .setContentTitle(MeetCallKitConfig.label("callEndedTitle", "Call ended"))
      .setCategory(Notification.CATEGORY_CALL)
      .setOnlyAlertOnce(true)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .build()
  }

  private fun buildOngoingNotification(context: Context, record: CallRecord): Notification {
    val endIntent = actionIntent(context, record.callId, CallNotificationActionReceiver.ACTION_END)

    val builder = baseBuilder(context, record, ONGOING_CHANNEL_ID)
      .setContentText(ongoingText(record))
      .setContentIntent(launcherIntent(context, record.callId))
      // Mute, hold and display updates re-post this notification for the whole
      // call. Without this, every one of them would alert again.
      .setOnlyAlertOnce(true)
      .setUsesChronometer(record.connectedAt != null)

    record.connectedAt?.let { builder.setWhen(it.toLong()) }

    // CallStyle.forOngoingCall renders hang-up itself and accepts exactly two
    // extra actions, which belong on the builder rather than on the style.
    addOngoingActions(context, record, builder)

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setStyle(Notification.CallStyle.forOngoingCall(person(record), endIntent))
    } else {
      builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, MeetCallKitConfig.label("endLabel", "End"), endIntent)
    }
    return builder.build()
  }

  /**
   * The accent a call notification is drawn with.
   *
   * `setColorized` is what makes the system render the action chips against
   * this colour instead of the default surface. Without it the chips were
   * white and the built-in action icons are white too, so the buttons read as
   * blank. Defaults to a call-green like the platform's own dialer; override
   * with `accentColor` (`#RRGGBB`) in the plugin or `configure()`.
   */
  private val CALL_ACCENT: Int
    get() = runCatching { android.graphics.Color.parseColor(MeetCallKitConfig.label("accentColor", "#1B8E4C")) }
      .getOrDefault(0xFF1B8E4C.toInt())

  private fun baseBuilder(context: Context, record: CallRecord, channelId: String): Notification.Builder =
    Notification.Builder(context, channelId)
      .setSmallIcon(smallIcon(context))
      .setContentTitle(record.displayName)
      .setCategory(Notification.CATEGORY_CALL)
      .setOngoing(true)
      .setColor(CALL_ACCENT)
      .setColorized(true)
      .setVisibility(Notification.VISIBILITY_PUBLIC)

  /**
   * Mute and hold, rendered straight from the lifecycle record, which is the
   * only source of truth for both. The labels therefore cannot drift from what
   * the in-app call screen shows.
   */
  private fun addOngoingActions(context: Context, record: CallRecord, builder: Notification.Builder) {
    builder.addAction(
      if (record.isMuted) android.R.drawable.ic_lock_silent_mode else android.R.drawable.ic_lock_silent_mode_off,
      if (record.isMuted) "Unmute" else "Mute",
      actionIntent(context, record.callId, CallNotificationActionReceiver.ACTION_MUTE, !record.isMuted),
    )
    builder.addAction(
      if (record.isHeld) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
      if (record.isHeld) "Resume" else "Hold",
      actionIntent(context, record.callId, CallNotificationActionReceiver.ACTION_HOLD, !record.isHeld),
    )
  }

  private fun ongoingText(record: CallRecord): String = when {
    record.isHeld -> MeetCallKitConfig.label("onHoldText", "On hold")
    record.session != SessionPhase.JOINED -> "Connecting…"
    record.isMuted -> MeetCallKitConfig.label("inProgressMutedText", "Call in progress · Muted")
    else -> MeetCallKitConfig.label("inProgressText", "Call in progress")
  }

  private fun person(record: CallRecord): android.app.Person =
    android.app.Person.Builder().setName(record.displayName).setImportant(true).build()

  private fun incomingCallIntent(context: Context, callId: String): PendingIntent =
    PendingIntent.getActivity(
      context,
      ringingId(callId),
      IncomingCallActivity.intent(context, callId),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  /**
   * Answer opens [IncomingCallActivity], which answers and then brings the app
   * forward. It is an activity on purpose, not a broadcast: an app targeting
   * API 31+ may not start an activity from a receiver a notification action ran
   * (a "notification trampoline"), so the app stayed behind whatever the user
   * was in. Only `SYSTEM_ALERT_WINDOW` exempted that, and the app no longer
   * holds it (docs/permissions.md). An activity started by the notification
   * itself is always allowed, and the one already visible may then open the app.
   * `showWhenLocked` in the manifest lets the system start it over the keyguard
   * without asking the user to unlock first.
   */
  private fun answerIntent(context: Context, callId: String): PendingIntent =
    PendingIntent.getActivity(
      context,
      (callId + IncomingCallActivity.ACTION_ANSWER).hashCode(),
      IncomingCallActivity.answerIntent(context, callId),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  private fun launcherIntent(context: Context, callId: String): PendingIntent {
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra(IncomingCallActivity.EXTRA_CALL_ID, callId)
    } ?: Intent().setPackage(context.packageName)

    return PendingIntent.getActivity(
      context,
      ongoingId(callId),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun actionIntent(
    context: Context,
    callId: String,
    action: String,
    requestedValue: Boolean? = null,
  ): PendingIntent =
    PendingIntent.getBroadcast(
      context,
      (callId + action).hashCode(),
      Intent(context, CallNotificationActionReceiver::class.java).apply {
        setAction(action)
        putExtra(CallNotificationActionReceiver.EXTRA_CALL_ID, callId)
        requestedValue?.let { putExtra(CallNotificationActionReceiver.EXTRA_REQUESTED_VALUE, it) }
      },
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  private fun ensureChannels(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return

    val manager = context.getSystemService(NotificationManager::class.java)
    val incoming = manager.getNotificationChannel(INCOMING_CHANNEL_ID)
      ?: NotificationChannel(INCOMING_CHANNEL_ID, INCOMING_CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH).apply {
        enableVibration(true)
        setSound(
          RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
          AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .build(),
        )
      }
    incoming.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
    incoming.setShowBadge(false)

    val ongoing = manager.getNotificationChannel(ONGOING_CHANNEL_ID)
      ?: NotificationChannel(ONGOING_CHANNEL_ID, ONGOING_CHANNEL_NAME, NotificationManager.IMPORTANCE_DEFAULT).apply {
        setSound(null, null)
        enableVibration(false)
      }
    ongoing.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
    ongoing.setShowBadge(false)

    manager.createNotificationChannels(listOf(incoming, ongoing))
  }

  private fun smallIcon(context: Context): Int {
    // A drawable named by the host (`notificationIcon`), then the FCM default icon, then a platform icon.
    MeetCallKitConfig.label("notificationIcon", "").takeIf { it.isNotEmpty() }?.let { name ->
      context.resources.getIdentifier(name, "drawable", context.packageName).takeIf { it != 0 }?.let { return it }
    }
    val applicationInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.packageManager.getApplicationInfo(
        context.packageName,
        PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
      )
    } else {
      @Suppress("DEPRECATION")
      context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
    }
    return applicationInfo.metaData?.getInt("com.google.firebase.messaging.default_notification_icon")
      ?.takeIf { it != 0 }
      ?: android.R.drawable.sym_call_incoming
  }

  /** Even ID for ringing, odd ID for ongoing, so one call can never collide with itself. */
  private fun ringingId(callId: String): Int = callId.hashCode() and 0x7FFFFFFE

  internal fun ongoingId(callId: String): Int = ringingId(callId) or 1
}
