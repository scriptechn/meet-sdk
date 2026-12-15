package com.scriptechn.meet.callkit

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import org.json.JSONObject

/**
 * Every host-specific value this module needs, with nothing app-specific baked in:
 * notification channel IDs and names, every user-visible label, the adapter
 * class, the ringing timeout.
 *
 * Values resolve in this order, first hit wins:
 *
 * 1. Runtime overrides written by JavaScript `configure()`, persisted in
 *    SharedPreferences so a high-priority FCM push that starts a killed process —
 *    before any JavaScript exists — still presents the call the way the app asked.
 * 2. The JSON in the `com.scriptechn.meet.callkit.CONFIG` application meta-data,
 *    written by the Expo config plugin (`app.plugin.js`) at prebuild time.
 * 3. Neutral defaults.
 *
 * Note that Android fixes a notification channel's name and importance at
 * creation: changing `incomingChannelId` is the only way to change them later.
 */
object MeetCallKitConfig {
  const val METADATA_KEY = "com.scriptechn.meet.callkit.CONFIG"
  /** Legacy single-value adapter key, still honoured. */
  const val ADAPTER_METADATA_KEY = "com.scriptechn.meet.callkit.ADAPTER_CLASS"
  private const val PREFERENCES = "com.scriptechn.meet.callkit"
  private const val PREFERENCES_KEY = "configuration"

  @Volatile private var appContext: Context? = null
  @Volatile private var cached: JSONObject? = null

  fun initialize(context: Context) {
    if (appContext == null) appContext = context.applicationContext
  }

  // MARK: - Channels

  val incomingChannelId: String get() = string("incomingChannelId") ?: "meet-callkit.incoming-calls"
  val incomingChannelName: String get() = string("incomingChannelName") ?: "Incoming calls"
  val ongoingChannelId: String get() = string("ongoingChannelId") ?: "meet-callkit.ongoing-calls"
  val ongoingChannelName: String get() = string("ongoingChannelName") ?: "Ongoing calls"

  // MARK: - Behaviour

  val ringingTimeoutMs: Long get() = (int("ringingTimeoutSeconds") ?: 45).coerceAtLeast(5) * 1000L
  val cancellationMemoryMs: Long get() = (int("cancellationMemorySeconds") ?: 60).coerceAtLeast(10) * 1000L
  val nativeAdapterClass: String? get() = string("nativeAdapterClass")
  val usesDefaultPayloadAdapter: Boolean get() = bool("useDefaultPayloadAdapter") ?: true
  val enableScreenBroadcast: Boolean get() = bool("enableScreenBroadcast") ?: false

  // MARK: - Labels

  /** A user-visible label, overridable per key. */
  fun label(key: String, default: String): String = string(key) ?: default

  val fallbackDisplayName: String get() = label("fallbackDisplayName", "Incoming call")

  // MARK: - Overrides

  /** Persists JavaScript overrides; a null value clears its key. */
  fun apply(context: Context, overrides: Map<String, Any?>) {
    initialize(context)
    val preferences = context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    val stored = runCatching { JSONObject(preferences.getString(PREFERENCES_KEY, "{}") ?: "{}") }.getOrDefault(JSONObject())

    for ((key, value) in overrides) {
      if (value == null) stored.remove(key) else stored.put(key, JSONObject.wrap(value))
    }

    preferences.edit().putString(PREFERENCES_KEY, stored.toString()).apply()
    cached = null
  }

  /** The merged configuration, for the JS `getConfiguration()`. */
  @Suppress("UNCHECKED_CAST")
  fun snapshot(): Map<String, Any?> = unwrap(merged()) as Map<String, Any?>

  /** JSON → plain Kotlin values, so Expo can hand them to JavaScript. */
  private fun unwrap(value: Any?): Any? = when (value) {
    null, JSONObject.NULL -> null
    is JSONObject -> value.keys().asSequence().associateWith { unwrap(value.opt(it)) }
    is org.json.JSONArray -> (0 until value.length()).map { unwrap(value.opt(it)) }
    else -> value
  }

  @Synchronized
  private fun merged(): JSONObject {
    cached?.let { return it }

    val context = appContext ?: return JSONObject()
    val result = JSONObject()

    runCatching {
      val metaData = applicationMetaData(context)
      metaData?.getString(METADATA_KEY)?.let { json ->
        val fromManifest = JSONObject(json)
        fromManifest.keys().forEach { result.put(it, fromManifest.get(it)) }
      }
      metaData?.getString(ADAPTER_METADATA_KEY)?.let { if (!result.has("nativeAdapterClass")) result.put("nativeAdapterClass", it) }
    }

    runCatching {
      val preferences = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
      val overrides = JSONObject(preferences.getString(PREFERENCES_KEY, "{}") ?: "{}")
      overrides.keys().forEach { result.put(it, overrides.get(it)) }
    }

    cached = result
    return result
  }

  private fun string(key: String): String? =
    merged().optString(key, "").trim().takeIf { it.isNotEmpty() && it != "null" }

  private fun int(key: String): Int? = when (val value = merged().opt(key)) {
    is Number -> value.toInt()
    is String -> value.toIntOrNull()
    else -> null
  }

  private fun bool(key: String): Boolean? = when (val value = merged().opt(key)) {
    is Boolean -> value
    is String -> value.equals("true", ignoreCase = true)
    else -> null
  }

  private fun applicationMetaData(context: Context) =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.packageManager.getApplicationInfo(
        context.packageName,
        PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
      )
    } else {
      @Suppress("DEPRECATION")
      context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
    }.metaData
}
