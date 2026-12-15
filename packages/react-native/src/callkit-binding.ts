import { useEffect, useRef, useState } from 'react';
import type { JoinMeetingOptions, MeetClient } from '@scriptechn/meet-client-core';
import type {
  AudioSessionState,
  BindCallKitOptions,
  CallEndReason,
  CallKitMeetBinding,
  CallKitMeetClient,
  CallSnapshot,
  MeetCallKit,
} from '@scriptechn/meet-react-native-callkit';
import { loadOptionalModule } from './rn-primitives.js';

export type BindCallKitFn = (
  callKit: MeetCallKit,
  meetClient: CallKitMeetClient,
  options: BindCallKitOptions,
) => CallKitMeetBinding;

export interface AdaptMeetClientForCallKitOptions {
  /**
   * Join options (or lazy async resolver) invoked when CallKit promotes the call to
   * live (`dialing` for Flow A scheduled visits or `accepted` for Flow B incoming calls).
   * If omitted and the client is already joined/joining, `join()` resolves as a no-op.
   */
  readonly joinOptions?:
    | JoinMeetingOptions
    | (() => JoinMeetingOptions | Promise<JoinMeetingOptions>);
  /** Leave reason recorded on `MeetClient.leave(reason)` when CallKit ends the call. */
  readonly leaveReason?: string;
}

/**
 * Adapts a `@scriptechn/meet-client-core` `MeetClient` to the structural
 * `CallKitMeetClient` interface expected by `bindCallKitToMeetClient`.
 */
export function adaptMeetClientForCallKit(
  client: MeetClient,
  options: AdaptMeetClientForCallKitOptions = {},
): CallKitMeetClient {
  const leaveReason = options.leaveReason ?? 'callkit_ended';

  return {
    setMicMuted(muted: boolean): Promise<void> {
      return muted ? client.muteMic() : client.unmuteMic();
    },

    setHeld(held: boolean): Promise<void> {
      return client.setHeld(held);
    },

    async join(): Promise<void> {
      const state = client.getSnapshot().connectionState;
      if (state === 'connected' || state === 'joining' || state === 'lobby') {
        return;
      }
      if (!options.joinOptions) {
        return;
      }
      const resolved =
        typeof options.joinOptions === 'function'
          ? await options.joinOptions()
          : options.joinOptions;
      await client.join(resolved);
    },

    async leave(): Promise<void> {
      const state = client.getSnapshot().connectionState;
      if (state === 'ended' || state === 'idle') {
        return;
      }
      await client.leave(leaveReason);
    },
  };
}

export interface MobileCallKitBindingConfig {
  readonly callKit: MeetCallKit;
  readonly callId: string;
  readonly autoJoin?: boolean;
  readonly joinOptions?:
    | JoinMeetingOptions
    | (() => JoinMeetingOptions | Promise<JoinMeetingOptions>);
  readonly leaveReason?: string;
  readonly onError?: (error: unknown, operation: 'join' | 'leave' | 'mute' | 'hold') => void;
  /** Optional explicit `bindCallKitToMeetClient` function override. */
  readonly bindCallKit?: BindCallKitFn;
}

export interface UseCallKitBindingResult {
  readonly binding: CallKitMeetBinding | null;
  readonly audioSession: AudioSessionState | null;
  readonly callSnapshot: CallSnapshot | null;
}

function resolveBindCallKit(override?: BindCallKitFn): BindCallKitFn | null {
  if (override) {
    return override;
  }
  const mod = loadOptionalModule<{ bindCallKitToMeetClient?: BindCallKitFn }>(
    '@scriptechn/meet-react-native-callkit',
  );
  return mod?.bindCallKitToMeetClient ?? null;
}

/**
 * Pure fallback binder implementing the same one-way CallKit -> MeetClient contract
 * if dynamic `require` is unavailable in an ESM-only bundler.
 */
function fallbackBindCallKitToMeetClient(
  callKit: MeetCallKit,
  meetClient: CallKitMeetClient,
  options: BindCallKitOptions,
): CallKitMeetBinding {
  const { callId } = options;
  const autoJoin = options.autoJoin ?? true;

  let appliedMuted = options.initialMicMuted ?? false;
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

    const effectiveMuted = snapshot.isMuted || (appliedHeld && !meetClient.setHeld);
    if (effectiveMuted !== appliedMuted) {
      appliedMuted = effectiveMuted;
      run('mute', () => meetClient.setMicMuted(effectiveMuted));
    }

    const live = snapshot.system === 'dialing' || snapshot.system === 'accepted';
    if (live && snapshot.session === 'idle' && allowJoin) {
      void startJoin();
    }
    if (snapshot.session === 'joined' && joinStarted) {
      resolveJoined();
    }
  };

  const unsubTransition = callKit.onCallTransition(callId, (t) => reconcile(t.snapshot));
  const unsubResync = callKit.onResync((calls) => {
    const snap = calls.find((c) => c.callId === callId);
    if (snap) reconcile(snap);
  });

  const current = callKit.getCall(callId);
  if (current) reconcile(current);

  return {
    callId,
    joined,
    join: async () => {
      allowJoin = true;
      const snap = callKit.getCall(callId);
      if (snap) reconcile(snap);
      await joined;
    },
    setMicMuted: (muted) => callKit.setMuted(callId, muted),
    setHeld: (held) => callKit.setHeld(callId, held),
    leave: (reason: CallEndReason = 'local-ended') => callKit.end(callId, reason),
    dispose: () => {
      disposed = true;
      unsubTransition();
      unsubResync();
    },
  };
}

/**
 * React hook that automatically binds a `@scriptechn/meet-react-native-callkit`
 * `MeetCallKit` call (`callId`) to a `MeetClient` using `bindCallKitToMeetClient`,
 * keeping lock-screen mute, hold, audio routes, and hang-up synchronized.
 */
export function useCallKitBinding(
  client: MeetClient,
  config?: MobileCallKitBindingConfig | null,
): UseCallKitBindingResult {
  const [binding, setBinding] = useState<CallKitMeetBinding | null>(null);
  const [audioSession, setAudioSession] = useState<AudioSessionState | null>(() => {
    if (!config?.callKit) return null;
    try {
      return config.callKit.getAudioSessionState();
    } catch {
      return null;
    }
  });
  const [callSnapshot, setCallSnapshot] = useState<CallSnapshot | null>(() => {
    if (!config?.callKit || !config.callId) return null;
    try {
      return config.callKit.getCall(config.callId);
    } catch {
      return null;
    }
  });

  const latestConfigRef = useRef(config);
  latestConfigRef.current = config;

  const callKit = config?.callKit;
  const callId = config?.callId;
  const autoJoin = config?.autoJoin;
  const bindCallKitOverride = config?.bindCallKit;

  useEffect(() => {
    if (!callKit || !callId) {
      setBinding(null);
      setAudioSession(null);
      setCallSnapshot(null);
      return;
    }

    const adapted = adaptMeetClientForCallKit(client, {
      joinOptions: () => {
        const current = latestConfigRef.current?.joinOptions;
        if (!current) {
          throw new Error('CallKit autoJoin triggered without joinOptions configured.');
        }
        return typeof current === 'function' ? current() : current;
      },
      leaveReason: latestConfigRef.current?.leaveReason,
    });

    const binder = resolveBindCallKit(bindCallKitOverride) ?? fallbackBindCallKitToMeetClient;
    const activeBinding = binder(callKit, adapted, {
      callId,
      autoJoin: autoJoin ?? Boolean(latestConfigRef.current?.joinOptions),
      initialMicMuted: client.getSnapshot().micMuted,
      onError: (err, op) => latestConfigRef.current?.onError?.(err, op),
    });

    setBinding(activeBinding);

    try {
      setAudioSession(callKit.getAudioSessionState());
    } catch {
      // Ignore audio session read failure
    }

    try {
      setCallSnapshot(callKit.getCall(callId));
    } catch {
      // Ignore call snapshot read failure
    }

    const unsubAudio = callKit.onAudioSessionChanged((nextAudio) => {
      setAudioSession(nextAudio);
    });

    const unsubTransition = callKit.onCallTransition(callId, (transition) => {
      setCallSnapshot(transition.snapshot);
    });

    return () => {
      unsubAudio();
      unsubTransition();
      activeBinding.dispose();
    };
  }, [client, callKit, callId, autoJoin, bindCallKitOverride]);

  return {
    binding,
    audioSession,
    callSnapshot,
  };
}
