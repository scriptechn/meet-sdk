package com.scriptechn.meet.callkit

import android.content.Context

data class MeetCallKitNativeAction(
  val callId: String,
  val direction: String,
  val type: String,
  /** The terminal reason for an `end`, so app policy can choose reject vs. hangup. */
  val reason: String? = null,
  val requestedValue: Boolean? = null,
  val opaqueContext: String? = null,
)

/**
 * Generic incoming-call descriptor resolved by injected application policy.
 * Its opaque context is persisted by the capability but never interpreted.
 */
data class MeetCallKitIncomingCall(
  val callId: String,
  val displayName: String,
  val handle: String,
  val mediaType: String,
  val opaqueContext: String? = null,
) {
  fun toDescriptor(): Map<String, String> = buildMap {
    put("callId", callId)
    put("displayName", displayName)
    put("handle", handle)
    put("mediaType", mediaType)
    opaqueContext?.let { put("opaqueContext", it) }
  }
}

/** A push saying a call is over before this device answered it (`EndCall` / `CancelCall`). */
data class MeetCallKitCancelledCall(
  val callId: String,
  /** One of the JS `CallEndReason` values. `remote-ended` for a caller cancel. */
  val reason: String = "remote-ended",
)

/**
 * Application policy invoked when a system call action must complete before
 * JavaScript is available. Implementations live in the host app and are
 * selected by class name (`nativeAdapterClass` in the config plugin).
 */
interface MeetCallKitNativeAdapter {
  /** Resolves an invite payload before JavaScript exists. Default: not a call payload. */
  fun resolveIncomingCall(
    context: Context,
    payload: Map<String, String>,
    completion: (MeetCallKitIncomingCall?) -> Unit,
  ) {
    completion(null)
  }

  /** The call a payload says was cancelled (`EndCall`), or null. Ends it unconditionally. */
  fun resolveCancelledCall(context: Context, payload: Map<String, String>): MeetCallKitCancelledCall? = null

  /** The call a payload says was answered on another device, or null. Ends it only while unanswered here. */
  fun resolveAnsweredElsewhere(context: Context, payload: Map<String, String>): String? = null

  /**
   * The host's authenticated server call for an action taken while JavaScript is
   * not running — most importantly a lock-screen decline.
   */
  fun perform(context: Context, action: MeetCallKitNativeAction, completion: (Boolean) -> Unit)
}

/**
 * Built-in adapter for the package's documented push schema — a `meetCallKit`
 * JSON string, or the same keys flat in the FCM data map:
 * `type` (`incoming` | `cancel` | `answered-elsewhere`), `callId`, `displayName`,
 * `handle`, `mediaType`, `context`, `reason`. It never contacts a server.
 */
class MeetCallKitDefaultAdapter : MeetCallKitNativeAdapter {
  private enum class Kind { INCOMING, CANCEL, ANSWERED_ELSEWHERE }

  override fun resolveIncomingCall(
    context: Context,
    payload: Map<String, String>,
    completion: (MeetCallKitIncomingCall?) -> Unit,
  ) {
    val fields = fields(payload)
    val callId = fields?.text("callId")
    if (fields == null || kind(fields) != Kind.INCOMING || callId == null) return completion(null)

    val displayName = fields.text("displayName") ?: MeetCallKitConfig.fallbackDisplayName
    completion(
      MeetCallKitIncomingCall(
        callId = callId,
        displayName = displayName,
        handle = fields.text("handle") ?: displayName,
        mediaType = if (fields.text("mediaType") == "video") "video" else "audio",
        opaqueContext = fields.text("context") ?: fields.text("opaqueContext"),
      ),
    )
  }

  override fun resolveCancelledCall(context: Context, payload: Map<String, String>): MeetCallKitCancelledCall? {
    val fields = fields(payload) ?: return null
    if (kind(fields) != Kind.CANCEL) return null
    val callId = fields.text("callId") ?: return null
    return MeetCallKitCancelledCall(callId, fields.text("reason") ?: "remote-ended")
  }

  override fun resolveAnsweredElsewhere(context: Context, payload: Map<String, String>): String? {
    val fields = fields(payload) ?: return null
    return if (kind(fields) == Kind.ANSWERED_ELSEWHERE) fields.text("callId") else null
  }

  override fun perform(context: Context, action: MeetCallKitNativeAction, completion: (Boolean) -> Unit) =
    completion(false)

  private fun kind(fields: Map<String, String>): Kind? = when (fields.text("type")?.lowercase()) {
    "incoming", "invite", "incomingcall", "incoming-call", "ring" -> Kind.INCOMING
    "cancel", "cancelled", "canceled", "end", "ended", "endcall", "end-call", "cancelcall", "cancel-call" -> Kind.CANCEL
    "answered-elsewhere", "answeredelsewhere", "callanswered", "call-answered" -> Kind.ANSWERED_ELSEWHERE
    else -> null
  }

  private fun fields(payload: Map<String, String>): Map<String, String>? {
    payload["meetCallKit"]?.let { json ->
      return runCatching {
        val nested = org.json.JSONObject(json)
        nested.keys().asSequence().associateWith { nested.optString(it) }
      }.getOrNull()
    }
    return if (payload.containsKey("type")) payload else null
  }

  private fun Map<String, String>.text(key: String): String? = this[key]?.trim()?.takeIf { it.isNotEmpty() }
}
