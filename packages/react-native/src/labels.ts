import type { AudioRouteKind } from '@scriptechn/meet-react-native-callkit';

/**
 * Every user-facing string rendered by `@scriptechn/meet-react-native`.
 *
 * Supply any subset through `labels` (on a theme, on `<MobileMeetThemeProvider>` or on
 * `<MobileMeetingScreen>`) to rebrand or localise the UI. Anything omitted falls back to
 * `DEFAULT_MOBILE_MEET_LABELS`.
 */
export interface MobileMeetLabels {
  // Common
  readonly close: string;
  readonly done: string;
  readonly retry: string;
  readonly you: string;
  readonly pleaseWait: string;

  // Header
  readonly untitledMeeting: string;
  readonly encrypted: string;
  readonly encryptedHint: string;
  readonly onHold: string;
  readonly reconnecting: string;
  readonly connecting: string;
  readonly elapsedTime: (formatted: string) => string;
  readonly recordingBadge: string;
  readonly recordingPendingBadge: string;

  // Stage & tiles
  readonly waitingTitle: string;
  readonly waitingMessage: string;
  readonly screenShareSuffix: string;
  readonly screenShare: string;
  readonly muted: string;
  readonly cameraOff: string;
  readonly swapViews: string;
  readonly switchToGallery: string;
  readonly switchToSpeaker: string;
  readonly pinned: string;
  readonly pinParticipant: (name: string) => string;
  readonly unpinParticipant: (name: string) => string;
  readonly moreParticipants: (count: number) => string;
  readonly networkQuality: (level: 'good' | 'fair' | 'poor' | 'unknown') => string;
  readonly reconnectingBanner: string;
  readonly heldTitle: string;
  readonly heldMessage: string;
  readonly resume: string;

  // Dock
  readonly muteMic: string;
  readonly unmuteMic: string;
  readonly stopCamera: string;
  readonly startCamera: string;
  readonly camera: string;
  readonly moreTools: string;
  readonly endCall: string;
  readonly mediaActionFailed: string;

  // Noise suppression & audio routes
  readonly noiseSuppression: string;
  readonly noiseSuppressionOn: string;
  readonly noiseSuppressionOff: string;
  readonly noiseSuppressionEngine: string;
  readonly toggleNoiseSuppression: string;
  readonly audioSheetTitle: string;
  readonly audioOutput: string;
  readonly voiceClarity: string;
  readonly chooseAudioOutput: string;
  readonly audioRouteKind: (kind: AudioRouteKind) => string;
  readonly moreAudioDevices: string;

  // Panels & tools
  readonly toolsTitle: string;
  readonly audioSettings: string;
  readonly pluginUnavailable: string;

  // Pre-join
  readonly prejoinSubtitle: string;
  readonly prejoinCameraOff: string;
  readonly prejoinCameraPending: string;
  readonly prejoinCameraUnavailable: string;
  readonly join: string;
  readonly cancelJoin: string;
  readonly joining: string;
  readonly joinFailed: string;

  // Lobby
  readonly lobbyTitle: string;
  readonly lobbyMessage: (meetingTitle: string) => string;
  readonly leaveLobby: string;

  // Post-call
  readonly endedTitle: string;
  readonly endedMessage: string;
  readonly endedWithErrorTitle: string;
  readonly connectionLost: string;
  /** Maps a machine-readable end reason to copy. Return `null` to use `endedMessage`. */
  readonly endedReason: (reason: string) => string | null;
  readonly duration: string;
  readonly rejoin: string;

  // Chat
  readonly chatTitle: string;
  readonly chatEncrypted: string;
  readonly chatNotEncrypted: string;
  readonly chatEmptyTitle: string;
  readonly chatEmptyMessage: string;
  readonly chatPlaceholder: string;
  readonly chatReadOnly: string;
  readonly chatSend: string;
  readonly chatAttach: string;
  readonly chatSendFailed: string;
  readonly uploadPreparing: string;
  readonly uploadProgress: (percent: number) => string;
  readonly uploadComplete: string;
  readonly uploadCancelled: string;
  readonly uploadFailed: string;
  readonly cancelUpload: string;
  readonly attachmentOpening: string;
  readonly attachmentOpenFailed: string;
  readonly attachmentInvalidUrl: string;
  readonly attachmentBlockedUrl: (protocol: string) => string;

  // Participants
  readonly participantsTitle: string;
  readonly inCall: (count: number) => string;
  readonly inLobby: (count: number) => string;
  readonly lobbyOneWaiting: (name: string) => string;
  readonly lobbyManyWaiting: (count: number) => string;
  readonly review: string;
  readonly admit: string;
  readonly decline: string;
  readonly speaking: string;
  readonly participantFallbackRole: string;
  /** Maps a host-defined role id (e.g. `doctor`) to a display name. */
  readonly roleName: (role: string) => string;
  readonly lockRoom: string;
  readonly unlockRoom: string;
  readonly endForAll: string;
  readonly moderateMute: string;
  readonly moderateStopVideo: string;
  readonly moderateRemove: string;
  readonly actionFailed: string;

  // Recording
  readonly recordingTitle: string;
  readonly recordingConsentTitle: string;
  readonly recordingConsentMessage: string;
  readonly recordingConsentAccepted: string;
  readonly recordingConsentDeclined: string;
  readonly recordingConsentFailed: string;
  readonly accept: string;
  readonly saving: string;
  readonly recordingActiveNotice: string;
  readonly recordingStatusLabel: string;
  readonly recordingStatus: (status: string) => string;
  readonly recordingAudioOnly: string;
  readonly recordingConsentResponses: string;
  readonly consentDecision: (decision: string) => string;
  readonly startRecording: string;
  readonly stopRecording: string;
  readonly recordingFailed: string;
}

function sentenceCase(value: string): string {
  const words = value.replace(/[_-]+/g, ' ').trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : words;
}

const AUDIO_ROUTE_KIND_LABELS: Readonly<Record<AudioRouteKind, string>> = {
  earpiece: 'Earpiece',
  speaker: 'Speaker',
  bluetooth: 'Bluetooth',
  'wired-headset': 'Wired Headset',
  streaming: 'Streaming',
  unknown: 'Audio Device',
};

const ENDED_REASON_LABELS: Readonly<Record<string, string>> = {
  user_left: 'You left the call.',
  callkit_ended: 'You left the call.',
  room_closed: 'The host ended the call for everyone.',
  moderator_closed: 'The host ended the call for everyone.',
  kicked: 'You were removed from the call.',
  lobby_rejected: 'The host did not admit you to this call.',
};

export const DEFAULT_MOBILE_MEET_LABELS: MobileMeetLabels = Object.freeze<MobileMeetLabels>({
  close: 'Close',
  done: 'Done',
  retry: 'Try again',
  you: 'You',
  pleaseWait: 'Please wait…',

  untitledMeeting: 'Meeting',
  encrypted: 'Encrypted',
  encryptedHint: 'Messages in this call are encrypted',
  onHold: 'On hold',
  reconnecting: 'Reconnecting…',
  connecting: 'Connecting…',
  elapsedTime: (formatted) => `Elapsed time ${formatted}`,
  recordingBadge: 'REC',
  recordingPendingBadge: 'REC?',

  waitingTitle: 'Waiting for others',
  waitingMessage: 'The call starts when someone else joins.',
  screenShareSuffix: 'Screen',
  screenShare: 'Screen share',
  muted: 'Muted',
  cameraOff: 'Camera off',
  swapViews: 'Swap video views',
  switchToGallery: 'Gallery view',
  switchToSpeaker: 'Speaker view',
  pinned: 'Pinned',
  pinParticipant: (name) => `Pin ${name}`,
  unpinParticipant: (name) => `Unpin ${name}`,
  moreParticipants: (count) => `+${count} more`,
  networkQuality: (level) => `Network quality ${level}`,
  reconnectingBanner: 'Connection changed. Reconnecting your audio and video…',
  heldTitle: 'Call on hold',
  heldMessage: 'Your audio and video are paused.',
  resume: 'Resume call',

  muteMic: 'Mute microphone',
  unmuteMic: 'Unmute microphone',
  stopCamera: 'Turn camera off',
  startCamera: 'Turn camera on',
  camera: 'Camera',
  moreTools: 'More tools',
  endCall: 'End call',
  mediaActionFailed: 'That control didn’t respond. Check app permissions and try again.',

  noiseSuppression: 'Noise suppression',
  noiseSuppressionOn: 'Background noise is being removed from your microphone.',
  noiseSuppressionOff: 'Others can hear the sounds around you.',
  noiseSuppressionEngine: 'DeepFilterNet3 AI',
  toggleNoiseSuppression: 'Toggle noise suppression',
  audioSheetTitle: 'Audio',
  audioOutput: 'Audio output',
  voiceClarity: 'Voice clarity',
  chooseAudioOutput: 'Choose audio output',
  audioRouteKind: (kind) => AUDIO_ROUTE_KIND_LABELS[kind] ?? AUDIO_ROUTE_KIND_LABELS.unknown,
  moreAudioDevices: 'More devices…',

  toolsTitle: 'Tools',
  audioSettings: 'Audio and noise suppression',
  pluginUnavailable: 'This tool isn’t available right now',

  prejoinSubtitle: 'Check your camera and sound before you join.',
  prejoinCameraOff: 'Your camera is off',
  prejoinCameraPending: 'Your camera turns on when you join',
  prejoinCameraUnavailable: 'Camera preview unavailable. Check camera permission in Settings.',
  join: 'Join call',
  cancelJoin: 'Not now',
  joining: 'Joining…',
  joinFailed: 'Couldn’t join the call. Check your connection and try again.',

  lobbyTitle: 'Waiting to be let in',
  lobbyMessage: (meetingTitle) => `The host will admit you to ${meetingTitle} shortly.`,
  leaveLobby: 'Leave waiting room',

  endedTitle: 'Call ended',
  endedMessage: 'You left the call.',
  endedWithErrorTitle: 'Call disconnected',
  connectionLost: 'The connection was lost. You can try to rejoin.',
  endedReason: (reason) => ENDED_REASON_LABELS[reason] ?? null,
  duration: 'Duration',
  rejoin: 'Rejoin',

  chatTitle: 'Chat',
  chatEncrypted: 'Messages are encrypted (AES-256-GCM)',
  chatNotEncrypted: 'Messages are sent without message encryption',
  chatEmptyTitle: 'No messages yet',
  chatEmptyMessage: 'Messages and files you share appear here.',
  chatPlaceholder: 'Message',
  chatReadOnly: 'You can read messages but not send them.',
  chatSend: 'Send message',
  chatAttach: 'Attach file',
  chatSendFailed: 'Message not sent. Try again.',
  uploadPreparing: 'Preparing…',
  uploadProgress: (percent) => `Uploading ${percent}%`,
  uploadComplete: 'Uploaded',
  uploadCancelled: 'Cancelled',
  uploadFailed: 'Upload failed. Try again.',
  cancelUpload: 'Cancel',
  attachmentOpening: 'Opening…',
  attachmentOpenFailed: 'Couldn’t open this file. Try again.',
  attachmentInvalidUrl: 'This file’s download link is invalid.',
  attachmentBlockedUrl: (protocol) => `Blocked an unsafe download link (${protocol})`,

  participantsTitle: 'People',
  inCall: (count) => `In call (${count})`,
  inLobby: (count) => `Waiting (${count})`,
  lobbyOneWaiting: (name) => `${name} is waiting to join`,
  lobbyManyWaiting: (count) => `${count} people are waiting to join`,
  review: 'Review',
  admit: 'Admit',
  decline: 'Decline',
  speaking: 'Speaking',
  participantFallbackRole: 'Participant',
  roleName: sentenceCase,
  lockRoom: 'Lock call',
  unlockRoom: 'Unlock call',
  endForAll: 'End for everyone',
  moderateMute: 'Mute',
  moderateStopVideo: 'Stop video',
  moderateRemove: 'Remove',
  actionFailed: 'That didn’t work. Try again.',

  recordingTitle: 'Recording',
  recordingConsentTitle: 'Allow this call to be recorded?',
  recordingConsentMessage:
    'Audio and video will be saved. Recording starts only if everyone accepts.',
  recordingConsentAccepted: 'You accepted. Waiting for the others to respond.',
  recordingConsentDeclined: 'You declined. This call won’t be recorded.',
  recordingConsentFailed: 'Your response wasn’t saved. Try again.',
  accept: 'Accept',
  saving: 'Saving…',
  recordingActiveNotice: 'This call is being recorded',
  recordingStatusLabel: 'Status',
  recordingStatus: (status) => (status === 'idle' ? 'Not recording' : sentenceCase(status)),
  recordingAudioOnly: 'Record audio only',
  recordingConsentResponses: 'Consent responses',
  consentDecision: sentenceCase,
  startRecording: 'Start recording',
  stopRecording: 'Stop recording',
  recordingFailed: 'Recording didn’t start. Try again.',
});

/** Merges partial label overrides over a complete base, ignoring `undefined` entries. */
export function mergeMobileMeetLabels(
  base: MobileMeetLabels,
  overrides?: Partial<MobileMeetLabels>,
): MobileMeetLabels {
  if (!overrides) return base;
  const defined = Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined),
  ) as Partial<MobileMeetLabels>;
  return { ...base, ...defined };
}
