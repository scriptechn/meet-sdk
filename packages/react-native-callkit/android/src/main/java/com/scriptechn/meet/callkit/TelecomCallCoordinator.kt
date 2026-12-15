package com.scriptechn.meet.callkit

import android.content.Context
import android.net.Uri
import android.os.ParcelUuid
import android.telecom.DisconnectCause
import android.util.Log
import androidx.core.telecom.CallAttributesCompat
import androidx.core.telecom.CallControlResult
import androidx.core.telecom.CallControlScope
import androidx.core.telecom.CallEndpointCompat
import androidx.core.telecom.CallsManager
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

private const val TAG = "MeetCallKit"

/**
 * Android Core Telecom, one session per call record.
 *
 * Telecom is the sole audio-session owner for managed calls: this coordinator
 * never touches `AudioManager` and never sets the microphone state directly.
 *
 * The critical-path rule is absolute — **nothing awaitable runs before
 * `CallsManager.addCall`**, so an incoming call arriving inside the
 * high-priority FCM window reaches `addCall` immediately and keeps Android's
 * background-start exemption.
 *
 * The start-of-call route has one owner: [TelecomSession], inside the
 * call scope. It is deliberately not passed to `addCall` as
 * `preferredStartingCallEndpoint`: core-telecom 1.1.0-alpha06 then waits for
 * Telecom's endpoints and, whenever any of them is Bluetooth, sleeps a fixed
 * 2 s before it runs the call scope. Every call — outgoing and incoming —
 * reached the scope 2.06–2.22 s late with earbuds connected and 88–211 ms
 * without them (S24 Ultra, whizwiz-dev 7.2.16–7.2.19), and nothing can
 * activate, answer or hold a call before its scope exists.
 */
internal object TelecomCallCoordinator {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
  private val sessions = ConcurrentHashMap<String, TelecomSession>()
  private val audioRevision = AtomicLong()

  @Volatile private var callsManager: CallsManager? = null

  @Volatile private var applicationContext: Context? = null

  fun initialize(context: Context): Boolean {
    applicationContext = context.applicationContext
    if (callsManager != null) return true

    return synchronized(this) {
      if (callsManager != null) return@synchronized true
      runCatching {
        callsManager = CallsManager(context.applicationContext).also {
          it.registerAppWithTelecom(
            CallsManager.CAPABILITY_BASELINE or CallsManager.CAPABILITY_SUPPORTS_VIDEO_CALLING,
          )
        }
        true
      }.getOrDefault(false)
    }
  }

  fun isAvailable(): Boolean = callsManager != null

  fun context(): Context? = applicationContext

  fun nextAudioRevision(): Long = audioRevision.incrementAndGet()

  /**
   * Opens the Telecom session for a record and suspends only until Telecom has
   * accepted it. The session then lives inside its own coroutine until the call
   * disconnects.
   */
  suspend fun addCall(context: Context, record: CallRecord): Boolean {
    if (!initialize(context)) {
      CallDiagnostics.record(record.callId, "telecom.add-call", "initialize-failed")
      return false
    }
    if (!CallNotificationPresenter.canPost(context)) {
      CallDiagnostics.record(record.callId, "telecom.add-call", "notifications-unavailable")
      return false
    }

    val manager = callsManager ?: return false
    val session = TelecomSession(record.callId, record.isVideo)
    if (sessions.putIfAbsent(record.callId, session) != null) return true

    val established = CompletableDeferred<Boolean>()
    val startedAt = System.currentTimeMillis()
    scope.launch {
      try {
        manager.addCall(
          attributes(record),
          onAnswer = { _ -> CallCommands.onSystemAnswer(record.callId) },
          onDisconnect = { cause -> CallCommands.onSystemDisconnect(record.callId, cause) },
          onSetActive = { CallCommands.onSystemHold(record.callId, held = false) },
          onSetInactive = { CallCommands.onSystemHold(record.callId, held = true) },
        ) {
          session.attach(this)
          CallDiagnostics.record(record.callId, "telecom.add-call", "ok ${System.currentTimeMillis() - startedAt}ms")
          established.complete(true)
          session.observe(this)
        }
      } catch (error: Throwable) {
        Log.e(TAG, "Core Telecom session failed for ${record.callId}", error)
        CallDiagnostics.record(record.callId, "telecom.session-failed", "${error::class.simpleName}: ${error.message}")
      } finally {
        // Unconditional and keyed by callId: the Telecom scope has closed, so
        // this call is over whatever the reason. `endFromSystem` is idempotent,
        // so a disconnect already recorded above collapses to a no-op here.
        sessions.remove(record.callId, session)
        audioRevision.incrementAndGet()
        established.complete(false)
        emitAudioState()
        CallCommands.endFromSystem(record.callId, "failed")
      }
    }

    return established.await()
  }

  suspend fun answer(callId: String): Boolean = sessions[callId]?.answer() ?: false

  suspend fun setHeld(callId: String, held: Boolean): Boolean = sessions[callId]?.setHeld(held) ?: false

  /** Makes an outgoing or joined call active, which is Telecom's "connected". */
  suspend fun activate(callId: String): Boolean = sessions[callId]?.setHeld(false) ?: false

  suspend fun disconnect(callId: String, reason: String): Boolean {
    val disconnected = sessions[callId]?.disconnect(disconnectCause(reason)) ?: false

    // Dropped here as well as in `addCall`'s `finally`. That block only runs
    // when Telecom closes the call scope, and a scope that lingers left a dead
    // session in the map for the rest of the process — which is what let an
    // ended call keep publishing audio state.
    sessions.remove(callId)?.let { audioRevision.incrementAndGet() }

    return disconnected
  }

  suspend fun requestRoute(callId: String, routeId: String): Boolean =
    sessions[callId]?.requestRoute(routeId) ?: false

  /**
   * The route state of the call that owns the audio session — the joined,
   * unheld one. A held or still-connecting call must not publish routes over it.
   */
  fun audioSessionState(): Map<String, Any?> {
    // No fallback to "any session we happen to have". Picking an arbitrary one
    // is a guess, and it reported an ended call's routes — including its route
    // ids, which the live call then rejected as unknown. If the owning call has
    // no Telecom session yet, the honest answer is that no route is active.
    val owner = CallRegistry.audioOwner()?.callId?.let(sessions::get)

    return buildMap {
      put("active", owner != null)
      put("owner", if (owner == null) "none" else "telecom")
      put("availableRoutes", owner?.availableRoutes() ?: emptyList<Map<String, String>>())
      put("revision", owner?.revision ?: audioRevision.get())
      owner?.let { put("callId", it.callId) }
      owner?.currentRoute()?.let { put("currentRoute", it) }
    }
  }

  /** The owner named by the last emission, so a change of owner is published with a fresh revision. */
  @Volatile private var publishedOwnerCallId: String? = null

  fun emitAudioState() {
    val owner = CallRegistry.audioOwner()?.callId?.let(sessions::get)

    if (owner?.callId != publishedOwnerCallId) {
      // Ownership moved. The snapshots published while this call was
      // still dialing carried the global counter, which its own revision had
      // already reached, so the first snapshot that named it as owner arrived
      // with a revision JavaScript had seen and was discarded as stale — the
      // route control stayed inert until an endpoint change happened to fire,
      // typically when the callee answered. Stamp the change so it is seen.
      if (owner != null) owner.markOwnershipPublished() else audioRevision.incrementAndGet()
      publishedOwnerCallId = owner?.callId
    }

    CallEventRelay.emit("onAudioSessionChanged", audioSessionState())
  }

  private fun attributes(record: CallRecord): CallAttributesCompat = CallAttributesCompat(
    record.displayName,
    Uri.parse("sip:${Uri.encode(record.handle)}"),
    if (record.isIncoming) CallAttributesCompat.DIRECTION_INCOMING else CallAttributesCompat.DIRECTION_OUTGOING,
    telecomCallType(record.isVideo),
    CallAttributesCompat.SUPPORTS_SET_INACTIVE,
    // No `preferredStartingCallEndpoint`: see the class comment. The start
    // policy is applied by the session once Telecom publishes its endpoints.
  )
}

/**
 * One live Telecom call: its control scope and its route state. Nothing here is
 * shared between calls, which is what makes several concurrent calls possible.
 */
internal class TelecomSession(val callId: String, private val isVideo: Boolean) {
  @Volatile private var control: CallControlScope? = null
  @Volatile private var disconnecting = false

  private val routeLock = Any()
  private var endpoints: List<CallEndpointCompat> = emptyList()
  private var current: CallEndpointCompat? = null

  /** The route this call should be on. Null until the start policy has resolved. */
  private var desired: ParcelUuid? = null
  private var resolvedStart = false

  @Volatile var revision: Long = 0L
    private set

  fun attach(scope: CallControlScope) {
    control = scope
  }

  /**
   * Stamps a fresh revision without a route change. The snapshot JavaScript
   * receives once this call owns the session names it and lists its routes, so
   * it must carry a revision newer than the ownerless ones published before.
   */
  fun markOwnershipPublished() {
    synchronized(routeLock) { revision = TelecomCallCoordinator.nextAudioRevision() }
  }

  fun availableRoutes(): List<Map<String, String>> = synchronized(routeLock) { endpoints.map { it.toRoute() } }

  fun currentRoute(): Map<String, String>? = synchronized(routeLock) { current?.toRoute() }

  /**
   * Runs for the lifetime of the Telecom session. The collectors are children of
   * the call scope, so the scope stays open until Telecom disconnects the call
   * and cancels them.
   */
  fun observe(scope: CallControlScope) = with(scope) {
    launch {
      // The record may already have ended while `addCall` was in flight. Ending
      // a call that is still being established must never be skipped.
      if (CallRegistry.get(callId)?.system == SystemPhase.ENDED) {
        disconnect(DisconnectCause(DisconnectCause.LOCAL))
      }
    }
    launch {
      currentCallEndpoint.collect { endpoint ->
        synchronized(routeLock) {
          current = endpoint
          revision = TelecomCallCoordinator.nextAudioRevision()
        }
        TelecomCallCoordinator.emitAudioState()
      }
    }
    launch {
      availableEndpoints.collect { available ->
        val target = synchronized(routeLock) {
          val previous = endpoints
          endpoints = available
          revision = TelecomCallCoordinator.nextAudioRevision()
          resolveDesiredLocked(previous, available)
        }
        TelecomCallCoordinator.emitAudioState()
        target?.let { applyPolicyRoute(scope, it) }
      }
    }
    launch {
      // Telecom publishes mute as an observable that a self-managed call cannot
      // set. Adopt it so the record — which the notification and JavaScript both
      // render — stays the single source of truth.
      isMuted.collect { muted -> CallCommands.onSystemMute(callId, muted) }
    }
  }

  suspend fun answer(): Boolean {
    val scope = control ?: return false
    return scope.answer(telecomCallType(isVideo)) is CallControlResult.Success
  }

  suspend fun setHeld(held: Boolean): Boolean {
    val scope = control ?: return false
    val result = if (held) scope.setInactive() else scope.setActive()
    if (result !is CallControlResult.Success) return false

    // Unholding is the one point where Telecom can reset the route, so the
    // call's chosen route is re-asserted here and nowhere else.
    if (!held) reassertRoute(scope)
    return true
  }

  suspend fun disconnect(cause: DisconnectCause): Boolean {
    val scope = control ?: return false
    if (disconnecting) return true
    disconnecting = true

    return scope.disconnect(cause) is CallControlResult.Success
  }

  /**
   * Applies a user's route selection.
   *
   * Every refusal is recorded, because all three of them used to fail silently
   * and a route that simply did not change is indistinguishable from one that
   * was never asked for.
   */
  suspend fun requestRoute(routeId: String): Boolean {
    val scope = control
    if (scope == null) {
      CallDiagnostics.record(callId, "audio-route", "refused: no active call control scope")
      return false
    }

    val endpoint = synchronized(routeLock) {
      endpoints.firstOrNull { it.identifier.toString() == routeId }?.also {
        // A user selection — from the app UI or from the system surface — is
        // authoritative for the remainder of the call.
        desired = it.identifier
        resolvedStart = true
      }
    }

    if (endpoint == null) {
      val known = synchronized(routeLock) { endpoints.joinToString(",") { it.identifier.toString() } }
      CallDiagnostics.record(callId, "audio-route", "refused: unknown route $routeId, available [$known]")
      return false
    }

    val result = scope.requestEndpointChange(endpoint)
    val applied = result is CallControlResult.Success

    if (!applied) CallDiagnostics.record(callId, "audio-route", "refused by Telecom: $routeId -> $result")

    return applied
  }

  /**
   * A route this session chose on its own — the start policy, a device that
   * connected, a selection whose device went away. Recorded either way: the
   * start route is applied here and nowhere else, so a refusal must leave a
   * trace in the call's timeline instead of a call that simply stayed put.
   */
  private suspend fun applyPolicyRoute(scope: CallControlScope, endpoint: CallEndpointCompat) {
    val kind = endpoint.toRoute()["kind"]
    val result = scope.requestEndpointChange(endpoint)

    CallDiagnostics.record(
      callId,
      "audio-route",
      if (result is CallControlResult.Success) "policy $kind ok" else "policy $kind refused by Telecom: $result",
    )
  }

  private suspend fun reassertRoute(scope: CallControlScope) {
    val target = synchronized(routeLock) {
      endpoints.firstOrNull { it.identifier == desired }?.takeIf { it.identifier != current?.identifier }
    } ?: return

    scope.requestEndpointChange(target)
  }

  /**
   * Must be called while holding [routeLock]. Returns the endpoint to move to,
   * or null when the current selection is still correct.
   *
   * Three rules, in order: a call that has not resolved yet adopts the start
   * policy as soon as Telecom publishes any endpoints at all; after that a newly
   * connected external device takes over the way it would on a native call; and
   * a selection whose device disappeared falls back to the start policy.
   *
   * The start policy comes first because on the first publication every
   * endpoint is "newly connected": with a wired headset and earbuds both
   * present, the device-takes-over rule would pick whichever Telecom happened
   * to list first, where the routing policy says the wired headset wins.
   */
  private fun resolveDesiredLocked(
    previous: List<CallEndpointCompat>,
    available: List<CallEndpointCompat>,
  ): CallEndpointCompat? {
    if (available.isEmpty()) return null

    val previousIds = previous.map { it.identifier }.toSet()
    val connected = available.firstOrNull { it.isExternal() && it.identifier !in previousIds }
    val selectionLost = desired != null && available.none { it.identifier == desired }

    val target = when {
      !resolvedStart -> preferredEndpoint(available, isVideo)
      connected != null -> connected
      selectionLost -> preferredEndpoint(available, isVideo)
      else -> null
    } ?: return null

    desired = target.identifier
    resolvedStart = true
    return target.takeIf { it.identifier != current?.identifier }
  }
}

/**
 * Start-of-call route selection: a connected wired headset wins, otherwise a
 * Bluetooth or car endpoint, otherwise video starts on speaker and audio on the
 * earpiece.
 */
private fun preferredEndpoint(endpoints: List<CallEndpointCompat>, isVideo: Boolean): CallEndpointCompat? {
  endpoints.firstOrNull { it.type == CallEndpointCompat.TYPE_WIRED_HEADSET }?.let { return it }
  endpoints.firstOrNull { it.type == CallEndpointCompat.TYPE_BLUETOOTH }?.let { return it }
  endpoints.firstOrNull { it.type == CallEndpointCompat.TYPE_STREAMING }?.let { return it }

  val builtIn = if (isVideo) CallEndpointCompat.TYPE_SPEAKER else CallEndpointCompat.TYPE_EARPIECE
  return endpoints.firstOrNull { it.type == builtIn }
}

private fun telecomCallType(isVideo: Boolean): Int =
  if (isVideo) CallAttributesCompat.CALL_TYPE_VIDEO_CALL else CallAttributesCompat.CALL_TYPE_AUDIO_CALL

private fun disconnectCause(reason: String): DisconnectCause = DisconnectCause(
  when (reason) {
    "unanswered" -> DisconnectCause.MISSED
    "declined", "busy" -> DisconnectCause.REJECTED
    "remote-ended", "answered-elsewhere", "remote-failed" -> DisconnectCause.REMOTE
    else -> DisconnectCause.LOCAL
  },
)

private fun CallEndpointCompat.toRoute(): Map<String, String> = mapOf(
  "id" to identifier.toString(),
  "kind" to when (type) {
    CallEndpointCompat.TYPE_EARPIECE -> "earpiece"
    CallEndpointCompat.TYPE_SPEAKER -> "speaker"
    CallEndpointCompat.TYPE_BLUETOOTH -> "bluetooth"
    CallEndpointCompat.TYPE_WIRED_HEADSET -> "wired-headset"
    CallEndpointCompat.TYPE_STREAMING -> "streaming"
    else -> "unknown"
  },
  "name" to name.toString(),
)

private fun CallEndpointCompat.isExternal(): Boolean =
  type == CallEndpointCompat.TYPE_BLUETOOTH ||
    type == CallEndpointCompat.TYPE_WIRED_HEADSET ||
    type == CallEndpointCompat.TYPE_STREAMING
