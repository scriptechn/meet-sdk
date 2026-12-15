/**
 * A faithful in-memory port of the native registry + command semantics
 * (ios/CallRegistry.swift, ios/CallCommands.swift, android CallRegistry.kt /
 * CallCommands.kt): bounded ordered log, monotonic seq, idempotent commands,
 * phase graph, the cancellation ledger, and live-event emission that can be
 * "detached" to simulate JavaScript not running yet.
 */
import type { NativeMeetCallKitModule } from '../src/native-module.js';
import type {
  AudioSessionState,
  CallDescriptor,
  CallEndReason,
  CallSnapshot,
  CallTransition,
  CommandResult,
  EventSubscription,
  MeetCallKitEvents,
  SessionPhase,
  SystemPhase,
  TransitionKind,
  TransitionReplay,
} from '../src/types.js';
import { deriveSystemCallUUID } from '../src/uuid.js';

const ADVANCE: Record<SystemPhase, SystemPhase[]> = {
  reported: ['ringing', 'dialing', 'ended'],
  ringing: ['accepted', 'ended'],
  dialing: ['accepted', 'ended'],
  accepted: ['ended'],
  ended: [],
};

type Listener = (payload: unknown) => void;

export interface FakeNativeOptions {
  logCapacity?: number;
  /** When false, events are not emitted (JS not attached / killed app). */
  attached?: boolean;
}

export class FakeNative {
  readonly logCapacity: number;
  attached: boolean;
  seq = 0;
  log: CallTransition[] = [];
  records = new Map<string, CallSnapshot>();
  cancelled = new Map<string, CallEndReason>();
  configuration: Record<string, unknown> = {};
  /** CallKit-side actions the app requested, for assertions. */
  systemRequests: string[] = [];
  private listeners = new Map<string, Set<Listener>>();

  constructor(options: FakeNativeOptions = {}) {
    this.logCapacity = options.logCapacity ?? 512;
    this.attached = options.attached ?? true;
  }

  // MARK: - Registry

  private commit(next: CallSnapshot, kind: TransitionKind, owner: 'system' | 'session', reason?: CallEndReason) {
    this.seq += 1;
    const snapshot = { ...next, seq: this.seq };
    this.records.set(snapshot.callId, snapshot);
    const transition: CallTransition = {
      seq: this.seq,
      at: Date.now(),
      callId: snapshot.callId,
      kind,
      owner,
      snapshot,
      ...(reason ? { reason } : {}),
    };
    this.log.push(transition);
    if (this.log.length > this.logCapacity) this.log.splice(0, this.log.length - this.logCapacity);
    this.emit('onCallTransition', transition);
    return snapshot;
  }

  private create(descriptor: CallDescriptor, direction: 'incoming' | 'outgoing', system: SystemPhase): CommandResult {
    if (!descriptor.callId?.trim()) throw new Error('callId is required.');
    const existing = this.records.get(descriptor.callId);
    if (existing && existing.system !== 'ended') return { snapshot: existing, changed: false };

    const snapshot = this.commit(
      {
        callId: descriptor.callId,
        direction,
        mediaType: descriptor.mediaType === 'video' ? 'video' : 'audio',
        displayName: descriptor.displayName,
        handle: descriptor.handle,
        ...(descriptor.opaqueContext ? { opaqueContext: descriptor.opaqueContext } : {}),
        system,
        session: 'idle',
        isMuted: false,
        isHeld: false,
        seq: 0,
        createdAt: Date.now(),
      },
      'created',
      'system',
    );
    return { snapshot, changed: true };
  }

  setSystem(callId: string, phase: SystemPhase, reason?: CallEndReason): CommandResult {
    const record = this.records.get(callId);
    if (!record) return { snapshot: null, changed: false };
    if (!ADVANCE[record.system].includes(phase)) return { snapshot: record, changed: false };

    const next: CallSnapshot = { ...record, system: phase };
    if (phase === 'ended') {
      next.endedAt = Date.now();
      if (reason) next.endReason = reason;
      next.isHeld = false;
    }
    return { snapshot: this.commit(next, 'system', 'system', phase === 'ended' ? reason : undefined), changed: true };
  }

  private setFlag(callId: string, key: 'isMuted' | 'isHeld', value: boolean): CommandResult {
    const record = this.records.get(callId);
    if (!record) return { snapshot: null, changed: false };
    if (record.system === 'ended' || record[key] === value) return { snapshot: record, changed: false };
    return { snapshot: this.commit({ ...record, [key]: value }, key === 'isMuted' ? 'muted' : 'held', 'system'), changed: true };
  }

  // MARK: - Simulated system (CallKit / Telecom) actions

  systemAnswer(callId: string) {
    this.setSystem(callId, 'accepted');
  }

  systemMute(callId: string, muted: boolean) {
    this.setFlag(callId, 'isMuted', muted);
  }

  systemHold(callId: string, held: boolean) {
    this.setFlag(callId, 'isHeld', held);
  }

  systemEnd(callId: string) {
    const record = this.records.get(callId);
    this.setSystem(callId, 'ended', record?.system === 'ringing' ? 'declined' : 'local-ended');
  }

  /** What VoipPushCoordinator does with a resolved `EndCall` VoIP push. */
  voipCancelPush(callId: string, reason: CallEndReason = 'remote-ended') {
    this.cancelled.set(callId, reason);
    this.systemRequests.push(`report-and-end:${deriveSystemCallUUID(callId)}`);
    const record = this.records.get(callId);
    if (record && record.system !== 'ended') this.setSystem(callId, 'ended', reason);
  }

  /** What VoipPushCoordinator does with a resolved invite VoIP push. */
  voipInvitePush(descriptor: CallDescriptor) {
    if (this.cancelled.has(descriptor.callId)) {
      this.systemRequests.push(`report-and-end:${deriveSystemCallUUID(descriptor.callId)}`);
      return;
    }
    void this.reportIncomingCall(descriptor);
  }

  // MARK: - Events

  addListener<E extends keyof MeetCallKitEvents>(event: E, listener: MeetCallKitEvents[E]): EventSubscription {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener as Listener);
    this.listeners.set(event, set);
    return { remove: () => set.delete(listener as Listener) };
  }

  emit(event: keyof MeetCallKitEvents, payload: unknown) {
    if (!this.attached) return;
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(payload);
  }

  // MARK: - NativeMeetCallKitModule

  configure(options: Record<string, unknown>) {
    Object.assign(this.configuration, options);
  }
  getConfiguration() {
    return { ...this.configuration };
  }
  getAudioEngine() {
    return 'none';
  }
  getSystemCallUUID(callId: string) {
    return deriveSystemCallUUID(callId).toUpperCase();
  }
  getCapabilities() {
    return {
      supportsSystemCallUi: true,
      supportsPushToken: true,
      supportsAudioRouteSelection: true,
      supportsHolding: true,
      supportsMute: true,
    };
  }
  getCalls() {
    return [...this.records.values()];
  }
  getCall(callId: string) {
    return this.records.get(callId) ?? null;
  }
  drainTransitions(sinceSeq: number): TransitionReplay {
    const first = this.log[0];
    return {
      transitions: this.log.filter((transition) => transition.seq > sinceSeq),
      truncated: first ? sinceSeq + 1 < first.seq : false,
      seq: this.seq,
    };
  }

  async reportIncomingCall(descriptor: CallDescriptor): Promise<CommandResult> {
    const cancelledReason = this.cancelled.get(descriptor.callId);
    if (cancelledReason) {
      const created = this.create(descriptor, 'incoming', 'reported');
      if (!created.changed) return created;
      return this.setSystem(descriptor.callId, 'ended', cancelledReason);
    }
    const created = this.create(descriptor, 'incoming', 'ringing');
    if (created.changed) this.systemRequests.push(`reportNewIncomingCall:${descriptor.callId}`);
    return created;
  }

  async startOutgoingCall(descriptor: CallDescriptor): Promise<CommandResult> {
    const created = this.create(descriptor, 'outgoing', 'dialing');
    if (created.changed) this.systemRequests.push(`CXStartCallAction:${descriptor.callId}`);
    return created;
  }

  async joinCall(descriptor: CallDescriptor): Promise<CommandResult> {
    const existing = this.records.get(descriptor.callId);
    if (!existing || existing.system === 'ended') return this.startOutgoingCall(descriptor);
    if (existing.system === 'ringing' && existing.direction === 'incoming') {
      this.systemRequests.push(`CXAnswerCallAction:${descriptor.callId}`);
      return this.setSystem(descriptor.callId, 'accepted');
    }
    return { snapshot: existing, changed: false };
  }

  async end(callId: string, reason: CallEndReason): Promise<CommandResult> {
    return this.setSystem(callId, 'ended', reason);
  }

  async endIncomingCall(callId: string, reason: CallEndReason): Promise<CommandResult> {
    this.cancelled.set(callId, reason);
    return this.setSystem(callId, 'ended', reason);
  }

  async setSessionPhase(callId: string, phase: SessionPhase): Promise<CommandResult> {
    const record = this.records.get(callId);
    if (!record) return { snapshot: null, changed: false };
    if (record.system === 'ended') return { snapshot: record, changed: false };

    if (phase === 'joined' && record.system !== 'accepted') {
      this.systemRequests.push(`reportConnected:${callId}`);
      this.setSystem(callId, 'accepted');
    }
    const current = this.records.get(callId)!;
    if (current.session === phase) return { snapshot: current, changed: false };
    const next: CallSnapshot = { ...current, session: phase };
    if (phase === 'joined' && next.connectedAt === undefined) next.connectedAt = Date.now();
    return { snapshot: this.commit(next, 'session', 'session'), changed: true };
  }

  async setMuted(callId: string, muted: boolean): Promise<CommandResult> {
    this.systemRequests.push(`CXSetMutedCallAction:${callId}:${muted}`);
    return this.setFlag(callId, 'isMuted', muted);
  }

  async setHeld(callId: string, held: boolean): Promise<CommandResult> {
    this.systemRequests.push(`CXSetHeldCallAction:${callId}:${held}`);
    return this.setFlag(callId, 'isHeld', held);
  }

  async updateDisplay(update: { callId: string; displayName: string; handle?: string }): Promise<CommandResult> {
    const record = this.records.get(update.callId);
    if (!record) return { snapshot: null, changed: false };
    const next = { ...record, displayName: update.displayName, handle: update.handle ?? record.handle };
    return { snapshot: this.commit(next, 'display', 'system'), changed: true };
  }

  getAudioSessionState(): AudioSessionState {
    return { active: false, availableRoutes: [], owner: 'none', revision: 0 };
  }
  async requestAudioRoute(): Promise<AudioSessionState> {
    return this.getAudioSessionState();
  }
  isCaptureBlockedBySystemCall() {
    return false;
  }
  getVoipToken() {
    return null;
  }
  setCallTone() {}
  playCallEndTone() {}
  playCallPeerLeftTone() {}
  playCallFeedback() {}
  isScreenSharingSupported() {
    return false;
  }
  async presentScreenBroadcastPicker() {
    return false;
  }
  async presentAudioRoutePicker() {
    return false;
  }
  isFullScreenIntentAllowed() {
    return true;
  }
  async openFullScreenIntentSettings() {
    return true;
  }
  canPostCallNotifications() {
    return true;
  }
  async openCallNotificationSettings() {
    return true;
  }
  isIgnoringBatteryOptimizations() {
    return true;
  }
  setDiagnosticsEnabled() {}
  isDiagnosticsEnabled() {
    return true;
  }
  getDiagnostics() {
    return [];
  }
}

/** Compile-time proof the fake satisfies the native surface. */
export function asNative(fake: FakeNative): NativeMeetCallKitModule {
  return fake;
}
