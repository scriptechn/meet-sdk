export type CallDirection = 'incoming' | 'outgoing';
export type CallMediaType = 'audio' | 'video';

/**
 * Owned by the operating system, through this module. It says only what the OS
 * has committed to — never whether the application reached backend or media.
 *
 * ```
 * reported ──▶ ringing   (incoming, presented and alerting)       Flow B
 *          └─▶ dialing   (outgoing / scheduled, presented)        Flow A
 *                  │
 *                  ▼
 *              accepted  (the OS committed the answer/start)
 *                  │
 *                  ▼
 *               ended    (terminal, absorbing)
 * ```
 */
export type SystemPhase = 'reported' | 'ringing' | 'dialing' | 'accepted' | 'ended';

/**
 * Owned by the JavaScript session layer. `joined` means backend **and** media
 * are up; it is the only edge that may promote the system call to connected.
 */
export type SessionPhase = 'idle' | 'joining' | 'joined' | 'leaving' | 'left';

/**
 * `failed` is this device failing (media join did not come up, the OS call
 * broke) and the server still has to be told. `remote-failed` is the server
 * telling *us* the call is over, so echoing a hangup back is noise.
 */
export type CallEndReason =
  | 'local-ended'
  | 'declined'
  | 'remote-ended'
  | 'answered-elsewhere'
  | 'unanswered'
  | 'busy'
  | 'failed'
  | 'remote-failed';

/** The tones the call module plays on the call's own audio session. */
export type CallTone = 'hold' | 'ringback';

export type AudioRouteKind = 'earpiece' | 'speaker' | 'bluetooth' | 'wired-headset' | 'streaming' | 'unknown';

export interface CallDescriptor {
  /** Application call identity from push, socket or UI. The only cross-layer key. */
  callId: string;
  /** Shown by CallKit / the Android call notification (e.g. the clinician's name). */
  displayName: string;
  /** System handle. For `handleType: 'generic'` any stable string (e.g. the visit id). */
  handle: string;
  mediaType: CallMediaType;
  /** App-defined serialized routing data. Stored natively, interpreted only by the host. */
  opaqueContext?: string;
}

/** Flow A input: everything but `callId` has a sensible default. */
export interface ScheduledCallDescriptor {
  callId: string;
  displayName?: string;
  handle?: string;
  mediaType?: CallMediaType;
  opaqueContext?: string;
}

/** Presentation-only change for an existing system call. */
export interface CallDisplayUpdate {
  callId: string;
  displayName: string;
  handle?: string;
}

export interface CallSnapshot {
  callId: string;
  direction: CallDirection;
  mediaType: CallMediaType;
  displayName: string;
  handle: string;
  opaqueContext?: string;
  system: SystemPhase;
  session: SessionPhase;
  isMuted: boolean;
  isHeld: boolean;
  /** The transition that produced this snapshot. Monotonic process-wide. */
  seq: number;
  createdAt: number;
  connectedAt?: number;
  endedAt?: number;
  endReason?: CallEndReason;
}

/**
 * Every command returns this. Re-issuing a command is a no-op that reports
 * `changed: false` with the current state; never an error. A command for a call
 * this process has no record of is also a success, with a null snapshot.
 */
export interface CommandResult {
  snapshot: CallSnapshot | null;
  changed: boolean;
}

export type TransitionKind = 'created' | 'system' | 'session' | 'muted' | 'held' | 'display';

export interface CallTransition {
  /** Process-wide monotonic cursor. Delivered in `seq` order, exactly once. */
  seq: number;
  at: number;
  callId: string;
  kind: TransitionKind;
  /** Which layer wrote the change. */
  owner: 'system' | 'session';
  /** Present when this transition moved `system` to `ended`. */
  reason?: CallEndReason;
  snapshot: CallSnapshot;
}

export interface TransitionReplay {
  transitions: CallTransition[];
  /**
   * The requested cursor was already evicted from the bounded native log, so the
   * replay is incomplete. Resynchronise with `getCalls()` instead of continuing.
   */
  truncated: boolean;
  /** The newest `seq` in the registry at the time of the drain. */
  seq: number;
}

export interface AudioRoute {
  id: string;
  kind: AudioRouteKind;
  name: string;
}

export interface AudioSessionState {
  active: boolean;
  /** The call that owns the session: the single call that is joined and not held. */
  callId?: string;
  currentRoute?: AudioRoute;
  availableRoutes: AudioRoute[];
  /** CallKit or Android Telecom is the only owner while a managed call is active. */
  owner: 'none' | 'callkit' | 'telecom';
  /** Increases on every native route change; render the newest, discard older. */
  revision: number;
}

export interface CallKitCapabilities {
  supportsSystemCallUi: boolean;
  supportsPushToken: boolean;
  supportsAudioRouteSelection: boolean;
  supportsHolding: boolean;
  supportsMute: boolean;
}

/** One sanitised diagnostics entry. Never contains payloads, handles, tokens or contact data. */
export interface CallDiagnosticEntry {
  at: number;
  seq: number;
  stage: string;
  owner: string;
  system: SystemPhase;
  session: SessionPhase;
  reason?: string;
}

/** Every user-visible string the native layers render. All optional; neutral English defaults. */
export interface CallKitLabels {
  /** iOS & Android: placeholder title for a push that could not be interpreted, or was cancelled. */
  fallbackDisplayName?: string;
  /** iOS: placeholder handle for that call. Defaults to `fallbackDisplayName`. */
  fallbackHandle?: string;
  earpieceRouteName?: string;
  speakerRouteName?: string;
  incomingCallText?: string;
  incomingVideoCallTitle?: string;
  incomingAudioCallTitle?: string;
  answerLabel?: string;
  declineLabel?: string;
  endLabel?: string;
  callEndedTitle?: string;
  onHoldText?: string;
  inProgressText?: string;
  inProgressMutedText?: string;
}

/**
 * Runtime configuration, persisted natively (UserDefaults / SharedPreferences)
 * so a push that wakes a killed app — before any JavaScript runs — honours it.
 * Everything here can also be set at build time through the config plugin.
 */
export interface CallKitConfiguration extends CallKitLabels {
  /** iOS CallKit handle type. Default `generic`. */
  handleType?: 'generic' | 'phoneNumber' | 'emailAddress';
  includesCallsInRecents?: boolean;
  supportsVideo?: boolean;
  maximumCallGroups?: number;
  /** Seconds an unanswered call rings before ending `unanswered`. Default 45. */
  ringingTimeoutSeconds?: number;
  /** Seconds a cancelled call id stays tombstoned against a late invite. Default 60. */
  cancellationMemorySeconds?: number;
  /** iOS asset-catalog template image for CallKit's in-call button. */
  iconTemplateImageName?: string;
  /** iOS bundled ringtone file name, e.g. `ringtone.caf`. */
  ringtoneSound?: string;
  /** Android: notification accent colour, `#RRGGBB`. */
  accentColor?: string;
  /** Android: drawable resource name for the call notification's small icon. */
  notificationIcon?: string;
  /** Android: incoming-call channel. Android fixes a channel's name at creation — change the id to rename. */
  incomingChannelId?: string;
  incomingChannelName?: string;
  ongoingChannelId?: string;
  ongoingChannelName?: string;
  /** Whether the built-in push-schema adapter parses pushes when no host adapter is configured. Default true. */
  useDefaultPayloadAdapter?: boolean;
}

/** Event map of the native module. */
export interface MeetCallKitEvents {
  /**
   * The single lifecycle channel. Transitions arrive in `seq` order and are
   * never coalesced, deduplicated or reordered. Discard anything whose `seq` is
   * not greater than the last one processed — that is the whole exactly-once
   * rule, and it also covers cold-start replay via `drainTransitions`.
   */
  onCallTransition: (event: CallTransition) => void;
  onAudioSessionChanged: (event: AudioSessionState) => void;
  onVoipTokenChanged: (event: { token: string }) => void;
}

export interface EventSubscription {
  remove(): void;
}
