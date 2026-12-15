package com.scriptechn.meet.callkit

import java.util.concurrent.CopyOnWriteArrayList

/** Owned by the OS, through this module. It says nothing about the app session. */
enum class SystemPhase(val wire: String) {
  REPORTED("reported"),
  RINGING("ringing"),
  DIALING("dialing"),
  ACCEPTED("accepted"),
  ENDED("ended"),
  ;

  val isTerminal: Boolean get() = this == ENDED
}

/** Owned by the JavaScript session layer. `JOINED` means backend and media are both up. */
enum class SessionPhase(val wire: String) {
  IDLE("idle"),
  JOINING("joining"),
  JOINED("joined"),
  LEAVING("leaving"),
  LEFT("left"),
  ;

  companion object {
    fun fromWire(wire: String): SessionPhase? = entries.firstOrNull { it.wire == wire }
  }
}

data class CallRecord(
  val callId: String,
  val direction: String,
  val mediaType: String,
  val displayName: String,
  val handle: String,
  val opaqueContext: String?,
  val system: SystemPhase,
  val session: SessionPhase,
  val isMuted: Boolean,
  val isHeld: Boolean,
  val seq: Long,
  val createdAt: Double,
  val connectedAt: Double?,
  val endedAt: Double?,
  val endReason: String?,
) {
  val isVideo: Boolean get() = mediaType == "video"
  val isIncoming: Boolean get() = direction == "incoming"

  fun toMap(): Map<String, Any?> = buildMap {
    put("callId", callId)
    put("direction", direction)
    put("mediaType", mediaType)
    put("displayName", displayName)
    put("handle", handle)
    put("system", system.wire)
    put("session", session.wire)
    put("isMuted", isMuted)
    put("isHeld", isHeld)
    put("seq", seq)
    put("createdAt", createdAt)
    opaqueContext?.let { put("opaqueContext", it) }
    connectedAt?.let { put("connectedAt", it) }
    endedAt?.let { put("endedAt", it) }
    endReason?.let { put("endReason", it) }
  }
}

data class CallTransition(
  val seq: Long,
  val at: Double,
  val callId: String,
  val kind: String,
  val owner: String,
  val reason: String?,
  val snapshot: CallRecord,
) {
  fun toMap(): Map<String, Any?> = buildMap {
    put("seq", seq)
    put("at", at)
    put("callId", callId)
    put("kind", kind)
    put("owner", owner)
    put("snapshot", snapshot.toMap())
    reason?.let { put("reason", it) }
  }
}

data class CommandOutcome(val snapshot: CallRecord, val changed: Boolean) {
  fun toMap(): Map<String, Any?> = mapOf("snapshot" to snapshot.toMap(), "changed" to changed)
}

data class TransitionReplay(val transitions: List<CallTransition>, val truncated: Boolean, val seq: Long) {
  fun toMap(): Map<String, Any?> = mapOf(
    "transitions" to transitions.map(CallTransition::toMap),
    "truncated" to truncated,
    "seq" to seq,
  )
}

class CallDescriptorException(message: String) : Exception(message)

/**
 * The single source of truth for every managed call, keyed by `callId`.
 *
 * There are no singletons here: N records may exist concurrently, in any phase.
 * Admission policy — "one active call at a time" — belongs to the app's session
 * layer, not to this capability.
 *
 * Every mutation appends one entry to a bounded, append-only log carrying a
 * process-wide monotonic `seq`. That log is the whole delivery mechanism:
 * subscribers replay from a cursor, in original order, exactly once, and learn
 * from `truncated` when they must resynchronise instead of silently continuing.
 */
object CallRegistry {
  /** Bounded so a long-lived process cannot grow the log without limit. */
  private const val LOG_CAPACITY = 512

  /** How many terminal records stay observable for late reads and diagnostics. */
  private const val RETAINED_ENDED_RECORDS = 8

  private val lock = Any()
  private val records = LinkedHashMap<String, CallRecord>()
  private val log = ArrayDeque<CallTransition>()
  private val listeners = CopyOnWriteArrayList<(CallTransition) -> Unit>()
  private var seq = 0L

  fun addListener(listener: (CallTransition) -> Unit) {
    listeners.add(listener)
  }

  fun removeListener(listener: (CallTransition) -> Unit) {
    listeners.remove(listener)
  }

  fun get(callId: String): CallRecord? = synchronized(lock) { records[callId] }

  fun all(): List<CallRecord> = synchronized(lock) { records.values.toList() }

  fun live(): List<CallRecord> = all().filterNot { it.system.isTerminal }

  /**
   * The call that owns the audio session: live, joined and not held. At most one
   * exists.
   *
   * `live()` rather than `all()` is load-bearing. A record keeps its session
   * phase when it goes terminal, so an ended call that was joined still matches
   * "joined and not held" — and being earlier in the map, it shadowed the call
   * that was actually running. That published a dead call's audio state to
   * JavaScript, and route ids from its endpoint list, so every route the user
   * picked was rejected by the live call as unknown.
   */
  fun audioOwner(): CallRecord? = live().firstOrNull { it.session == SessionPhase.JOINED && !it.isHeld }

  fun currentSeq(): Long = synchronized(lock) { seq }

  fun drain(sinceSeq: Long): TransitionReplay = synchronized(lock) {
    val oldest = log.firstOrNull()?.seq
    // A cursor older than the oldest retained entry means entries were evicted
    // between the two reads. Say so rather than delivering a partial history.
    val truncated = oldest != null && sinceSeq + 1 < oldest
    TransitionReplay(log.filter { it.seq > sinceSeq }, truncated, seq)
  }

  /**
   * Creates the record for a new call, or returns the existing live one
   * untouched. A push and a socket event for one `callId` therefore converge on
   * a single record, and the second caller sees `changed = false`.
   */
  fun create(descriptor: Map<String, Any?>, direction: String, system: SystemPhase): CommandOutcome {
    val callId = descriptor.text("callId") ?: throw CallDescriptorException("callId is required.")
    val displayName = descriptor.text("displayName") ?: throw CallDescriptorException("displayName is required.")
    val handle = descriptor.text("handle") ?: throw CallDescriptorException("handle is required.")

    return publishing {
      val existing = records[callId]
      if (existing != null && !existing.system.isTerminal) return@publishing CommandOutcome(existing, false) to null

      // A terminal record stays observable for late reads, but it must never
      // reserve the call ID against a genuinely new call with the same identity.
      records.remove(callId)
      evictOldestEndedRecords()

      val at = now()
      commit(
        CallRecord(
          callId = callId,
          direction = direction,
          mediaType = if (descriptor["mediaType"] == "video") "video" else "audio",
          displayName = displayName,
          handle = handle,
          opaqueContext = descriptor["opaqueContext"] as? String,
          system = system,
          session = SessionPhase.IDLE,
          isMuted = false,
          isHeld = false,
          seq = 0L,
          createdAt = at,
          connectedAt = null,
          endedAt = null,
          endReason = null,
        ),
        kind = "created",
        owner = "system",
      )
    }
  }

  /**
   * Advances the system phase. Anything the phase graph does not allow — most
   * importantly any write after `ENDED` — is a no-op reporting the current
   * state, never an error.
   */
  fun setSystem(callId: String, phase: SystemPhase, reason: String? = null): CommandOutcome? = publishing {
    val record = records[callId] ?: return@publishing null to null
    if (!record.system.canAdvanceTo(phase)) return@publishing CommandOutcome(record, false) to null

    val ended = phase == SystemPhase.ENDED
    commit(
      record.copy(
        system = phase,
        endedAt = if (ended) now() else record.endedAt,
        endReason = if (ended) reason else record.endReason,
        // A held call still owns a media session; an ended one owns nothing.
        isHeld = if (ended) false else record.isHeld,
      ),
      kind = "system",
      owner = "system",
      reason = if (ended) reason else null,
    )
  }

  /**
   * The session layer's only phase write. `JOINED` is the single edge that may
   * promote a system call to connected, and this registry never writes it.
   */
  fun setSession(callId: String, phase: SessionPhase): CommandOutcome? = publishing {
    val record = records[callId] ?: return@publishing null to null
    if (record.session == phase) return@publishing CommandOutcome(record, false) to null

    commit(
      record.copy(
        session = phase,
        connectedAt = if (phase == SessionPhase.JOINED && record.connectedAt == null) now() else record.connectedAt,
      ),
      kind = "session",
      owner = "session",
    )
  }

  fun setMuted(callId: String, muted: Boolean): CommandOutcome? = publishing {
    val record = records[callId] ?: return@publishing null to null
    if (record.isMuted == muted || record.system.isTerminal) return@publishing CommandOutcome(record, false) to null

    commit(record.copy(isMuted = muted), kind = "muted", owner = "system")
  }

  fun setHeld(callId: String, held: Boolean): CommandOutcome? = publishing {
    val record = records[callId] ?: return@publishing null to null
    if (record.isHeld == held || record.system.isTerminal) return@publishing CommandOutcome(record, false) to null

    commit(record.copy(isHeld = held), kind = "held", owner = "system")
  }

  fun setDisplay(callId: String, displayName: String, handle: String?): CommandOutcome? = publishing {
    val record = records[callId] ?: return@publishing null to null
    val nextName = displayName.trim().takeIf(String::isNotEmpty)
      ?: throw CallDescriptorException("displayName is required.")
    val nextHandle = handle?.trim()?.takeIf(String::isNotEmpty) ?: record.handle
    if (record.displayName == nextName && record.handle == nextHandle) {
      return@publishing CommandOutcome(record, false) to null
    }

    commit(record.copy(displayName = nextName, handle = nextHandle), kind = "display", owner = "system")
  }

  private fun SystemPhase.canAdvanceTo(next: SystemPhase): Boolean = when (this) {
    SystemPhase.REPORTED -> next == SystemPhase.RINGING || next == SystemPhase.DIALING || next == SystemPhase.ENDED
    SystemPhase.RINGING, SystemPhase.DIALING -> next == SystemPhase.ACCEPTED || next == SystemPhase.ENDED
    SystemPhase.ACCEPTED -> next == SystemPhase.ENDED
    SystemPhase.ENDED -> false
  }

  /**
   * Runs a mutation under [lock] and publishes its transition after releasing
   * it. Listeners post notifications and cross the binder, so they must never
   * run while the registry is locked.
   */
  private fun <T> publishing(mutation: () -> Pair<T, CallTransition?>): T {
    val (outcome, transition) = synchronized(lock, mutation)
    transition?.let { published ->
      CallDiagnostics.record(published)
      listeners.forEach { listener -> runCatching { listener(published) } }
    }
    return outcome
  }

  /** Must be called while holding [lock]. Assigns the seq, stores the record, appends the log entry. */
  private fun commit(
    record: CallRecord,
    kind: String,
    owner: String,
    reason: String? = null,
  ): Pair<CommandOutcome, CallTransition> {
    val next = record.copy(seq = ++seq)
    records[next.callId] = next

    val transition = CallTransition(
      seq = next.seq,
      at = now(),
      callId = next.callId,
      kind = kind,
      owner = owner,
      reason = reason,
      snapshot = next,
    )
    log.addLast(transition)
    while (log.size > LOG_CAPACITY) log.removeFirst()

    return CommandOutcome(next, true) to transition
  }

  /** Must be called while holding [lock]. */
  private fun evictOldestEndedRecords() {
    val ended = records.values.filter { it.system.isTerminal }
    if (ended.size < RETAINED_ENDED_RECORDS) return

    ended.take(ended.size - RETAINED_ENDED_RECORDS + 1).forEach {
      records.remove(it.callId)
      CallDiagnostics.forget(it.callId)
    }
  }

  private fun Map<String, Any?>.text(key: String): String? =
    (this[key] as? String)?.trim()?.takeIf(String::isNotEmpty)

  private fun now(): Double = System.currentTimeMillis().toDouble()
}
