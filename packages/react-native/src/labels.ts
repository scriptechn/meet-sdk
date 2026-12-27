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
  readonly cancel: string;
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
  /** Shown over the avatar while incoming video is paused, for example by Data Saver. */
  readonly videoPaused: string;
  /** Shown over the avatar of someone whose connection dropped and may come back. */
  readonly participantAway: string;
  readonly swapViews: string;
  readonly switchToGallery: string;
  readonly switchToSpeaker: string;
  readonly pinned: string;
  readonly pinParticipant: (name: string) => string;
  readonly unpinParticipant: (name: string) => string;
  readonly moreParticipants: (count: number) => string;
  readonly networkQuality: (level: 'good' | 'fair' | 'poor' | 'unknown') => string;
  readonly networkGood: string;
  readonly networkConstrained: string;
  readonly networkPoor: string;
  readonly lowDataMode: string;
  readonly lowDataModeShort: string;
  readonly lowDataModeHint: string;
  readonly lowDataModeBanner: string;
  readonly resumeVideo: string;
  readonly audioOnly: string;
  readonly audioOnlyBanner: string;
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
  readonly leaveCall: string;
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
  /** Shown in the waiting room while the line is down. */
  readonly lobbyReconnecting: string;
  readonly leaveLobby: string;

  // Post-call
  readonly endedTitle: string;
  readonly endedMessage: string;
  readonly endedWithErrorTitle: string;
  readonly connectionLost: string;
  readonly endForAllMessage: string;
  /**
   * Maps why the call ended, or an SDK error code such as `ROOM_FULL`, to copy. Return `null` for
   * the general text.
   */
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
  readonly chatCaptionPlaceholder: string;
  readonly chatReadOnly: string;
  readonly chatSend: string;
  readonly chatAttach: string;
  readonly chatSendFailed: string;
  readonly chatReply: string;
  readonly chatReplyingTo: (name: string) => string;
  readonly chatCancelReply: string;
  readonly chatAttachmentCount: (count: number) => string;
  readonly chatTypingOne: (name: string) => string;
  readonly chatTypingTwo: (first: string, second: string) => string;
  readonly chatTypingMany: (count: number) => string;
  readonly chatRemoveAttachment: (fileName: string) => string;
  readonly chatImageLoading: string;
  readonly chatImagePreview: (fileName: string) => string;
  readonly chatLightboxOpen: string;
  readonly chatLightboxClose: string;
  readonly uploadPreparing: string;
  readonly uploadProgress: (percent: number) => string;
  readonly uploadComplete: string;
  readonly uploadCancelled: string;
  readonly uploadFailed: string;
  /** A file whose type or size the server's upload policy doesn't allow. */
  readonly uploadRefused: string;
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
  readonly recordingModeLabel: string;
  readonly recordingModeVideoAudio: string;
  readonly recordingModeAudioOnly: string;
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
  replaced: 'You joined this call from another device.',
  ROOM_CLOSED: 'This call has ended.',
  ROOM_FULL: 'This call is full.',
  ROOM_LOCKED: 'This call is locked.',
};

export const DEFAULT_MOBILE_MEET_LABELS: MobileMeetLabels = Object.freeze<MobileMeetLabels>({
  close: 'Close',
  cancel: 'Cancel',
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
  videoPaused: 'Video paused',
  participantAway: 'Connection lost',
  swapViews: 'Swap video views',
  switchToGallery: 'Gallery view',
  switchToSpeaker: 'Speaker view',
  pinned: 'Pinned',
  pinParticipant: (name) => `Pin ${name}`,
  unpinParticipant: (name) => `Unpin ${name}`,
  moreParticipants: (count) => `+${count} more`,
  networkQuality: (level) => `Network quality ${level}`,
  networkGood: 'Good connection',
  networkConstrained: 'Weak connection',
  networkPoor: 'Poor connection',
  lowDataMode: 'Data Saver (Audio Only)',
  lowDataModeShort: 'Data Saver',
  lowDataModeHint: 'Pauses incoming video to save bandwidth and keep audio clear.',
  lowDataModeBanner: 'Data Saver is on — audio only',
  resumeVideo: 'Resume video',
  audioOnly: 'Audio only',
  audioOnlyBanner: 'Weak connection. Video is paused to keep voices clear.',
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
  leaveCall: 'Leave call',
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
  lobbyReconnecting: 'Connection lost. Reconnecting…',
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
  chatCaptionPlaceholder: 'Add a caption…',
  chatReadOnly: 'You can read messages but not send them.',
  chatSend: 'Send message',
  chatAttach: 'Attach file',
  chatSendFailed: 'Message not sent. Try again.',
  chatReply: 'Reply',
  chatReplyingTo: (name) => `Replying to ${name}`,
  chatCancelReply: 'Cancel reply',
  chatAttachmentCount: (count) => (count === 1 ? '1 attachment' : `${count} attachments`),
  chatTypingOne: (name) => `${name} is typing…`,
  chatTypingTwo: (first, second) => `${first} and ${second} are typing…`,
  chatTypingMany: (count) => `${count} people are typing…`,
  chatRemoveAttachment: (fileName) => `Remove ${fileName}`,
  chatImageLoading: 'Loading image…',
  chatImagePreview: (fileName) => `View image ${fileName}`,
  chatLightboxOpen: 'Open',
  chatLightboxClose: 'Close image preview',
  uploadPreparing: 'Preparing…',
  uploadProgress: (percent) => `Uploading ${percent}%`,
  uploadComplete: 'Uploaded',
  uploadCancelled: 'Cancelled',
  uploadFailed: 'Upload failed. Try again.',
  uploadRefused: "This type or size of file can't be sent.",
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
  endForAllMessage: 'The call ends for all participants.',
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
  recordingModeLabel: 'Recording mode',
  recordingModeVideoAudio: 'Video + Audio',
  recordingModeAudioOnly: 'Audio only (faster transcript)',
  recordingConsentResponses: 'Consent responses',
  consentDecision: sentenceCase,
  startRecording: 'Start recording',
  stopRecording: 'Stop recording',
  recordingFailed: 'Recording didn’t start. Try again.',
});

const ARABIC_AUDIO_ROUTE_KIND_LABELS: Readonly<Record<AudioRouteKind, string>> = {
  earpiece: 'سماعة الهاتف',
  speaker: 'مكبر الصوت',
  bluetooth: 'بلوتوث',
  'wired-headset': 'سماعة سلكية',
  streaming: 'بث صوتي',
  unknown: 'جهاز صوتي',
};

const ARABIC_TILE_SIGNAL_LABELS: Readonly<Record<'good' | 'fair' | 'poor' | 'unknown', string>> = {
  good: 'جيدة',
  fair: 'متوسطة',
  poor: 'ضعيفة',
  unknown: 'غير معروفة',
};

const ARABIC_ENDED_REASON_LABELS: Readonly<Record<string, string>> = {
  user_left: 'لقد غادرت المكالمة.',
  callkit_ended: 'لقد غادرت المكالمة.',
  room_closed: 'أنهى المضيف المكالمة للجميع.',
  moderator_closed: 'أنهى المضيف المكالمة للجميع.',
  kicked: 'تمت إزالتك من المكالمة.',
  lobby_rejected: 'لم يسمح المضيف بانضمامك إلى هذه المكالمة.',
  replaced: 'لقد انضممت إلى هذه المكالمة من جهاز آخر.',
  ROOM_CLOSED: 'انتهت هذه المكالمة.',
  ROOM_FULL: 'هذه المكالمة ممتلئة.',
  ROOM_LOCKED: 'هذه المكالمة مقفلة.',
};

const ARABIC_ROLE_LABELS: Readonly<Record<string, string>> = {
  doctor: 'طبيب',
  clinician: 'طبيب',
  provider: 'مقدّم رعاية',
  patient: 'مريض',
  nurse: 'ممرض',
  host: 'مضيف',
  moderator: 'مشرف',
  participant: 'مشارك',
  guest: 'ضيف',
  observer: 'مراقب',
};

const ARABIC_RECORDING_STATUS_LABELS: Readonly<Record<string, string>> = {
  idle: 'غير مسجّل',
  starting: 'جارٍ البدء',
  consent_pending: 'بانتظار الموافقة',
  recording: 'جارٍ التسجيل',
  stopping: 'جارٍ الإيقاف',
  failed: 'فشل التسجيل',
};

const ARABIC_CONSENT_DECISION_LABELS: Readonly<Record<string, string>> = {
  accepted: 'موافق',
  declined: 'رافض',
  pending: 'قيد الانتظار',
};

/**
 * Complete Arabic (`ar`) localization pack for `@scriptechn/meet-react-native`.
 *
 * Pair with `rtl: true` in `createMobileMeetTheme` or `<MobileMeetingScreen>` for full
 * right-to-left layout mirroring.
 */
export const arabicMobileMeetLabels: MobileMeetLabels = Object.freeze<MobileMeetLabels>({
  close: 'إغلاق',
  cancel: 'إلغاء',
  done: 'تم',
  retry: 'إعادة المحاولة',
  you: 'أنت',
  pleaseWait: 'يرجى الانتظار…',

  untitledMeeting: 'اجتماع',
  encrypted: 'مشفر',
  encryptedHint: 'الرسائل في هذه المكالمة مشفرة',
  onHold: 'قيد الانتظار',
  reconnecting: 'جارٍ إعادة الاتصال…',
  connecting: 'جارٍ الاتصال…',
  elapsedTime: (formatted) => `الوقت المنقضي ${formatted}`,
  recordingBadge: 'تسجيل',
  recordingPendingBadge: 'تسجيل؟',

  waitingTitle: 'بانتظار الآخرين',
  waitingMessage: 'تبدأ المكالمة عند انضمام شخص آخر.',
  screenShareSuffix: 'الشاشة',
  screenShare: 'مشاركة الشاشة',
  muted: 'مكتوم',
  cameraOff: 'الكاميرا متوقفة',
  videoPaused: 'الفيديو متوقف مؤقتاً',
  participantAway: 'انقطع الاتصال',
  swapViews: 'تبديل عرض الفيديو',
  switchToGallery: 'عرض الشبكة',
  switchToSpeaker: 'عرض المتحدث',
  pinned: 'مثبّت',
  pinParticipant: (name) => `تثبيت ${name}`,
  unpinParticipant: (name) => `إلغاء تثبيت ${name}`,
  moreParticipants: (count) => `+${count} آخرين`,
  networkQuality: (level) => `جودة الشبكة ${ARABIC_TILE_SIGNAL_LABELS[level] ?? 'غير معروفة'}`,
  networkGood: 'اتصال جيد',
  networkConstrained: 'اتصال محدود',
  networkPoor: 'اتصال ضعيف',
  lowDataMode: 'توفير البيانات (صوت فقط)',
  lowDataModeShort: 'توفير البيانات',
  lowDataModeHint: 'يوقف الفيديو الوارد لتوفير البيانات والحفاظ على وضوح الصوت.',
  lowDataModeBanner: 'وضع توفير البيانات مفعّل — صوت فقط',
  resumeVideo: 'استئناف الفيديو',
  audioOnly: 'صوت فقط',
  audioOnlyBanner: 'الاتصال ضعيف. أوقفنا الفيديو مؤقتًا ليبقى الصوت واضحًا.',
  reconnectingBanner: 'تغيّر الاتصال. جارٍ إعادة توصيل الصوت والفيديو…',
  heldTitle: 'المكالمة قيد الانتظار',
  heldMessage: 'تم إيقاف الصوت والفيديو مؤقتًا.',
  resume: 'استئناف المكالمة',

  muteMic: 'كتم الميكروفون',
  unmuteMic: 'إلغاء كتم الميكروفون',
  stopCamera: 'إيقاف الكاميرا',
  startCamera: 'تشغيل الكاميرا',
  camera: 'الكاميرا',
  moreTools: 'المزيد من الأدوات',
  endCall: 'إنهاء المكالمة',
  leaveCall: 'مغادرة المكالمة',
  mediaActionFailed: 'لم يستجب هذا التحكم. تحقّق من أذونات التطبيق وحاول مجددًا.',

  noiseSuppression: 'عزل الضوضاء',
  noiseSuppressionOn: 'تتم إزالة الضوضاء الخلفية من الميكروفون.',
  noiseSuppressionOff: 'يمكن للآخرين سماع الأصوات المحيطة بك.',
  noiseSuppressionEngine: 'DeepFilterNet3 الذكي',
  toggleNoiseSuppression: 'تبديل عزل الضوضاء',
  audioSheetTitle: 'الصوت',
  audioOutput: 'مخرج الصوت',
  voiceClarity: 'وضوح الصوت',
  chooseAudioOutput: 'اختر مخرج الصوت',
  audioRouteKind: (kind) =>
    ARABIC_AUDIO_ROUTE_KIND_LABELS[kind] ?? ARABIC_AUDIO_ROUTE_KIND_LABELS.unknown,
  moreAudioDevices: 'المزيد من الأجهزة…',

  toolsTitle: 'الأدوات',
  audioSettings: 'الصوت وعزل الضوضاء',
  pluginUnavailable: 'هذه الأداة غير متاحة الآن',

  prejoinSubtitle: 'تحقّق من الكاميرا والصوت قبل الانضمام.',
  prejoinCameraOff: 'الكاميرا متوقفة',
  prejoinCameraPending: 'ستعمل الكاميرا عند الانضمام',
  prejoinCameraUnavailable: 'معاينة الكاميرا غير متاحة. تحقّق من إذن الكاميرا في الإعدادات.',
  join: 'انضمام إلى المكالمة',
  cancelJoin: 'ليس الآن',
  joining: 'جارٍ الانضمام…',
  joinFailed: 'تعذّر الانضمام إلى المكالمة. تحقّق من الاتصال وحاول مجددًا.',

  lobbyTitle: 'بانتظار السماح بالدخول',
  lobbyMessage: (meetingTitle) => `سيسمح لك المضيف بالدخول إلى ${meetingTitle} قريبًا.`,
  lobbyReconnecting: 'انقطع الاتصال. جارٍ إعادة الاتصال…',
  leaveLobby: 'مغادرة غرفة الانتظار',

  endedTitle: 'انتهت المكالمة',
  endedMessage: 'لقد غادرت المكالمة.',
  endedWithErrorTitle: 'انقطعت المكالمة',
  connectionLost: 'فُقد الاتصال. يمكنك محاولة إعادة الانضمام.',
  endedReason: (reason) => ARABIC_ENDED_REASON_LABELS[reason] ?? null,
  duration: 'المدة',
  rejoin: 'إعادة الانضمام',

  chatTitle: 'المحادثة',
  chatEncrypted: 'الرسائل مشفرة (AES-256-GCM)',
  chatNotEncrypted: 'تُرسل الرسائل دون تشفير',
  chatEmptyTitle: 'لا توجد رسائل بعد',
  chatEmptyMessage: 'تظهر هنا الرسائل والملفات التي تشاركها.',
  chatPlaceholder: 'رسالة',
  chatCaptionPlaceholder: 'أضف تعليقًا…',
  chatReadOnly: 'يمكنك قراءة الرسائل فقط دون إرسالها.',
  chatSend: 'إرسال الرسالة',
  chatAttach: 'إرفاق ملف',
  chatSendFailed: 'لم تُرسل الرسالة. حاول مجددًا.',
  chatReply: 'رد',
  chatReplyingTo: (name) => `الرد على ${name}`,
  chatCancelReply: 'إلغاء الرد',
  chatAttachmentCount: (count) =>
    count === 1
      ? 'مرفق واحد'
      : count === 2
        ? 'مرفقان'
        : count >= 3 && count <= 10
          ? `${count} مرفقات`
          : `${count} مرفقًا`,
  chatTypingOne: (name) => `${name} يكتب…`,
  chatTypingTwo: (first, second) => `${first} و${second} يكتبان…`,
  chatTypingMany: (count) => `${count} أشخاص يكتبون…`,
  chatRemoveAttachment: (fileName) => `إزالة ${fileName}`,
  chatImageLoading: 'جارٍ تحميل الصورة…',
  chatImagePreview: (fileName) => `عرض الصورة ${fileName}`,
  chatLightboxOpen: 'فتح',
  chatLightboxClose: 'إغلاق معاينة الصورة',
  uploadPreparing: 'جارٍ التحضير…',
  uploadProgress: (percent) => `جارٍ الرفع ${percent}%`,
  uploadComplete: 'تم الرفع',
  uploadCancelled: 'تم الإلغاء',
  uploadFailed: 'فشل الرفع. حاول مجددًا.',
  uploadRefused: 'لا يمكن إرسال ملف بهذا النوع أو الحجم.',
  cancelUpload: 'إلغاء',
  attachmentOpening: 'جارٍ الفتح…',
  attachmentOpenFailed: 'تعذّر فتح هذا الملف. حاول مجددًا.',
  attachmentInvalidUrl: 'رابط تنزيل هذا الملف غير صالح.',
  attachmentBlockedUrl: (protocol) => `تم حظر رابط تنزيل غير آمن (${protocol})`,

  participantsTitle: 'المشاركون',
  inCall: (count) => `في المكالمة (${count})`,
  inLobby: (count) => `في الانتظار (${count})`,
  lobbyOneWaiting: (name) => `${name} بانتظار الانضمام`,
  lobbyManyWaiting: (count) => `${count} أشخاص بانتظار الانضمام`,
  review: 'مراجعة',
  admit: 'قبول',
  decline: 'رفض',
  speaking: 'يتحدث',
  participantFallbackRole: 'مشارك',
  roleName: (role) => ARABIC_ROLE_LABELS[role.trim().toLowerCase()] ?? sentenceCase(role),
  lockRoom: 'قفل المكالمة',
  unlockRoom: 'فتح قفل المكالمة',
  endForAll: 'إنهاء للجميع',
  endForAllMessage: 'ستنتهي المكالمة لجميع المشاركين.',
  moderateMute: 'كتم',
  moderateStopVideo: 'إيقاف الفيديو',
  moderateRemove: 'إزالة',
  actionFailed: 'تعذّر تنفيذ الإجراء. حاول مجددًا.',

  recordingTitle: 'التسجيل',
  recordingConsentTitle: 'هل تسمح بتسجيل هذه المكالمة؟',
  recordingConsentMessage: 'سيتم حفظ الصوت والفيديو. لا يبدأ التسجيل إلا بعد موافقة الجميع.',
  recordingConsentAccepted: 'لقد وافقت. بانتظار رد الآخرين.',
  recordingConsentDeclined: 'لقد رفضت. لن يتم تسجيل هذه المكالمة.',
  recordingConsentFailed: 'لم يتم حفظ ردك. حاول مجددًا.',
  accept: 'موافقة',
  saving: 'جارٍ الحفظ…',
  recordingActiveNotice: 'يتم تسجيل هذه المكالمة الآن',
  recordingStatusLabel: 'الحالة',
  recordingStatus: (status) =>
    ARABIC_RECORDING_STATUS_LABELS[status.trim().toLowerCase()] ?? sentenceCase(status),
  recordingAudioOnly: 'تسجيل الصوت فقط',
  recordingModeLabel: 'وضع التسجيل',
  recordingModeVideoAudio: 'فيديو وصوت',
  recordingModeAudioOnly: 'صوت فقط (تفريغ نصي أسرع)',
  recordingConsentResponses: 'ردود الموافقة',
  consentDecision: (decision) =>
    ARABIC_CONSENT_DECISION_LABELS[decision.trim().toLowerCase()] ?? sentenceCase(decision),
  startRecording: 'بدء التسجيل',
  stopRecording: 'إيقاف التسجيل',
  recordingFailed: 'لم يبدأ التسجيل. حاول مجددًا.',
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
