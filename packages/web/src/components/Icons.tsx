import type { ComponentType, ReactNode } from 'react';

export interface IconProps {
  /** Width and height in px (default: `20`). */
  readonly size?: number;
  readonly className?: string;
  /** Accessible name. Icons are decorative (`aria-hidden`) without it. */
  readonly title?: string;
}

export type IconComponent = ComponentType<IconProps>;

function createIcon(name: string, paths: ReactNode): IconComponent {
  function Icon({ size = 20, className, title }: IconProps): ReactNode {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={['meet-icon', className ?? ''].filter(Boolean).join(' ')}
        data-icon={name}
        role={title ? 'img' : undefined}
        aria-label={title}
        aria-hidden={title ? undefined : true}
        focusable="false"
      >
        {paths}
      </svg>
    );
  }
  Icon.displayName = `Icon(${name})`;
  return Icon;
}

export const MicIcon = createIcon(
  'mic',
  <>
    <rect x="9" y="2.5" width="6" height="11.5" rx="3" />
    <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0" />
    <path d="M12 18v3.5" />
  </>,
);

export const MicOffIcon = createIcon(
  'mic-off',
  <>
    <path d="M9 9v2a3 3 0 0 0 4.6 2.55" />
    <path d="M15 10.5v-5a3 3 0 0 0-5.7-1.3" />
    <path d="M5.5 11.5a6.5 6.5 0 0 0 10.3 5.3" />
    <path d="M18.5 11.5a6.4 6.4 0 0 1-.6 2.7" />
    <path d="M12 18v3.5" />
    <path d="m3 3 18 18" />
  </>,
);

export const VideoIcon = createIcon(
  'video',
  <>
    <rect x="2.5" y="6" width="13" height="12" rx="2.5" />
    <path d="m15.5 10.5 5-3.2a.65.65 0 0 1 1 .55v8.3a.65.65 0 0 1-1 .55l-5-3.2" />
  </>,
);

export const VideoOffIcon = createIcon(
  'video-off',
  <>
    <path d="M10.5 6H13a2.5 2.5 0 0 1 2.5 2.5v2l5-3.2a.65.65 0 0 1 1 .55v8.3" />
    <path d="M15.5 15.5A2.5 2.5 0 0 1 13 18H5a2.5 2.5 0 0 1-2.5-2.5v-7A2.5 2.5 0 0 1 5 6h1" />
    <path d="m3 3 18 18" />
  </>,
);

export const ScreenShareIcon = createIcon(
  'screen-share',
  <>
    <rect x="2.5" y="4" width="19" height="13" rx="2.5" />
    <path d="M8.5 21h7" />
    <path d="M12 13.5v-6" />
    <path d="m9.25 10 2.75-2.75L14.75 10" />
  </>,
);

export const PhoneOffIcon = createIcon(
  'phone-off',
  <path d="M12 9c-2.9 0-5.7.6-8.1 1.8-.9.45-1.4 1.4-1.4 2.4v1.6c0 .8.75 1.4 1.55 1.2l2.9-.7c.6-.15 1-.65 1-1.25v-1.6c1.3-.4 2.65-.6 4.05-.6s2.75.2 4.05.6v1.6c0 .6.4 1.1 1 1.25l2.9.7c.8.2 1.55-.4 1.55-1.2v-1.6c0-1-.5-1.95-1.4-2.4C17.7 9.6 14.9 9 12 9Z" />,
);

export const ChatIcon = createIcon(
  'chat',
  <>
    <path d="M21 11.5a8 8 0 0 1-11.6 7.15L3.5 20.5l1.85-5.4A8 8 0 1 1 21 11.5Z" />
    <path d="M9 10h8M9 13.5h5" />
  </>,
);

export const UsersIcon = createIcon(
  'users',
  <>
    <circle cx="9" cy="8" r="3.75" />
    <path d="M2.5 20c.35-3.6 3-5.75 6.5-5.75s6.15 2.15 6.5 5.75" />
    <path d="M15.75 4.6a3.75 3.75 0 0 1 0 6.8" />
    <path d="M18 14.9c2 .8 3.3 2.6 3.5 5.1" />
  </>,
);

export const RecordIcon = createIcon(
  'record',
  <>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="4" fill="currentColor" stroke="none" />
  </>,
);

export const ShieldLockIcon = createIcon(
  'shield-lock',
  <>
    <path d="M12 2.75 4.5 5.5v5.75c0 4.7 3.1 8.2 7.5 10 4.4-1.8 7.5-5.3 7.5-10V5.5L12 2.75Z" />
    <rect x="9" y="11" width="6" height="4.75" rx="1" />
    <path d="M10.25 11V9.5a1.75 1.75 0 0 1 3.5 0V11" />
  </>,
);

export const LockIcon = createIcon(
  'lock',
  <>
    <rect x="4.5" y="10.5" width="15" height="10.5" rx="2.5" />
    <path d="M8 10.5V7a4 4 0 0 1 8 0v3.5" />
  </>,
);

export const SettingsIcon = createIcon(
  'settings',
  <>
    <path d="M4 7h9M19 7h1M4 17h1M11 17h9" />
    <circle cx="16" cy="7" r="2.75" />
    <circle cx="8" cy="17" r="2.75" />
  </>,
);

export const ChevronDownIcon = createIcon('chevron-down', <path d="m6.5 9.5 5.5 5.5 5.5-5.5" />);
export const ChevronUpIcon = createIcon('chevron-up', <path d="m6.5 14.5 5.5-5.5 5.5 5.5" />);

export const PaperclipIcon = createIcon(
  'paperclip',
  <path d="m20.5 11.2-8.7 8.7a5.4 5.4 0 0 1-7.65-7.65l8.7-8.7a3.6 3.6 0 0 1 5.1 5.1l-8.7 8.65a1.8 1.8 0 0 1-2.55-2.55l8-8" />,
);

export const DownloadIcon = createIcon(
  'download',
  <>
    <path d="M12 3.5V15" />
    <path d="m7.5 10.75 4.5 4.5 4.5-4.5" />
    <path d="M4 20.5h16" />
  </>,
);

export const SendIcon = createIcon('send', <path d="M4.5 12 3.5 4.2 21 12 3.5 19.8 4.5 12Zm0 0H12" />);
export const XIcon = createIcon('x', <path d="m5.5 5.5 13 13M18.5 5.5l-13 13" />);
export const CheckIcon = createIcon('check', <path d="m4.5 12.5 5 5 10-11" />);
export const MinusIcon = createIcon('minus', <path d="M5 12h14" />);

export const AlertTriangleIcon = createIcon(
  'alert-triangle',
  <>
    <path d="M10.4 4.2 2.6 17.7A1.85 1.85 0 0 0 4.2 20.5h15.6a1.85 1.85 0 0 0 1.6-2.8L13.6 4.2a1.85 1.85 0 0 0-3.2 0Z" />
    <path d="M12 9.5v4M12 17h.01" />
  </>,
);

export const SparklesIcon = createIcon(
  'sparkles',
  <>
    <path d="m11 4 1.7 4.6a3 3 0 0 0 1.7 1.7L19 12l-4.6 1.7a3 3 0 0 0-1.7 1.7L11 20l-1.7-4.6a3 3 0 0 0-1.7-1.7L3 12l4.6-1.7a3 3 0 0 0 1.7-1.7L11 4Z" />
    <path d="M19 3v4M17 5h4" />
  </>,
);

export const MaximizeIcon = createIcon(
  'maximize',
  <path d="M8.5 3.5H5A1.5 1.5 0 0 0 3.5 5v3.5M15.5 3.5H19A1.5 1.5 0 0 1 20.5 5v3.5M8.5 20.5H5A1.5 1.5 0 0 1 3.5 19v-3.5M15.5 20.5H19a1.5 1.5 0 0 0 1.5-1.5v-3.5" />,
);

export const MinimizeIcon = createIcon(
  'minimize',
  <path d="M3.5 8.5H7A1.5 1.5 0 0 0 8.5 7V3.5M20.5 8.5H17A1.5 1.5 0 0 1 15.5 7V3.5M3.5 15.5H7A1.5 1.5 0 0 1 8.5 17v3.5M20.5 15.5H17a1.5 1.5 0 0 0-1.5 1.5v3.5" />,
);

export const SwapIcon = createIcon(
  'swap',
  <>
    <path d="M4 8.5h15M15.5 5 19 8.5 15.5 12" />
    <path d="M20 16H5M8.5 12.5 5 16l3.5 3.5" />
  </>,
);

export const Volume2Icon = createIcon(
  'volume-2',
  <>
    <path d="M11.5 5 7 8.75H4a1 1 0 0 0-1 1v4.5a1 1 0 0 0 1 1h3L11.5 19V5Z" />
    <path d="M15.25 9.25a4 4 0 0 1 0 5.5M18.25 6.25a8.25 8.25 0 0 1 0 11.5" />
  </>,
);

export const HandIcon = createIcon(
  'hand',
  <>
    <path d="M8 12.5V5.75a1.6 1.6 0 0 1 3.2 0V11" />
    <path d="M11.2 10.75V4.1a1.6 1.6 0 0 1 3.2 0v6.65" />
    <path d="M14.4 11V5.75a1.6 1.6 0 0 1 3.2 0V14c0 4.4-2.6 7.5-6.6 7.5-3 0-4.6-1.3-6-3.9l-2.2-4.1a1.6 1.6 0 0 1 2.7-1.7L8 14.5" />
  </>,
);

export const MoreVerticalIcon = createIcon(
  'more-vertical',
  <g fill="currentColor" stroke="none">
    <circle cx="12" cy="5" r="1.6" />
    <circle cx="12" cy="12" r="1.6" />
    <circle cx="12" cy="19" r="1.6" />
  </g>,
);

export const FileIcon = createIcon(
  'file',
  <>
    <path d="M13.5 2.75H7A2 2 0 0 0 5 4.75v14.5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.25l-5.5-5.5Z" />
    <path d="M13.5 2.75v5.5H19" />
  </>,
);

export const AudioLinesIcon = createIcon(
  'audio-lines',
  <>
    <path d="M3 10.5v3" />
    <path d="M7.5 7v10" />
    <path d="M12 3.5v17" />
    <path d="M16.5 7.5v9" />
    <path d="M21 10.5v3" />
  </>,
);

export const LayoutGridIcon = createIcon(
  'layout-grid',
  <>
    <rect x="3.25" y="3.25" width="7.25" height="7.25" rx="1.75" />
    <rect x="13.5" y="3.25" width="7.25" height="7.25" rx="1.75" />
    <rect x="3.25" y="13.5" width="7.25" height="7.25" rx="1.75" />
    <rect x="13.5" y="13.5" width="7.25" height="7.25" rx="1.75" />
  </>,
);

export const LayoutSpeakerIcon = createIcon(
  'layout-speaker',
  <>
    <rect x="3" y="4" width="12.5" height="16" rx="2" />
    <rect x="18" y="4" width="3" height="4.25" rx="1" />
    <rect x="18" y="9.88" width="3" height="4.25" rx="1" />
    <rect x="18" y="15.75" width="3" height="4.25" rx="1" />
  </>,
);

export const LayoutAutoIcon = createIcon(
  'layout-auto',
  <>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <rect x="13.25" y="13" width="5.25" height="4.5" rx="1" />
  </>,
);

export const PinIcon = createIcon(
  'pin',
  <>
    <path d="M12 17v4.5" />
    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1v4.76Z" />
  </>,
);

export const PinOffIcon = createIcon(
  'pin-off',
  <>
    <path d="M12 17v4.5" />
    <path d="M15 9.34V6a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" />
    <path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h12" />
    <path d="m3 3 18 18" />
  </>,
);

export const ReplyIcon = createIcon(
  'reply',
  <>
    <path d="M9 17 4 12l5-5" />
    <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
  </>,
);

export const ZoomInIcon = createIcon(
  'zoom-in',
  <>
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.8-3.8" />
    <path d="M11 8v6M8 11h6" />
  </>,
);

export const ZoomOutIcon = createIcon(
  'zoom-out',
  <>
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.8-3.8" />
    <path d="M8 11h6" />
  </>,
);

export const PlayIcon = createIcon(
  'play',
  <path d="M7 5.25 18.5 12 7 18.75V5.25Z" fill="currentColor" stroke="none" />,
);

export const SignalIcon = createIcon(
  'signal',
  <>
    <path d="M4 19v-3" />
    <path d="M9.5 19v-7" />
    <path d="M15 19V8" />
    <path d="M20.5 19V4" />
  </>,
);

/** Names accepted by `toolbar[].icon` and `panels[].icon` when a plugin passes a string. */
export const MEET_ICONS: Readonly<Record<string, IconComponent>> = Object.freeze({
  mic: MicIcon,
  'mic-off': MicOffIcon,
  video: VideoIcon,
  'video-off': VideoOffIcon,
  'screen-share': ScreenShareIcon,
  'phone-off': PhoneOffIcon,
  chat: ChatIcon,
  users: UsersIcon,
  record: RecordIcon,
  'shield-lock': ShieldLockIcon,
  lock: LockIcon,
  settings: SettingsIcon,
  'chevron-down': ChevronDownIcon,
  'chevron-up': ChevronUpIcon,
  paperclip: PaperclipIcon,
  download: DownloadIcon,
  send: SendIcon,
  x: XIcon,
  check: CheckIcon,
  minus: MinusIcon,
  'alert-triangle': AlertTriangleIcon,
  sparkles: SparklesIcon,
  maximize: MaximizeIcon,
  minimize: MinimizeIcon,
  swap: SwapIcon,
  'volume-2': Volume2Icon,
  hand: HandIcon,
  'more-vertical': MoreVerticalIcon,
  file: FileIcon,
  'audio-lines': AudioLinesIcon,
  'layout-grid': LayoutGridIcon,
  'layout-speaker': LayoutSpeakerIcon,
  'layout-auto': LayoutAutoIcon,
  pin: PinIcon,
  'pin-off': PinOffIcon,
  reply: ReplyIcon,
  'zoom-in': ZoomInIcon,
  'zoom-out': ZoomOutIcon,
  play: PlayIcon,
  signal: SignalIcon,
});
