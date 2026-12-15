package com.scriptechn.meet.callkit

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Bounded, per-call, sanitised timeline of what each layer did and when.
 *
 * This is observability and nothing else. It must never become a delivery,
 * retry or recovery mechanism, and it never performs network I/O — JavaScript
 * reads it with `getDiagnostics(callId)` and decides what to ship.
 *
 * Nothing recorded here carries a payload, handle, display name, token or any
 * other contact data: only a stage name, an owner, the two phases, and a
 * short reason.
 */
object CallDiagnostics {
  private const val CAPACITY_PER_CALL = 64

  // On by default, as on iOS: the stages that matter most (an FCM-started call,
  // a Telecom refusal) happen before JavaScript exists to switch it on. Bounded
  // by CAPACITY_PER_CALL and by the registry forgetting a timeline with its record.
  private val enabled = AtomicBoolean(true)
  private val timelines = ConcurrentHashMap<String, ArrayDeque<Entry>>()

  data class Entry(
    val at: Double,
    val seq: Long,
    val stage: String,
    val owner: String,
    val system: String,
    val session: String,
    val reason: String?,
  ) {
    fun toMap(): Map<String, Any?> = buildMap {
      put("at", at)
      put("seq", seq)
      put("stage", stage)
      put("owner", owner)
      put("system", system)
      put("session", session)
      reason?.let { put("reason", it) }
    }
  }

  fun setEnabled(value: Boolean) {
    enabled.set(value)
    if (!value) timelines.clear()
  }

  fun isEnabled(): Boolean = enabled.get()

  fun record(transition: CallTransition) {
    if (!enabled.get()) return

    append(
      transition.callId,
      Entry(
        at = transition.at,
        seq = transition.seq,
        stage = transition.kind,
        owner = transition.owner,
        system = transition.snapshot.system.wire,
        session = transition.snapshot.session.wire,
        reason = transition.reason,
      ),
    )
  }

  /** A native stage with no phase change of its own, such as a Telecom refusal. */
  fun record(callId: String, stage: String, reason: String? = null) {
    if (!enabled.get()) return

    val record = CallRegistry.get(callId)
    append(
      callId,
      Entry(
        at = System.currentTimeMillis().toDouble(),
        seq = record?.seq ?: 0L,
        stage = stage,
        owner = "native",
        system = record?.system?.wire ?: "reported",
        session = record?.session?.wire ?: "idle",
        reason = reason,
      ),
    )
  }

  fun timeline(callId: String): List<Map<String, Any?>> =
    timelines[callId]?.let { timeline -> synchronized(timeline) { timeline.map(Entry::toMap) } } ?: emptyList()

  fun forget(callId: String) {
    timelines.remove(callId)
  }

  private fun append(callId: String, entry: Entry) {
    val timeline = timelines.getOrPut(callId) { ArrayDeque() }
    synchronized(timeline) {
      timeline.addLast(entry)
      while (timeline.size > CAPACITY_PER_CALL) timeline.removeFirst()
    }
  }
}
