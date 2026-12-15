import type { MeetCallKit, Unsubscribe } from './call-kit-bridge.js';
import type { CallEndReason, CallSnapshot, CommandResult } from './types.js';

/**
 * The slice of `MeetClient` (from `@scriptechn/meet-client-core`) this binding
 * drives. Structural, so any client with these methods works and this package
 * takes no dependency on the meeting stack.
 */
export interface CallKitMeetClient {
  setMicMuted(muted: boolean): unknown;
  /** Optional: clients without hold support get their mic muted while held instead. */
  setHeld?(held: boolean): unknown;
  join(): unknown;
  leave(): unknown;
}

export interface BindCallKitOptions {
  /** The system call that represents this meeting. */
  callId: string;
  /**
   * Join the meeting automatically once the system call is live: immediately for
   * Flow A (`dialing`), on answer for Flow B (`accepted`). Default true. When
   * false, call `binding.join()` yourself.
   */
  autoJoin?: boolean;
  /** The client's mic state before binding. Default false (unmuted). */
  initialMicMuted?: boolean;
  /** Called when a client operation fails. The call is ended `failed` when joining fails. */
  onError?(error: unknown, operation: 'join' | 'leave' | 'mute' | 'hold'): void;
}

export interface CallKitMeetBinding {
  readonly callId: string;
  /** Resolves once the meeting is joined and the system call promoted to connected. */
  readonly joined: Promise<void>;
  /** Joins now (when `autoJoin` is false). Idempotent. */
  join(): Promise<void>;
  /** Mute through the system call, so CallKit / the Telecom notification and the meeting stay in sync. */
  setMicMuted(muted: boolean): Promise<CommandResult>;
  /** Hold through the system call. */
  setHeld(held: boolean): Promise<CommandResult>;
  /** Hang up through the system call; the meeting is left when the `ended` transition arrives. */
  leave(reason?: CallEndReason): Promise<CommandResult>;
  /** Stops syncing. Does not end the call. */
  dispose(): void;
}

/**
 * Binds a system call to a `MeetClient`, one way and state-driven:
 *
 * ```
 * CallKit / Telecom UI ─┐
 * binding.setMicMuted ──┼─▶ native registry ─▶ ordered transitions ─▶ MeetClient
 * binding.leave / hold ─┘                                              setMicMuted / setHeld / leave / join
 * ```
 *
 * Every change — from the lock screen, a Bluetooth headset button, CarPlay, or
 * the app's own buttons — flows through the native registry first, so the
 * system UI and the meeting can never disagree. Each transition is reconciled
 * against what was last applied to the client, so replays and duplicates are
 * harmless.
 *
 * Mapping:
 * - `system: dialing | accepted` (session `idle`) → `setSessionPhase('joining')`,
 *   `meetClient.join()`, `setSessionPhase('joined')` (promotes to connected).
 *   A failed join ends the call with `failed`.
 * - `isMuted` changed → `meetClient.setMicMuted(isMuted)`
 * - `isHeld` changed → `meetClient.setHeld(isHeld)` (or mic mute while held)
 * - `system: ended` → `meetClient.leave()` once.
 */
export function bindCallKitToMeetClient(
  callKit: MeetCallKit,
  meetClient: CallKitMeetClient,
  options: BindCallKitOptions,
): CallKitMeetBinding {
  const { callId } = options;
  const autoJoin = options.autoJoin ?? true;

  let appliedMuted = options.initialMicMuted ?? false;
  let userMuted = appliedMuted;
  let appliedHeld = false;
  let joinStarted = false;
  let left = false;
  let disposed = false;
  let allowJoin = autoJoin;

  let resolveJoined!: () => void;
  let rejectJoined!: (error: unknown) => void;
  const joined = new Promise<void>((resolve, reject) => {
    resolveJoined = resolve;
    rejectJoined = reject;
  });
  // Unobserved rejections are reported through onError instead.
  joined.catch(() => undefined);

  const report = (error: unknown, operation: 'join' | 'leave' | 'mute' | 'hold') => {
    options.onError?.(error, operation);
  };

  const run = (operation: 'leave' | 'mute' | 'hold', action: () => unknown) => {
    try {
      const result = action();
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        (result as Promise<unknown>).then(undefined, (error) => report(error, operation));
      }
    } catch (error) {
      report(error, operation);
    }
  };

  const startJoin = async () => {
    if (joinStarted || left || disposed) return;
    joinStarted = true;
    try {
      await callKit.setSessionPhase(callId, 'joining');
      await meetClient.join();
      if (left || disposed) return;
      await callKit.setSessionPhase(callId, 'joined');
      resolveJoined();
    } catch (error) {
      report(error, 'join');
      rejectJoined(error);
      await callKit.end(callId, 'failed');
    }
  };

  const applyMic = () => {
    const effective = userMuted || (appliedHeld && !meetClient.setHeld);
    if (effective === appliedMuted) return;
    appliedMuted = effective;
    run('mute', () => meetClient.setMicMuted(effective));
  };

  const reconcile = (snapshot: CallSnapshot) => {
    if (disposed || snapshot.callId !== callId) return;

    if (snapshot.system === 'ended') {
      if (!left) {
        left = true;
        if (joinStarted) run('leave', () => meetClient.leave());
        rejectJoined(new Error(`call ended: ${snapshot.endReason ?? 'unknown'}`));
      }
      return;
    }

    if (snapshot.isHeld !== appliedHeld) {
      appliedHeld = snapshot.isHeld;
      if (meetClient.setHeld) {
        const held = appliedHeld;
        run('hold', () => meetClient.setHeld?.(held));
      }
    }

    userMuted = snapshot.isMuted;
    applyMic();

    const live = snapshot.system === 'dialing' || snapshot.system === 'accepted';
    if (live && snapshot.session === 'idle' && allowJoin) void startJoin();
    if (snapshot.session === 'joined' && joinStarted) resolveJoined();
  };

  const unsubscribe: Unsubscribe = callKit.onCallTransition(callId, (transition) => reconcile(transition.snapshot));
  const unsubscribeResync = callKit.onResync((calls) => {
    const snapshot = calls.find((call) => call.callId === callId);
    if (snapshot) reconcile(snapshot);
  });

  // The call may already be live (answered from the lock screen before JS booted,
  // or started just before binding): reconcile against the current state.
  const current = callKit.getCall(callId);
  if (current) reconcile(current);

  return {
    callId,
    joined,
    join: async () => {
      allowJoin = true;
      const snapshot = callKit.getCall(callId);
      if (snapshot) reconcile(snapshot);
      await joined;
    },
    setMicMuted: (muted) => callKit.setMuted(callId, muted),
    setHeld: (held) => callKit.setHeld(callId, held),
    leave: (reason = 'local-ended') => callKit.end(callId, reason),
    dispose: () => {
      disposed = true;
      unsubscribe();
      unsubscribeResync();
    },
  };
}
