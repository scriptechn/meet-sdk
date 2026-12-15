package com.scriptechn.meet.callkit

/**
 * Short-lived tombstones for calls the server has already ended. FCM does not
 * order messages, so a cancellation can arrive before its own invite; the
 * tombstone keeps that late invite from ringing for the whole ringing timeout.
 * Bounded in size and age; never a delivery mechanism.
 */
internal object CancelledCallLedger {
  private const val CAPACITY = 64

  private val entries = LinkedHashMap<String, Pair<String, Long>>()

  @Synchronized
  fun record(callId: String, reason: String) {
    prune()
    entries.remove(callId)
    entries[callId] = reason to System.currentTimeMillis()
    while (entries.size > CAPACITY) entries.remove(entries.keys.first())
  }

  @Synchronized
  fun reason(callId: String): String? {
    prune()
    return entries[callId]?.first
  }

  private fun prune() {
    val horizon = System.currentTimeMillis() - MeetCallKitConfig.cancellationMemoryMs
    entries.entries.removeAll { it.value.second < horizon }
  }
}
