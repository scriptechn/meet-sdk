import type { CallSnapshot, CallTransition, TransitionReplay } from './types.js';

export interface TransitionSource {
  drainTransitions(sinceSeq: number): TransitionReplay;
  getCalls(): CallSnapshot[];
}

export interface TransitionCursorHandlers {
  /** Called once per transition, in `seq` order, never twice for one `seq`. */
  onTransition(transition: CallTransition): void;
  /**
   * The native log no longer holds the cursor (it is bounded), so the history is
   * incomplete. `calls` is the authoritative current state; rebuild from it.
   */
  onResync?(calls: CallSnapshot[], seq: number): void;
}

/**
 * Exactly-once, in-order consumption of the native transition log.
 *
 * Live events and replays (`drainTransitions`) are merged through one rule:
 * a transition is delivered only if its `seq` is greater than the last one
 * delivered. A live event that skips ahead (`seq > cursor + 1`) means events
 * were missed — typically emitted before the JS listener attached, e.g. a call
 * answered from the lock screen before JavaScript booted — so the gap is filled
 * by draining from the cursor. A drain that reports `truncated` falls back to a
 * full `getCalls()` resync.
 *
 * Re-entrant safe: a transition emitted while another is being delivered is
 * queued and delivered after it, still in order.
 */
export class TransitionCursor {
  private cursor: number;
  private delivering = false;
  private readonly pending: CallTransition[] = [];

  constructor(
    private readonly source: TransitionSource,
    private readonly handlers: TransitionCursorHandlers,
    initialSeq = 0,
  ) {
    this.cursor = initialSeq;
  }

  /** The `seq` of the last transition delivered (or resynced to). */
  get seq(): number {
    return this.cursor;
  }

  /** Feeds one live event. Returns false when it was a duplicate or stale. */
  accept(transition: CallTransition): boolean {
    if (transition.seq <= this.cursor) return false;

    if (transition.seq > this.cursor + 1 && !this.delivering) {
      // Gap: fill it from the native log, which includes this transition.
      this.drain();
      return true;
    }

    this.enqueue([transition]);
    return true;
  }

  /**
   * Replays everything after the cursor. Call it once after attaching the live
   * listener (cold start), and whenever the app returns to the foreground.
   * Returns the number of transitions delivered, or -1 after a truncation resync.
   */
  drain(): number {
    const replay = this.source.drainTransitions(this.cursor);

    if (replay.truncated) {
      const calls = this.source.getCalls();
      const newest = calls.reduce((max, call) => Math.max(max, call.seq), replay.seq);
      this.cursor = Math.max(this.cursor, newest);
      this.handlers.onResync?.(calls, this.cursor);
      return -1;
    }

    const fresh = replay.transitions.filter((transition) => transition.seq > this.cursor);
    this.enqueue(fresh);
    return fresh.length;
  }

  private enqueue(transitions: CallTransition[]): void {
    this.pending.push(...transitions);
    this.pending.sort((left, right) => left.seq - right.seq);
    if (this.delivering) return;

    this.delivering = true;
    try {
      let next = this.pending.shift();
      while (next) {
        if (next.seq > this.cursor) {
          this.cursor = next.seq;
          this.handlers.onTransition(next);
        }
        next = this.pending.shift();
      }
    } finally {
      this.delivering = false;
    }
  }
}
