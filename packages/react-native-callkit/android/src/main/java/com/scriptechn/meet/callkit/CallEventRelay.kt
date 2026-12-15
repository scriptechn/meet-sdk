package com.scriptechn.meet.callkit

import android.os.Handler
import android.os.Looper

/**
 * Forwards native events to JavaScript, in order, with nothing else.
 *
 * There is deliberately no pending queue here, and no coalescing, dedup or
 * reordering. Lifecycle delivery is guaranteed by the registry's ordered
 * transition log instead: JavaScript replays from its cursor with
 * `drainTransitions` and discards anything it has already seen by `seq`. An
 * event dropped here because nobody was listening is therefore not lost, and a
 * queue that tried to re-deliver it would only reorder it.
 */
object CallEventRelay {
  private val handler = Handler(Looper.getMainLooper())
  private val observedNames = mutableSetOf<String>()
  private var module: MeetCallKitModule? = null

  @Synchronized
  fun attach(nextModule: MeetCallKitModule) {
    module = nextModule
  }

  @Synchronized
  fun detach(currentModule: MeetCallKitModule) {
    if (module === currentModule) {
      module = null
      observedNames.clear()
    }
  }

  @Synchronized
  fun startObserving(name: String) {
    observedNames.add(name)
  }

  @Synchronized
  fun stopObserving(name: String) {
    observedNames.remove(name)
  }

  /** Whether JavaScript is live and listening for call lifecycle transitions. */
  @Synchronized
  fun hasSubscribers(): Boolean = module != null && "onCallTransition" in observedNames

  @Synchronized
  fun emit(name: String, body: Map<String, Any?>) {
    val currentModule = module ?: return
    if (name !in observedNames) return

    handler.post { runCatching { currentModule.sendEvent(name, body) } }
  }
}
