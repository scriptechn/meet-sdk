package com.scriptechn.meet.callkit

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val AUDIO_SESSION_EVENT = "onAudioSessionChanged"

private val EVENT_NAMES = arrayOf(
  "onCallTransition",
  AUDIO_SESSION_EVENT,
  "onVoipTokenChanged",
)

class MeetCallKitModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("MeetCallKit")

    Events(*EVENT_NAMES)

    Function("getCapabilities") {
      mapOf(
        "supportsSystemCallUi" to TelecomCallCoordinator.isAvailable(),
        "supportsPushToken" to false,
        "supportsAudioRouteSelection" to true,
        "supportsHolding" to true,
        "supportsMute" to true,
      )
    }

    // MARK: - Configuration

    Function("configure") { options: Map<String, Any?> ->
      MeetCallKitConfig.apply(applicationContext(), options)
    }
    Function("getConfiguration") { MeetCallKitConfig.snapshot() }
    // Android hands audio to Core Telecom; no WebRTC engine is driven from here.
    Function("getAudioEngine") { "telecom" }
    Function("getSystemCallUUID") { callId: String -> MeetCallKitAndroid.systemCallUUID(callId) }

    // MARK: - Reads

    Function("getCalls") { CallRegistry.all().map(CallRecord::toMap) }
    Function("getCall") { callId: String -> CallRegistry.get(callId)?.toMap() }
    Function("drainTransitions") { sinceSeq: Long -> CallRegistry.drain(sinceSeq).toMap() }
    Function("getAudioSessionState") { TelecomCallCoordinator.audioSessionState() }

    // MARK: - Commands

    AsyncFunction("reportIncomingCall") Coroutine { descriptor: Map<String, Any?> ->
      CallCommands.reportIncoming(applicationContext(), descriptor).toMap()
    }
    AsyncFunction("startOutgoingCall") Coroutine { descriptor: Map<String, Any?> ->
      CallCommands.startOutgoing(applicationContext(), descriptor).toMap()
    }
    AsyncFunction("joinCall") Coroutine { descriptor: Map<String, Any?> ->
      CallCommands.join(applicationContext(), descriptor).toMap()
    }
    AsyncFunction("end") Coroutine { callId: String, reason: String ->
      CallCommands.end(callId, reason).toResult()
    }
    AsyncFunction("endIncomingCall") Coroutine { callId: String, reason: String ->
      CallCommands.endIncoming(callId, reason).toResult()
    }
    AsyncFunction("setSessionPhase") Coroutine { callId: String, phase: String ->
      val session = SessionPhase.fromWire(phase) ?: throw CallDescriptorException("Unknown session phase: $phase")
      CallCommands.setSession(callId, session).toResult()
    }
    AsyncFunction("setMuted") { callId: String, muted: Boolean ->
      CallCommands.setMuted(callId, muted).toResult()
    }
    AsyncFunction("setHeld") Coroutine { callId: String, held: Boolean ->
      CallCommands.setHeld(callId, held).toResult()
    }
    AsyncFunction("updateDisplay") { update: Map<String, Any?> ->
      val callId = update["callId"] as? String ?: throw CallDescriptorException("callId is required.")
      val displayName = update["displayName"] as? String ?: throw CallDescriptorException("displayName is required.")
      CallCommands.setDisplay(callId, displayName, update["handle"] as? String).toResult()
    }
    AsyncFunction("requestAudioRoute") Coroutine { callId: String, routeId: String ->
      CallCommands.requestAudioRoute(callId, routeId)
      TelecomCallCoordinator.audioSessionState()
    }

    // MARK: - Platform surfaces

    /**
     * Short click for an in-call control. Owned by this module because the
     * module owns the call's audio session, and because it must not be a
     * general-purpose player that reconfigures the audio mode mid-call.
     */
    // The call tones — hold and outgoing ringback. JS decides *which* one
    // should play; the call's audio stream decides how it sounds and where it
    // comes out.
    Function("setCallTone") { tone: String? -> CallTonePlayer.setTone(tone) }

    // The one-shot tone that marks a call ending.
    Function("playCallEndTone") { CallTonePlayer.playEndTone() }

    // The one-shot cue for a member leaving while the call goes on.
    Function("playCallPeerLeftTone") { CallTonePlayer.playPeerLeftTone() }

    Function("playCallFeedback") { CallFeedbackPlayer.play(applicationContext()) }


    // Android captures through MediaProjection, which react-native-webrtc's
    // `getDisplayMedia()` requests directly. There is no picker to present and
    // no extension to ship, so support is unconditional.
    Function("isScreenSharingSupported") { MeetCallKitConfig.enableScreenBroadcast }
    AsyncFunction("presentScreenBroadcastPicker") { true }

    // iOS only: Telecom honours every endpoint request, the receiver included,
    // so Android keeps the app's own route list.
    AsyncFunction("presentAudioRoutePicker") { false }

    // iOS only: Android lets the voice recorder capture while a call is running,
    // so no call refuses it.
    Function("isCaptureBlockedBySystemCall") { false }

    Function("getVoipToken") { null }

    Function("isFullScreenIntentAllowed") {
      Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE ||
        applicationContext().getSystemService(NotificationManager::class.java).canUseFullScreenIntent()
    }
    AsyncFunction("openFullScreenIntentSettings") {
      Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE ||
        openSettings(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT)
    }
    // Read only, never asked for: whether the OS may defer this app's background work. A restricted app can
    // receive a call push late or not at all, which is what this is logged next to.
    Function("isIgnoringBatteryOptimizations") {
      applicationContext().getSystemService(PowerManager::class.java)
        .isIgnoringBatteryOptimizations(applicationContext().packageName)
    }
    Function("canPostCallNotifications") { CallNotificationPresenter.canPost(applicationContext()) }
    AsyncFunction("openCallNotificationSettings") { startSettings(CallNotificationPresenter::settingsIntent) }

    // MARK: - Diagnostics

    Function("setDiagnosticsEnabled") { enabled: Boolean -> CallDiagnostics.setEnabled(enabled) }
    Function("isDiagnosticsEnabled") { CallDiagnostics.isEnabled() }
    Function("getDiagnostics") { callId: String -> CallDiagnostics.timeline(callId) }

    // MARK: - Lifecycle

    OnCreate {
      CallEventRelay.attach(this@MeetCallKitModule)
      MeetCallKitConfig.initialize(applicationContext())
      TelecomCallCoordinator.initialize(applicationContext())
    }
    OnDestroy { CallEventRelay.detach(this@MeetCallKitModule) }

    EVENT_NAMES.forEach { name ->
      OnStartObserving(name) {
        CallEventRelay.startObserving(name)
        // Expo registers an observer asynchronously, after `addListener` has
        // returned to JavaScript, and the relay drops what nobody observes. An
        // audio snapshot published in between was lost and JavaScript kept the
        // stale one, which hides the route control. Audio state is a
        // snapshot, not a log, so a new observer is handed the newest one. It
        // carries the current revision, so an observer that has it discards it.
        if (name == AUDIO_SESSION_EVENT) CallEventRelay.emit(name, TelecomCallCoordinator.audioSessionState())
      }
      OnStopObserving(name) { CallEventRelay.stopObserving(name) }
    }
  }

  private fun openSettings(action: String): Boolean =
    startSettings { context -> Intent(action, Uri.parse("package:${context.packageName}")) }

  private fun startSettings(intent: (Context) -> Intent): Boolean = runCatching {
    val context = applicationContext()
    context.startActivity(intent(context).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
  }.isSuccess

  private fun applicationContext() =
    requireNotNull(appContext.reactContext) { "React context is not available." }.applicationContext
}

/**
 * A command for a call this process has no record of is a successful no-op, not
 * an error, so it reports a null snapshot rather than throwing.
 */
private fun CommandOutcome?.toResult(): Map<String, Any?> =
  this?.toMap() ?: mapOf("snapshot" to null, "changed" to false)
