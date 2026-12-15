import {
  MeetCallKitUnavailableError,
  type NativeMeetCallKitModule,
  resolveNativeModule,
} from './native-module.js';
import { TransitionCursor } from './transition-cursor.js';
import type {
  AudioSessionState,
  CallDescriptor,
  CallDiagnosticEntry,
  CallDisplayUpdate,
  CallEndReason,
  CallKitCapabilities,
  CallKitConfiguration,
  CallSnapshot,
  CallTone,
  CallTransition,
  CommandResult,
  EventSubscription,
  ScheduledCallDescriptor,
  SessionPhase,
} from './types.js';
import { deriveSystemCallUUID } from './uuid.js';

export type TransitionListener = (transition: CallTransition) => void;
export type ResyncListener = (calls: CallSnapshot[], seq: number) => void;
export type Unsubscribe = () => void;

export interface MeetCallKitOptions {
  /** Inject a native module (tests, custom transports). Defaults to the linked Expo module. */
  nativeModule?: NativeMeetCallKitModule;
  /** Applied with `configure()` on construction. */
  configuration?: CallKitConfiguration;
  /** Cursor to resume from, e.g. persisted across a JS reload. Default 0 (full replay). */
  initialSeq?: number;
}

/**
 * Typed client for the native call capability (CallKit on iOS, Core Telecom +
 * a `phoneCall|microphone|camera` foreground service on Android).
 *
 * Two first-class telemedicine entry flows:
 *
 * - **Flow A — scheduled appointment.** The patient taps "Join visit" in the
 *   app: `startScheduledCall()` registers an active system call, which gives the
 *   media session background survival, lock-screen controls and Bluetooth /
 *   speaker routing. Needs **no** PushKit / VoIP setup.
 * - **Flow B — incoming ringing call.** The clinician rings the patient: a VoIP
 *   push (iOS) or high-priority FCM message (Android) is presented natively even
 *   when the app is killed. Answering before JavaScript boots is replayed through
 *   the ordered transition log, so nothing is lost.
 *
 * All lifecycle state arrives through one ordered, exactly-once stream —
 * `onTransition()` — merged from live events and the native log.
 */
export class MeetCallKit {
  readonly native: NativeMeetCallKitModule;

  private readonly cursor: TransitionCursor;
  private readonly transitionListeners = new Set<TransitionListener>();
  private readonly resyncListeners = new Set<ResyncListener>();
  private readonly calls = new Map<string, CallSnapshot>();
  private subscription: EventSubscription | null = null;
  private audioRevision = -1;

  constructor(options: MeetCallKitOptions = {}) {
    const native = options.nativeModule ?? resolveNativeModule();
    if (!native) throw new MeetCallKitUnavailableError();
    this.native = native;

    this.cursor = new TransitionCursor(
      native,
      {
        onTransition: (transition) => {
          this.calls.set(transition.callId, transition.snapshot);
          for (const listener of [...this.transitionListeners]) listener(transition);
        },
        onResync: (calls, seq) => {
          this.calls.clear();
          for (const call of calls) this.calls.set(call.callId, call);
          for (const listener of [...this.resyncListeners]) listener(calls, seq);
        },
      },
      options.initialSeq ?? 0,
    );

    if (options.configuration) this.configure(options.configuration);
  }

  // MARK: - Lifecycle stream

  /**
   * Attaches the live listener, then replays the native log from the cursor —
   * in that order, so nothing emitted in between is lost (duplicates are
   * discarded by `seq`). Idempotent. Called automatically by `onTransition`.
   */
  start(): this {
    if (this.subscription) return this;
    this.subscription = this.native.addListener('onCallTransition', (transition) => {
      this.cursor.accept(transition);
    });
    this.cursor.drain();
    return this;
  }

  stop(): void {
    this.subscription?.remove();
    this.subscription = null;
  }

  /** Re-drains the native log (e.g. on app foreground). Safe to call any time. */
  sync(): void {
    if (!this.subscription) {
      this.start();
      return;
    }
    this.cursor.drain();
  }

  /** The cursor: the `seq` of the newest transition delivered. Persist it to resume after a reload. */
  get seq(): number {
    return this.cursor.seq;
  }

  onTransition(listener: TransitionListener): Unsubscribe {
    this.transitionListeners.add(listener);
    this.start();
    return () => this.transitionListeners.delete(listener);
  }

  /** Fired when the bounded native log no longer held the cursor and state was rebuilt from `getCalls()`. */
  onResync(listener: ResyncListener): Unsubscribe {
    this.resyncListeners.add(listener);
    return () => this.resyncListeners.delete(listener);
  }

  /** Transitions for one call only. */
  onCallTransition(callId: string, listener: TransitionListener): Unsubscribe {
    return this.onTransition((transition) => {
      if (transition.callId === callId) listener(transition);
    });
  }

  // MARK: - Configuration & reads

  /** Persisted natively, so a push that wakes a killed app honours it too. */
  configure(configuration: CallKitConfiguration): void {
    this.native.configure(configuration);
  }

  getConfiguration(): Record<string, unknown> {
    return this.native.getConfiguration();
  }

  getCapabilities(): CallKitCapabilities {
    return this.native.getCapabilities();
  }

  /** `NitroWebRTCSPI`, `RTCAudioSession`, `none` (iOS) or `telecom` (Android). */
  getAudioEngine(): string {
    return this.native.getAudioEngine();
  }

  getCalls(): CallSnapshot[] {
    return this.native.getCalls();
  }

  getCall(callId: string): CallSnapshot | null {
    return this.native.getCall(callId);
  }

  /** The last snapshot seen on the transition stream (no native round-trip). */
  getCachedCall(callId: string): CallSnapshot | undefined {
    return this.calls.get(callId);
  }

  /** The deterministic CallKit UUID for `callId` (pure; same on every platform and on a backend). */
  static deriveSystemCallUUID(callId: string): string {
    return deriveSystemCallUUID(callId);
  }

  // MARK: - Flow A: scheduled appointment

  /**
   * The user tapped "Join visit". Registers an active system call (CallKit
   * outgoing call / Core Telecom call + foreground service) so audio survives
   * backgrounding and routes to Bluetooth/speaker — **no PushKit needed**.
   *
   * Idempotent through `joinCall`: if the same `callId` is already ringing (the
   * clinician rang while the patient opened the app), it is answered instead of
   * creating a second system call.
   */
  startScheduledCall(descriptor: ScheduledCallDescriptor): Promise<CommandResult> {
    return this.native.joinCall(normalizeDescriptor(descriptor));
  }

  /**
   * Joins a call the server has already confirmed. One command for all cases:
   * no record → creates a `dialing` system call; `ringing` incoming → answers it;
   * `accepted` → no-op.
   */
  joinCall(descriptor: CallDescriptor): Promise<CommandResult> {
    return this.native.joinCall(descriptor);
  }

  startOutgoingCall(descriptor: CallDescriptor): Promise<CommandResult> {
    return this.native.startOutgoingCall(descriptor);
  }

  // MARK: - Flow B: incoming ringing call

  /**
   * Presents an incoming call from a socket event while the app is running. A
   * VoIP/FCM push for the same `callId` converges on the same record.
   */
  reportIncomingCall(descriptor: CallDescriptor): Promise<CommandResult> {
    return this.native.reportIncomingCall(descriptor);
  }

  /** Answers a ringing call from in-app UI. A no-op success when it is not ringing. */
  async answerCall(callId: string): Promise<CommandResult> {
    const snapshot = this.native.getCall(callId);
    if (!snapshot) return { snapshot: null, changed: false };
    return this.native.joinCall(descriptorFromSnapshot(snapshot));
  }

  /**
   * The server ended the call before this device answered (`EndCall` /
   * `CancelCall` over the socket). Ends it with `remote-ended` and tombstones the
   * `callId`, so a late VoIP/FCM invite for it never rings. Total and idempotent.
   */
  endIncomingCall(callId: string, reason: CallEndReason = 'remote-ended'): Promise<CommandResult> {
    return this.native.endIncomingCall(callId, reason);
  }

  /** Alias of `endIncomingCall`, matching the native adapter's `resolveCancelledCall`. */
  resolveCancelledCall(callId: string, reason: CallEndReason = 'remote-ended'): Promise<CommandResult> {
    return this.endIncomingCall(callId, reason);
  }

  // MARK: - Common commands

  /** Total: succeeds from every phase, including no record. */
  end(callId: string, reason: CallEndReason = 'local-ended'): Promise<CommandResult> {
    return this.native.end(callId, reason);
  }

  /** The session layer's only write. `joined` is the single edge that promotes the call to connected. */
  setSessionPhase(callId: string, phase: SessionPhase): Promise<CommandResult> {
    return this.native.setSessionPhase(callId, phase);
  }

  setMuted(callId: string, muted: boolean): Promise<CommandResult> {
    return this.native.setMuted(callId, muted);
  }

  setHeld(callId: string, held: boolean): Promise<CommandResult> {
    return this.native.setHeld(callId, held);
  }

  updateDisplay(update: CallDisplayUpdate): Promise<CommandResult> {
    return this.native.updateDisplay(update);
  }

  // MARK: - Audio

  getAudioSessionState(): AudioSessionState {
    return this.native.getAudioSessionState();
  }

  requestAudioRoute(callId: string, routeId: string): Promise<AudioSessionState> {
    return this.native.requestAudioRoute(callId, routeId);
  }

  presentAudioRoutePicker(): Promise<boolean> {
    return this.native.presentAudioRoutePicker();
  }

  /** Audio-session snapshots, newest-wins: a snapshot older than one already delivered is dropped. */
  onAudioSessionChanged(listener: (state: AudioSessionState) => void): Unsubscribe {
    const subscription = this.native.addListener('onAudioSessionChanged', (state) => {
      if (state.revision < this.audioRevision) return;
      this.audioRevision = state.revision;
      listener(state);
    });
    return () => subscription.remove();
  }

  isCaptureBlockedBySystemCall(): boolean {
    return this.native.isCaptureBlockedBySystemCall();
  }

  // MARK: - VoIP push token (Flow B, iOS)

  getVoipToken(): string | null {
    return this.native.getVoipToken();
  }

  onVoipTokenChanged(listener: (token: string | null) => void): Unsubscribe {
    const subscription = this.native.addListener('onVoipTokenChanged', ({ token }) => listener(token || null));
    return () => subscription.remove();
  }

  // MARK: - Tones, pickers, platform permissions

  setCallTone(tone: CallTone | null): void {
    this.native.setCallTone(tone);
  }

  playCallEndTone(): void {
    this.native.playCallEndTone();
  }

  playCallPeerLeftTone(): void {
    this.native.playCallPeerLeftTone();
  }

  playCallFeedback(): void {
    this.native.playCallFeedback();
  }

  isScreenSharingSupported(): boolean {
    return this.native.isScreenSharingSupported();
  }

  presentScreenBroadcastPicker(): Promise<boolean> {
    return this.native.presentScreenBroadcastPicker();
  }

  isFullScreenIntentAllowed(): boolean {
    return this.native.isFullScreenIntentAllowed();
  }

  openFullScreenIntentSettings(): Promise<boolean> {
    return this.native.openFullScreenIntentSettings();
  }

  canPostCallNotifications(): boolean {
    return this.native.canPostCallNotifications();
  }

  openCallNotificationSettings(): Promise<boolean> {
    return this.native.openCallNotificationSettings();
  }

  isIgnoringBatteryOptimizations(): boolean {
    return this.native.isIgnoringBatteryOptimizations();
  }

  // MARK: - Diagnostics (observability only)

  setDiagnosticsEnabled(enabled: boolean): void {
    this.native.setDiagnosticsEnabled(enabled);
  }

  isDiagnosticsEnabled(): boolean {
    return this.native.isDiagnosticsEnabled();
  }

  getDiagnostics(callId: string): CallDiagnosticEntry[] {
    return this.native.getDiagnostics(callId);
  }
}

export function normalizeDescriptor(descriptor: ScheduledCallDescriptor): CallDescriptor {
  const callId = descriptor.callId?.trim();
  if (!callId) throw new TypeError('callId is required');

  const displayName = descriptor.displayName?.trim() || callId;
  return {
    callId,
    displayName,
    handle: descriptor.handle?.trim() || callId,
    mediaType: descriptor.mediaType ?? 'video',
    ...(descriptor.opaqueContext !== undefined ? { opaqueContext: descriptor.opaqueContext } : {}),
  };
}

export function descriptorFromSnapshot(snapshot: CallSnapshot): CallDescriptor {
  return {
    callId: snapshot.callId,
    displayName: snapshot.displayName,
    handle: snapshot.handle,
    mediaType: snapshot.mediaType,
    ...(snapshot.opaqueContext !== undefined ? { opaqueContext: snapshot.opaqueContext } : {}),
  };
}

let shared: MeetCallKit | null = null;

/** Process-wide client bound to the linked native module. Throws `MeetCallKitUnavailableError` when not linked. */
export function getMeetCallKit(options?: Omit<MeetCallKitOptions, 'nativeModule'>): MeetCallKit {
  if (!shared) shared = new MeetCallKit(options);
  else if (options?.configuration) shared.configure(options.configuration);
  return shared;
}

/** Whether the native module is linked in this build (false on web, Expo Go, tests). */
export function isMeetCallKitAvailable(): boolean {
  return resolveNativeModule() !== null;
}
