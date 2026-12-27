import type { CSSProperties, ReactNode } from 'react';

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

/**
 * Every visual decision in `@scriptechn/meet-web`, as plain CSS values.
 * Each token is emitted as a `--meet-*` custom property scoped to the SDK root element.
 */
export interface MeetThemeTokens {
  readonly fontFamily: string;

  /** Meeting canvas behind the tiles. */
  readonly bg: string;
  /** Cards, side panel and popovers. */
  readonly surface: string;
  /** Nested blocks inside a surface (message bubbles, list rows, inputs). */
  readonly surfaceElevated: string;
  readonly surfaceHover: string;
  readonly border: string;
  readonly borderStrong: string;

  readonly text: string;
  readonly textMuted: string;

  /** Brand accent for rings, meters, icons and focus outlines. */
  readonly accent: string;
  /** Accent fill used behind text. Kept dark (or light) enough to be read against `accentContrast`. */
  readonly accentStrong: string;
  readonly accentHover: string;
  /** Text and icons placed on `accentStrong`. */
  readonly accentContrast: string;
  /** Accent used as text on a surface. */
  readonly accentText: string;
  /** Faint accent tint for selected rows and badges. */
  readonly accentSoft: string;

  readonly success: string;
  readonly successSoft: string;
  readonly warning: string;
  readonly warningSoft: string;
  readonly danger: string;
  readonly dangerHover: string;
  readonly dangerContrast: string;
  /** Danger used as text on a surface. */
  readonly dangerText: string;
  readonly dangerSoft: string;

  /** Outline around the active speaker. */
  readonly speakingRing: string;

  /** Frosted header pills and control dock. */
  readonly glass: string;
  readonly glassBorder: string;

  /** Camera-off tile gradient, centre and edge. */
  readonly tileGlow: string;
  readonly tileBg: string;
  /** Scrim behind names and badges drawn on top of video. */
  readonly tileScrim: string;
  readonly tileScrimText: string;

  readonly radiusSm: string;
  readonly radiusMd: string;
  readonly radiusLg: string;
  readonly radiusXl: string;

  readonly shadowSm: string;
  readonly shadow: string;
}

export interface MeetTheme {
  /** Identifier exposed as `data-meet-theme` on the SDK root. */
  readonly name: string;
  /** Drives native form controls and scrollbars through the CSS `color-scheme` property. */
  readonly colorScheme: 'light' | 'dark';
  readonly tokens: MeetThemeTokens;
}

export interface CreateMeetThemeOptions {
  readonly name?: string;
  /** Preset to start from (default: `meetDarkTheme`). */
  readonly base?: MeetTheme;
  readonly colorScheme?: 'light' | 'dark';
  /**
   * Token overrides. Passing only `accent` is enough to rebrand: the hover, contrast,
   * text and tint accents are derived from it unless you set them yourself.
   */
  readonly tokens?: Partial<MeetThemeTokens>;
}

// ---------------------------------------------------------------------------
// Brand
// ---------------------------------------------------------------------------

export interface MeetBrandConfig {
  readonly name?: string;
  /** Any React node: inline SVG, `<img>`, or your own logo component. */
  readonly logo?: ReactNode;
  /** Shows the `poweredBy` label under the pre-join and post-call screens (default: `false`). */
  readonly showPoweredBy?: boolean;
}

// ---------------------------------------------------------------------------
// Colour helpers
// ---------------------------------------------------------------------------

type Rgb = readonly [number, number, number];

function parseHex(value: string): Rgb | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (!match) return null;
  const hex = match[1]!;
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
  return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16)) as unknown as Rgb;
}

function toHex(rgb: Rgb): string {
  return `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`;
}

function mix(a: Rgb, b: Rgb, amount: number): Rgb {
  return [0, 1, 2].map((i) => a[i]! + (b[i]! - a[i]!) * amount) as unknown as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as unknown as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** WCAG contrast ratio between two hex colours, or `null` when either is not hex. */
export function getContrastRatio(a: string, b: string): number | null {
  const rgbA = parseHex(a);
  const rgbB = parseHex(b);
  return rgbA && rgbB ? contrast(rgbA, rgbB) : null;
}

const WHITE: Rgb = [255, 255, 255];
const INK: Rgb = [11, 18, 26];
const AA_TEXT = 4.5;

/** Moves `color` toward `target` until it reads against `against`. */
function shiftUntilReadable(color: Rgb, against: Rgb, target: Rgb): Rgb {
  for (let step = 0; step <= 20; step += 1) {
    const candidate = mix(color, target, step / 20);
    if (contrast(candidate, against) >= AA_TEXT) return candidate;
  }
  return target;
}

type AccentTokens = Pick<
  MeetThemeTokens,
  'accentStrong' | 'accentHover' | 'accentContrast' | 'accentText' | 'accentSoft'
>;

function deriveAccent(
  accent: string,
  colorScheme: 'light' | 'dark',
  surface: string,
): AccentTokens {
  const rgb = parseHex(accent);
  const isDark = colorScheme === 'dark';

  if (!rgb) {
    // oklch(), var(), named colours: let the browser do the mixing
    return {
      accentStrong: accent,
      accentHover: `color-mix(in srgb, ${accent} 86%, black)`,
      accentContrast: '#ffffff',
      accentText: `color-mix(in srgb, ${accent} 70%, ${isDark ? 'white' : 'black'})`,
      accentSoft: `color-mix(in srgb, ${accent} 14%, transparent)`,
    };
  }

  // Mid-tone brand colours get white text and a slightly deeper fill; pale ones get dark text.
  const useWhite = contrast(rgb, WHITE) >= 3;
  const strong = useWhite ? shiftUntilReadable(rgb, WHITE, [0, 0, 0]) : rgb;
  const surfaceRgb = parseHex(surface) ?? (isDark ? INK : WHITE);

  return {
    accentStrong: toHex(strong),
    accentHover: toHex(mix(strong, useWhite ? [0, 0, 0] : WHITE, 0.14)),
    accentContrast: useWhite ? '#ffffff' : toHex(INK),
    accentText: toHex(shiftUntilReadable(rgb, surfaceRgb, isDark ? WHITE : [0, 0, 0])),
    accentSoft: `rgba(${rgb.join(', ')}, ${isDark ? 0.18 : 0.1})`,
  };
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

const FONT_STACK =
  "Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, 'Noto Sans', 'Noto Sans Arabic', sans-serif";

const RADII = {
  radiusSm: '8px',
  radiusMd: '12px',
  radiusLg: '16px',
  radiusXl: '20px',
} as const;

/** Deep slate studio look. This is the default. */
export const meetDarkTheme: MeetTheme = Object.freeze({
  name: 'meet-dark',
  colorScheme: 'dark',
  tokens: Object.freeze({
    fontFamily: FONT_STACK,
    bg: '#0d1117',
    surface: '#161b22',
    surfaceElevated: '#1f262f',
    surfaceHover: '#2a323d',
    border: 'rgba(255, 255, 255, 0.08)',
    borderStrong: 'rgba(255, 255, 255, 0.16)',
    text: '#eef2f6',
    textMuted: '#9aa6b4',
    accent: '#6e6ade',
    accentStrong: '#5b5bd6',
    accentHover: '#4f4fc0',
    accentContrast: '#ffffff',
    accentText: '#b1b0f5',
    accentSoft: 'rgba(110, 106, 222, 0.18)',
    success: '#3fcf9a',
    successSoft: 'rgba(63, 207, 154, 0.14)',
    warning: '#f2b84b',
    warningSoft: 'rgba(242, 184, 75, 0.14)',
    danger: '#d93a41',
    dangerHover: '#c22f36',
    dangerContrast: '#ffffff',
    dangerText: '#ff9a9d',
    dangerSoft: 'rgba(229, 72, 77, 0.2)',
    speakingRing: '#2fc6b1',
    glass: 'rgba(22, 27, 34, 0.74)',
    glassBorder: 'rgba(255, 255, 255, 0.1)',
    tileGlow: '#2b3542',
    tileBg: '#171d25',
    tileScrim: 'rgba(10, 14, 19, 0.62)',
    tileScrimText: '#ffffff',
    ...RADII,
    shadowSm: '0 1px 2px rgba(1, 4, 9, 0.4)',
    shadow: '0 16px 40px -8px rgba(1, 4, 9, 0.56), 0 2px 8px rgba(1, 4, 9, 0.32)',
  }),
} satisfies MeetTheme);

/** Neutral daylight studio. */
export const meetLightTheme: MeetTheme = Object.freeze({
  name: 'meet-light',
  colorScheme: 'light',
  tokens: Object.freeze({
    fontFamily: FONT_STACK,
    bg: '#eef1f5',
    surface: '#ffffff',
    surfaceElevated: '#f4f6f9',
    surfaceHover: '#e8ecf1',
    border: 'rgba(15, 23, 42, 0.1)',
    borderStrong: 'rgba(15, 23, 42, 0.2)',
    text: '#131a24',
    textMuted: '#566274',
    accent: '#5b5bd6',
    accentStrong: '#5151cd',
    accentHover: '#4343b4',
    accentContrast: '#ffffff',
    accentText: '#4747b8',
    accentSoft: 'rgba(91, 91, 214, 0.1)',
    success: '#0f7a55',
    successSoft: 'rgba(15, 122, 85, 0.1)',
    warning: '#8f5a00',
    warningSoft: 'rgba(217, 144, 20, 0.15)',
    danger: '#cf2f37',
    dangerHover: '#b4252d',
    dangerContrast: '#ffffff',
    dangerText: '#b4252d',
    dangerSoft: 'rgba(207, 47, 55, 0.1)',
    speakingRing: '#0fa08c',
    glass: 'rgba(255, 255, 255, 0.8)',
    glassBorder: 'rgba(15, 23, 42, 0.1)',
    tileGlow: '#e3e8ef',
    tileBg: '#cfd7e1',
    tileScrim: 'rgba(19, 26, 36, 0.66)',
    tileScrimText: '#ffffff',
    ...RADII,
    shadowSm: '0 1px 2px rgba(15, 23, 42, 0.08)',
    shadow: '0 16px 36px -12px rgba(15, 23, 42, 0.22), 0 2px 6px rgba(15, 23, 42, 0.06)',
  }),
} satisfies MeetTheme);

/** White and warm-gray surfaces with a teal accent, for calm clinical settings. */
export const clinicalLightTheme: MeetTheme = Object.freeze({
  name: 'clinical-light',
  colorScheme: 'light',
  tokens: Object.freeze({
    ...meetLightTheme.tokens,
    bg: '#f0efed',
    surface: '#ffffff',
    surfaceElevated: '#f7f6f4',
    surfaceHover: '#ecebe8',
    border: 'rgba(41, 37, 36, 0.11)',
    borderStrong: 'rgba(41, 37, 36, 0.22)',
    text: '#1d2423',
    textMuted: '#5c6462',
    accent: '#0d9488',
    accentStrong: '#0b7a70',
    accentHover: '#09665e',
    accentContrast: '#ffffff',
    accentText: '#0b7068',
    accentSoft: 'rgba(13, 148, 136, 0.1)',
    speakingRing: '#0d9488',
    glass: 'rgba(255, 255, 255, 0.84)',
    glassBorder: 'rgba(41, 37, 36, 0.1)',
    tileGlow: '#dfe9e6',
    tileBg: '#c6d4d0',
    tileScrim: 'rgba(22, 32, 31, 0.66)',
    shadowSm: '0 1px 2px rgba(41, 37, 36, 0.08)',
    shadow: '0 16px 36px -12px rgba(41, 37, 36, 0.2), 0 2px 6px rgba(41, 37, 36, 0.06)',
  }),
} satisfies MeetTheme);

/**
 * Builds a theme from a preset plus overrides.
 *
 * ```ts
 * const acme = createMeetTheme({ base: meetLightTheme, name: 'acme', tokens: { accent: '#e11d48' } });
 * ```
 */
export function createMeetTheme(options: CreateMeetThemeOptions = {}): MeetTheme {
  const base = options.base ?? meetDarkTheme;
  const colorScheme = options.colorScheme ?? base.colorScheme;
  const overrides = options.tokens ?? {};
  const surface = overrides.surface ?? base.tokens.surface;

  return {
    name: options.name ?? `${base.name}-custom`,
    colorScheme,
    tokens: {
      ...base.tokens,
      ...(overrides.accent ? deriveAccent(overrides.accent, colorScheme, surface) : {}),
      ...overrides,
    },
  };
}

function tokenToCssVar(token: string): `--meet-${string}` {
  return `--meet-${token.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

/** `{ accentSoft: '…' }` → `{ '--meet-accent-soft': '…' }` */
export function getMeetThemeVars(theme: MeetTheme): Record<`--meet-${string}`, string> {
  const vars: Record<`--meet-${string}`, string> = {};
  for (const [token, value] of Object.entries(theme.tokens)) {
    vars[tokenToCssVar(token)] = value as string;
  }
  return vars;
}

/**
 * Inline style carrying a theme. `<MeetingScreen>` applies it to its own root; use it yourself
 * only to give host UI outside the meeting the same tokens.
 */
export function getMeetThemeStyle(theme: MeetTheme): CSSProperties {
  return { ...getMeetThemeVars(theme), colorScheme: theme.colorScheme } as CSSProperties;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/**
 * Every string the SDK can show. `{placeholders}` are filled in at render time and can be
 * moved freely inside a translation.
 */
export const defaultMeetLabels = {
  // Generic
  meeting: 'Meeting',
  you: 'You',
  nameWithYou: '{name} (You)',
  close: 'Close',
  dismiss: 'Dismiss',
  cancel: 'Cancel',
  retry: 'Retry',
  poweredBy: 'Powered by {brand}',

  // Pre-join
  prejoinTitle: 'Ready to join?',
  prejoinRoomTitle: 'Room: {room}',
  prejoinSubtitle: 'Check your camera and microphone before you go in.',
  join: 'Join Call',
  joining: 'Joining…',
  joinFailed: 'Unable to join meeting',
  joinRoomFull: 'This meeting is full.',
  joinRoomLocked: 'This meeting is locked.',
  encryptionBadge: 'TLS 1.3 + AES-256-GCM',
  encryptionHint: 'Your call is encrypted in transit',
  cameraPreview: 'Camera preview',
  cameraIsOff: 'Your camera is off',
  cameraStarting: 'Starting camera…',
  cameraBlocked: 'Camera blocked. Allow access in your browser, then turn it on again.',
  cameraMissing: 'No camera found. You can still join with audio.',
  microphoneBlocked: 'Microphone blocked. Allow access in your browser, then turn it on again.',
  microphoneMissing: 'No microphone found.',
  microphoneLevel: 'Microphone level',

  // Lobby
  lobbyTitle: 'Waiting in Lobby',
  lobbySubtitle: 'Please wait while the host admits you to {room}.',
  lobbyFallbackRoom: 'the meeting',
  leaveLobby: 'Leave Waiting Room',

  // Header & status
  locked: 'Locked',
  encrypted: 'Encrypted',
  encryptedHint: 'End-to-server AES-256-GCM envelope encryption active',
  callDuration: 'Call duration',
  reconnecting: 'Reconnecting…',
  reconnectingBanner: 'Connection interrupted. Resuming your session automatically…',
  onHold: 'On Hold',
  mediaActionFailed: 'Media device action failed',
  networkOptimizing: 'Optimizing video',
  networkWeak: 'Weak network',
  lowDataMode: 'Low-data mode',
  dataSaver: 'Data Saver (Audio Only)',
  dataSaverHint: 'Pauses remote video to keep voice clear',
  dataSaverBanner: 'Data saver on — remote video paused to keep voice clear',
  resumeVideo: 'Resume video',
  audioOnly: 'Audio only',
  audioOnlyBanner: 'Weak connection — video is paused to keep voices clear',
  networkRtt: 'RTT {rtt} ms',
  networkLoss: 'Loss {loss}%',
  networkLayers: '{layers} video layers',

  // Stage & tiles
  stage: 'Meeting video stage',
  waitingForOthers: 'Waiting for others to join',
  waitingForParticipants: 'Waiting for participants to join…',
  screenOf: "{name}'s Screen",
  screenShare: 'Screen',
  screenStarting: 'Waiting for the shared screen…',
  cameraOff: 'Camera off',
  cameraOffFor: '{name} camera off',
  videoPaused: 'Video paused',
  connectionLost: 'Connection lost',
  microphoneMuted: 'Microphone muted',
  speaking: 'Speaking',
  networkQuality: 'Network quality: {quality}',
  networkGood: 'Good',
  networkFair: 'Fair',
  networkPoor: 'Poor',
  swapViews: 'Swap views',
  hideSelfView: 'Hide self view',
  showSelfView: 'Show self view',
  layoutView: 'Layout view',
  layoutAuto: 'Auto',
  layoutGallery: 'Gallery',
  layoutSpeaker: 'Speaker',
  pinTile: 'Pin',
  unpinTile: 'Unpin',
  pinned: 'Pinned',

  // Controls
  controls: 'Meeting controls',
  mute: 'Mute',
  unmute: 'Unmute',
  startVideo: 'Start Video',
  stopVideo: 'Stop Video',
  shareScreen: 'Share Screen',
  stopShare: 'Stop Share',
  more: 'More',
  leave: 'Leave',
  endForEveryone: 'End for everyone',
  endForEveryoneBody: 'The call ends for all participants.',
  enterFullscreen: 'Full screen',
  exitFullscreen: 'Exit full screen',

  // Devices
  audioDevices: 'Choose microphone and speaker',
  videoDevices: 'Choose camera',
  microphone: 'Microphone',
  camera: 'Camera',
  speaker: 'Speaker',
  systemDefault: 'System Default',
  detectingDevices: 'Detecting devices…',
  noDevices: 'No devices found',
  microphoneNumber: 'Microphone {index}',
  cameraNumber: 'Camera {index}',
  speakerNumber: 'Speaker {index}',
  deviceSwitchFailed: 'Could not switch to that device',
  noiseSuppression: 'Noise suppression',
  noiseSuppressionHint: 'Reduces background noise with on-device AI',
  noiseSuppressionOn: 'Noise suppression on',
  noiseSuppressionOff: 'Noise suppression off',

  // Side panel
  sidePanel: 'Meeting side panel',
  sidePanels: 'Side panels',
  panelName: '{title} panel',
  closePanel: 'Close panel',
  resizePanel: 'Resize side panel',

  // Chat
  chat: 'Chat',
  chatEncrypted: 'Encrypted (AES-256-GCM)',
  chatStandard: 'Standard Transport',
  chatEmpty: 'No messages yet.',
  chatEmptyHint: 'Send a message or drag and drop files here to share securely.',
  chatDropFiles: 'Drop files to upload securely',
  chatPlaceholder: 'Type a message…',
  chatCaptionPlaceholder: 'Add a caption…',
  chatReadOnly: 'Chat is read-only',
  chatMessage: 'Chat message',
  chatSend: 'Send',
  chatAttach: 'Attach file',
  chatUploads: 'Active file uploads',
  chatUploadCancel: 'Cancel',
  chatUploadFailedStatus: 'Failed',
  chatUploadFailed: 'File upload failed',
  chatUploadRefused: "This type or size of file can't be sent.",
  chatUploadForbidden: 'You do not have permission to upload files.',
  chatSendFailed: 'Failed to send message',
  chatDownload: 'Download {file}',
  chatDownloadFailed: 'Failed to generate download link',
  chatReply: 'Reply',
  chatReplyingTo: 'Replying to {name}',
  chatCancelReply: 'Cancel reply',
  chatAttachmentSingle: '1 attachment',
  chatAttachmentMultiple: '{count} attachments',
  chatTypingSingle: '{name} is typing…',
  chatTypingMultiple: '{count} people are typing…',
  chatNewMessages: 'New messages',
  chatRemoveAttachment: 'Remove {file}',
  chatPendingAttachments: 'Pending attachments',
  chatOpenImage: 'View {file} full screen',
  chatZoomIn: 'Zoom in',
  chatZoomOut: 'Zoom out',
  chatImageLoadFailed: 'Preview unavailable',
  chatLoadVideo: 'Play video preview',
  chatLoadAudio: 'Play audio preview',

  // Participants
  participants: 'Participants',
  people: 'People',
  roomLocked: 'Room is locked',
  roomOpen: 'Room is open',
  roomLockedHint: 'New guests wait in lobby',
  roomOpenHint: 'Authorized guests can join directly',
  lock: 'Lock',
  unlock: 'Unlock',
  waitingRoom: 'Waiting Room',
  inCall: 'In Call',
  admit: 'Admit',
  decline: 'Decline',
  moderate: 'Actions for {name}',
  mutePeer: 'Mute',
  stopPeerVideo: 'Stop Video',
  removePeer: 'Remove from call',
  actionFailed: 'Action failed',

  // Recording
  record: 'Record',
  stopRecording: 'Stop recording',
  recordingShort: 'REC',
  recording: 'Recording',
  recordingConsentPending: 'Consent Pending',
  recordingStarting: 'Starting…',
  recordingStopping: 'Stopping…',
  recordingProcessing: 'Processing…',
  recordingOptions: 'Recording options',
  recordingStart: 'Start recording',
  recordingModeVideoAudio: 'Video + Audio',
  recordingModeVideoAudioHint: 'Records full video and audio',
  recordingModeAudioOnly: 'Audio only',
  recordingModeAudioOnlyHint: 'Faster transcript, lower bandwidth',
  consentTitle: 'Recording Consent Required',
  consentBody:
    '{name} requested to record this session. Recording will only start once all participants consent.',
  consentFallbackName: 'The host',
  consentAccept: 'Accept',
  consentAccepting: 'Accepting…',
  consentDecline: 'Decline',
  consentDeclining: 'Declining…',
  consentYouAccepted: 'You accepted. Waiting for others…',
  consentYouDeclined: 'You declined this recording.',
  consentFailed: 'Failed to submit consent',

  // Post-call
  endedTitle: 'Call Ended',
  endedFailedTitle: 'Could not join the call',
  endedLeft: 'You have left the meeting.',
  endedClosed: 'The host ended this meeting for everyone.',
  endedRemoved: 'You were removed from this meeting.',
  endedLobbyRejected: 'The host did not admit you to this meeting.',
  endedConnectionLost: 'The connection was lost and could not be restored.',
  endedReplaced: 'You joined this meeting from another device.',
  duration: 'Duration',
  rejoin: 'Rejoin',

  // Plugin isolation
  pluginUnavailable: 'Plugin unavailable',
  pluginError: 'An unexpected error occurred in this plugin.',
} as const;

export type MeetLabelKey = keyof typeof defaultMeetLabels;
export type MeetLabels = { readonly [K in MeetLabelKey]: string };
export type MeetDirection = 'ltr' | 'rtl';

/** Complete Arabic label pack covering every SDK string with identical `{placeholders}`. */
export const arabicMeetLabels: MeetLabels = Object.freeze({
  // Generic
  meeting: 'الاجتماع',
  you: 'أنت',
  nameWithYou: '{name} (أنت)',
  close: 'إغلاق',
  dismiss: 'تجاهل',
  cancel: 'إلغاء',
  retry: 'إعادة المحاولة',
  poweredBy: 'مشغّل بواسطة {brand}',

  // Pre-join
  prejoinTitle: 'هل أنت مستعد للانضمام؟',
  prejoinRoomTitle: 'الغرفة: {room}',
  prejoinSubtitle: 'تحقق من الكاميرا والميكروفون قبل الانضمام.',
  join: 'انضم إلى المكالمة',
  joining: 'جارٍ الانضمام…',
  joinFailed: 'تعذّر الانضمام إلى الاجتماع',
  joinRoomFull: 'هذا الاجتماع ممتلئ.',
  joinRoomLocked: 'هذا الاجتماع مقفل.',
  encryptionBadge: 'TLS 1.3 + AES-256-GCM',
  encryptionHint: 'مكالمتك مشفّرة أثناء النقل',
  cameraPreview: 'معاينة الكاميرا',
  cameraIsOff: 'الكاميرا متوقفة',
  cameraStarting: 'جارٍ تشغيل الكاميرا…',
  cameraBlocked: 'الكاميرا محظورة. اسمح بالوصول من المتصفح ثم أعد تشغيلها.',
  cameraMissing: 'لم يتم العثور على كاميرا. يمكنك الانضمام بالصوت فقط.',
  microphoneBlocked: 'الميكروفون محظور. اسمح بالوصول من المتصفح ثم أعد تشغيله.',
  microphoneMissing: 'لم يتم العثور على ميكروفون.',
  microphoneLevel: 'مستوى الميكروفون',

  // Lobby
  lobbyTitle: 'في غرفة الانتظار',
  lobbySubtitle: 'يرجى الانتظار حتى يسمح لك المضيف بالدخول إلى {room}.',
  lobbyFallbackRoom: 'الاجتماع',
  leaveLobby: 'مغادرة غرفة الانتظار',

  // Header & status
  locked: 'مقفلة',
  encrypted: 'مشفّرة',
  encryptedHint: 'تشفير AES-256-GCM نشط للرسائل والجلسة',
  callDuration: 'مدة المكالمة',
  reconnecting: 'جارٍ إعادة الاتصال…',
  reconnectingBanner: 'انقطع الاتصال. جارٍ استئناف جلستك تلقائياً…',
  onHold: 'قيد الانتظار',
  mediaActionFailed: 'فشل تنفيذ إجراء جهاز الوسائط',
  networkOptimizing: 'جارٍ تحسين الفيديو',
  networkWeak: 'شبكة ضعيفة',
  lowDataMode: 'وضع توفير البيانات',
  dataSaver: 'توفير البيانات (صوت فقط)',
  dataSaverHint: 'إيقاف فيديو الآخرين للحفاظ على وضوح الصوت',
  dataSaverBanner: 'وضع توفير البيانات مفعّل — تم إيقاف فيديو الآخرين للحفاظ على وضوح الصوت',
  resumeVideo: 'استئناف الفيديو',
  audioOnly: 'صوت فقط',
  audioOnlyBanner: 'الاتصال ضعيف — أوقفنا الفيديو مؤقتاً ليبقى الصوت واضحاً',
  networkRtt: 'زمن الاستجابة {rtt} مللي ثانية',
  networkLoss: 'فقدان الحزم {loss}%',
  networkLayers: '{layers} طبقات فيديو',

  // Stage & tiles
  stage: 'مساحة فيديو الاجتماع',
  waitingForOthers: 'في انتظار انضمام الآخرين',
  waitingForParticipants: 'في انتظار انضمام المشاركين…',
  screenOf: 'شاشة {name}',
  screenShare: 'الشاشة',
  screenStarting: 'في انتظار الشاشة المشتركة…',
  cameraOff: 'الكاميرا متوقفة',
  cameraOffFor: 'كاميرا {name} متوقفة',
  videoPaused: 'الفيديو متوقف مؤقتاً',
  connectionLost: 'انقطع الاتصال',
  microphoneMuted: 'الميكروفون مكتوم',
  speaking: 'يتحدث',
  networkQuality: 'جودة الشبكة: {quality}',
  networkGood: 'جيدة',
  networkFair: 'متوسطة',
  networkPoor: 'ضعيفة',
  swapViews: 'تبديل العرض',
  hideSelfView: 'إخفاء صورتي',
  showSelfView: 'إظهار صورتي',
  layoutView: 'تخطيط العرض',
  layoutAuto: 'تلقائي',
  layoutGallery: 'معرض',
  layoutSpeaker: 'المتحدث',
  pinTile: 'تثبيت',
  unpinTile: 'إلغاء التثبيت',
  pinned: 'مثبّت',

  // Controls
  controls: 'عناصر التحكم بالاجتماع',
  mute: 'كتم الصوت',
  unmute: 'إلغاء الكتم',
  startVideo: 'تشغيل الكاميرا',
  stopVideo: 'إيقاف الكاميرا',
  shareScreen: 'مشاركة الشاشة',
  stopShare: 'إيقاف المشاركة',
  more: 'المزيد',
  leave: 'مغادرة',
  endForEveryone: 'إنهاء المكالمة للجميع',
  endForEveryoneBody: 'ستنتهي المكالمة لجميع المشاركين.',
  enterFullscreen: 'ملء الشاشة',
  exitFullscreen: 'إنهاء ملء الشاشة',

  // Devices
  audioDevices: 'اختيار الميكروفون والسماعة',
  videoDevices: 'اختيار الكاميرا',
  microphone: 'الميكروفون',
  camera: 'الكاميرا',
  speaker: 'السماعة',
  systemDefault: 'الإعداد الافتراضي للنظام',
  detectingDevices: 'جارٍ اكتشاف الأجهزة…',
  noDevices: 'لم يتم العثور على أجهزة',
  microphoneNumber: 'ميكروفون {index}',
  cameraNumber: 'كاميرا {index}',
  speakerNumber: 'سماعة {index}',
  deviceSwitchFailed: 'تعذّر التبديل إلى هذا الجهاز',
  noiseSuppression: 'عزل الضوضاء',
  noiseSuppressionHint: 'يقلّل الضوضاء الخلفية بالذكاء الاصطناعي على الجهاز',
  noiseSuppressionOn: 'عزل الضوضاء مفعّل',
  noiseSuppressionOff: 'عزل الضوضاء متوقف',

  // Side panel
  sidePanel: 'اللوحة الجانبية للاجتماع',
  sidePanels: 'اللوحات الجانبية',
  panelName: 'لوحة {title}',
  closePanel: 'إغلاق اللوحة',
  resizePanel: 'تغيير حجم اللوحة الجانبية',

  // Chat
  chat: 'المحادثة',
  chatEncrypted: 'مشفّرة (AES-256-GCM)',
  chatStandard: 'اتصال قياسي',
  chatEmpty: 'لا توجد رسائل بعد.',
  chatEmptyHint: 'أرسل رسالة أو اسحب الملفات وأفلتها هنا لمشاركتها بأمان.',
  chatDropFiles: 'أفلت الملفات لرفعها بأمان',
  chatPlaceholder: 'اكتب رسالة…',
  chatCaptionPlaceholder: 'أضف تعليقاً…',
  chatReadOnly: 'المحادثة للقراءة فقط',
  chatMessage: 'رسالة المحادثة',
  chatSend: 'إرسال',
  chatAttach: 'إرفاق ملف',
  chatUploads: 'الملفات قيد الرفع',
  chatUploadCancel: 'إلغاء',
  chatUploadFailedStatus: 'فشل الرفع',
  chatUploadFailed: 'فشل رفع الملف',
  chatUploadRefused: 'لا يمكن إرسال ملف بهذا النوع أو الحجم.',
  chatUploadForbidden: 'ليس لديك صلاحية رفع الملفات.',
  chatSendFailed: 'فشل إرسال الرسالة',
  chatDownload: 'تنزيل {file}',
  chatDownloadFailed: 'تعذّر إنشاء رابط التنزيل',
  chatReply: 'رد',
  chatReplyingTo: 'رد على {name}',
  chatCancelReply: 'إلغاء الرد',
  chatAttachmentSingle: 'مرفق واحد',
  chatAttachmentMultiple: '{count} مرفقات',
  chatTypingSingle: '{name} يكتب الآن…',
  chatTypingMultiple: '{count} أشخاص يكتبون الآن…',
  chatNewMessages: 'رسائل جديدة',
  chatRemoveAttachment: 'إزالة {file}',
  chatPendingAttachments: 'المرفقات المحددة',
  chatOpenImage: 'عرض {file} بملء الشاشة',
  chatZoomIn: 'تكبير',
  chatZoomOut: 'تصغير',
  chatImageLoadFailed: 'المعاينة غير متاحة',
  chatLoadVideo: 'تشغيل معاينة الفيديو',
  chatLoadAudio: 'تشغيل معاينة الصوت',

  // Participants
  participants: 'المشاركون',
  people: 'الأشخاص',
  roomLocked: 'الغرفة مقفلة',
  roomOpen: 'الغرفة مفتوحة',
  roomLockedHint: 'ينتظر الضيوف الجدد في غرفة الانتظار',
  roomOpenHint: 'يمكن للضيوف المصرح لهم الانضمام مباشرة',
  lock: 'قفل',
  unlock: 'فتح القفل',
  waitingRoom: 'غرفة الانتظار',
  inCall: 'في المكالمة',
  admit: 'قبول',
  decline: 'رفض',
  moderate: 'إجراءات لـ {name}',
  mutePeer: 'كتم الصوت',
  stopPeerVideo: 'إيقاف الفيديو',
  removePeer: 'إزالة من المكالمة',
  actionFailed: 'فشل الإجراء',

  // Recording
  record: 'تسجيل',
  stopRecording: 'إيقاف التسجيل',
  recordingShort: 'تسجيل',
  recording: 'جارٍ التسجيل',
  recordingConsentPending: 'بانتظار الموافقة',
  recordingStarting: 'جارٍ البدء…',
  recordingStopping: 'جارٍ الإيقاف…',
  recordingProcessing: 'جارٍ المعالجة…',
  recordingOptions: 'خيارات التسجيل',
  recordingStart: 'بدء التسجيل',
  recordingModeVideoAudio: 'فيديو + صوت',
  recordingModeVideoAudioHint: 'تسجيل الفيديو والصوت بالكامل',
  recordingModeAudioOnly: 'صوت فقط',
  recordingModeAudioOnlyHint: 'تفريغ نصي أسرع واستهلاك بيانات أقل',
  consentTitle: 'مطلوب موافقة على التسجيل',
  consentBody:
    'طلب {name} تسجيل هذه الجلسة. لن يبدأ التسجيل إلا بعد موافقة جميع المشاركين.',
  consentFallbackName: 'المضيف',
  consentAccept: 'موافق',
  consentAccepting: 'جارٍ الإرسال…',
  consentDecline: 'رفض',
  consentDeclining: 'جارٍ الإرسال…',
  consentYouAccepted: 'وافقتَ على التسجيل. بانتظار الآخرين…',
  consentYouDeclined: 'رفضتَ هذا التسجيل.',
  consentFailed: 'فشل إرسال الموافقة',

  // Post-call
  endedTitle: 'انتهت المكالمة',
  endedFailedTitle: 'تعذّر الانضمام إلى المكالمة',
  endedLeft: 'لقد غادرت الاجتماع.',
  endedClosed: 'أنهى المضيف هذا الاجتماع للجميع.',
  endedRemoved: 'تمت إزالتك من هذا الاجتماع.',
  endedLobbyRejected: 'لم يقبل المضيف انضمامك إلى هذا الاجتماع.',
  endedConnectionLost: 'انقطع الاتصال وتعذّرت استعادته.',
  endedReplaced: 'لقد انضممت إلى هذا الاجتماع من جهاز آخر.',
  duration: 'المدة',
  rejoin: 'إعادة الانضمام',

  // Plugin isolation
  pluginUnavailable: 'الإضافة غير متاحة',
  pluginError: 'حدث خطأ غير متوقع في هذه الإضافة.',
} satisfies MeetLabels);

/** Fills `{placeholders}`. Unknown placeholders are left in place so typos stay visible. */
export function formatMeetLabel(
  template: string,
  vars: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{(\w+)\}/g, (raw, key: string) =>
    key in vars ? String(vars[key]) : raw,
  );
}
