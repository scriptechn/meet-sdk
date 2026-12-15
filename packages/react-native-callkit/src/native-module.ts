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
  CommandResult,
  EventSubscription,
  MeetCallKitEvents,
  SessionPhase,
  TransitionReplay,
} from './types.js';

/** Name the native module registers under (`Name("MeetCallKit")` on both platforms). */
export const NATIVE_MODULE_NAME = 'MeetCallKit';

/**
 * The raw native surface. Typed structurally so the package compiles and tests
 * without `expo` installed, and so tests (or custom transports) can inject a fake.
 *
 * Command contract, which every native command obeys:
 * 1. Keyed by `callId`, idempotent, returns a snapshot.
 * 2. Never throws for "wrong state" — returns `{ snapshot, changed }`.
 * 3. Single-flight per `callId`: call B is never blocked by call A.
 * 4. `end` is total: it succeeds from every phase, including no record at all.
 */
export interface NativeMeetCallKitModule {
  addListener<E extends keyof MeetCallKitEvents>(event: E, listener: MeetCallKitEvents[E]): EventSubscription;

  configure(options: CallKitConfiguration): void;
  getConfiguration(): Record<string, unknown>;
  getAudioEngine(): string;
  getSystemCallUUID(callId: string): string;
  getCapabilities(): CallKitCapabilities;

  getCalls(): CallSnapshot[];
  getCall(callId: string): CallSnapshot | null;
  drainTransitions(sinceSeq: number): TransitionReplay;

  reportIncomingCall(descriptor: CallDescriptor): Promise<CommandResult>;
  startOutgoingCall(descriptor: CallDescriptor): Promise<CommandResult>;
  joinCall(descriptor: CallDescriptor): Promise<CommandResult>;
  end(callId: string, reason: CallEndReason): Promise<CommandResult>;
  endIncomingCall(callId: string, reason: CallEndReason): Promise<CommandResult>;
  setSessionPhase(callId: string, phase: SessionPhase): Promise<CommandResult>;
  setMuted(callId: string, muted: boolean): Promise<CommandResult>;
  setHeld(callId: string, held: boolean): Promise<CommandResult>;
  updateDisplay(update: CallDisplayUpdate): Promise<CommandResult>;

  getAudioSessionState(): AudioSessionState;
  requestAudioRoute(callId: string, routeId: string): Promise<AudioSessionState>;
  isCaptureBlockedBySystemCall(): boolean;
  getVoipToken(): string | null;

  setCallTone(tone: CallTone | null): void;
  playCallEndTone(): void;
  playCallPeerLeftTone(): void;
  playCallFeedback(): void;

  isScreenSharingSupported(): boolean;
  presentScreenBroadcastPicker(): Promise<boolean>;
  presentAudioRoutePicker(): Promise<boolean>;

  isFullScreenIntentAllowed(): boolean;
  openFullScreenIntentSettings(): Promise<boolean>;
  canPostCallNotifications(): boolean;
  openCallNotificationSettings(): Promise<boolean>;
  isIgnoringBatteryOptimizations(): boolean;

  setDiagnosticsEnabled(enabled: boolean): void;
  isDiagnosticsEnabled(): boolean;
  getDiagnostics(callId: string): CallDiagnosticEntry[];
}

interface ExpoGlobal {
  expo?: { modules?: Record<string, unknown> };
}

/**
 * Resolves the native module the way `requireNativeModule` does on Expo SDK 50+
 * (`globalThis.expo.modules`), without importing `expo` — which keeps this
 * package's JS free of a hard runtime dependency and testable under Bun.
 * Returns null on web, in tests, or in a build that did not link the module.
 */
export function resolveNativeModule(name: string = NATIVE_MODULE_NAME): NativeMeetCallKitModule | null {
  const modules = (globalThis as ExpoGlobal).expo?.modules;
  const candidate = modules?.[name];
  return candidate ? (candidate as NativeMeetCallKitModule) : null;
}

export class MeetCallKitUnavailableError extends Error {
  constructor() {
    super(
      `The native module "${NATIVE_MODULE_NAME}" is not linked. Add "@scriptechn/meet-react-native-callkit" to the ` +
        'Expo config plugins and rebuild the native app (expo prebuild / eas build). It is unavailable in Expo Go and on web.',
    );
    this.name = 'MeetCallKitUnavailableError';
  }
}
