import { createContext, useContext, type ReactNode } from 'react';
import {
  clinicalLightTheme,
  createMeetTheme,
  meetDarkTheme,
  type MeetBrandConfig,
  type MeetFormatters,
  type MeetLabels,
  type MeetTheme,
} from '@scriptechn/meet-web';

/**
 * Everything that turns the generic meeting SDK into PulseCare: two themes, a brand and a handful
 * of labels. Nothing here reaches into SDK internals.
 */

export type ThemeMode = 'light' | 'dark';

const fontFamily =
  "'Avenir Next', 'Segoe UI Variable Text', 'Segoe UI', 'Noto Sans', system-ui, sans-serif";

export const pulseCareThemes: Readonly<Record<ThemeMode, MeetTheme>> = {
  light: createMeetTheme({
    name: 'pulsecare-light',
    base: clinicalLightTheme,
    tokens: { fontFamily },
  }),
  dark: createMeetTheme({
    name: 'pulsecare-dark',
    base: meetDarkTheme,
    // Only the accent is given: hover, contrast, text and tint shades are derived from it
    tokens: {
      fontFamily,
      accent: '#1fa699',
      bg: '#0f1615',
      surface: '#172120',
      surfaceElevated: '#1f2b2a',
      surfaceHover: '#2a3837',
      tileGlow: '#2a3b39',
      tileBg: '#16201f',
      glass: 'rgba(23, 33, 32, 0.76)',
    },
  }),
};

export function PulseCareLogo({ size = 32 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <path
        d="M11 2h10v9h9v10h-9v9H11v-9H2V11h9V2Z"
        fill="var(--meet-accent)"
        stroke="var(--meet-accent)"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <path
        d="M4.5 16.5h6l2.6-6 4.6 11.5 3-5.5h6.8"
        stroke="#fff"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export const pulseCareBrand: MeetBrandConfig = {
  name: 'PulseCare Clinical',
  logo: <PulseCareLogo />,
};

export const pulseCareLabels: Partial<MeetLabels> = {
  meeting: 'Visit',
  join: 'Join Consultation',
  joinFailed: 'We could not connect you to this visit. Try again.',
  prejoinSubtitle: 'Check how you look and sound before the visit starts.',
  lobbyTitle: 'Virtual waiting room',
  lobbySubtitle: 'Your care team knows you are here and will let you in shortly.',
  leaveLobby: 'Leave waiting room',
  waitingForOthers: 'Waiting for the other person to join',
  participants: 'In this visit',
  waitingRoom: 'Waiting room',
  inCall: 'In the room',
  consentTitle: 'Can we record this visit?',
  consentBody: '{name} asked to record. Nothing is captured unless everyone accepts.',
  consentFallbackName: 'Your care team',
  endedTitle: 'Visit complete',
  endedLeft: 'You left the visit.',
  endedClosed: 'The doctor ended this visit.',
  endForEveryoneBody: 'The visit ends for everyone in it.',
  joinRoomFull: 'This visit is full.',
  joinRoomLocked: 'This visit is locked. Ask your care team to unlock it.',
  rejoin: 'Rejoin visit',
};

/** Chat times and sizes the way PulseCare writes them, and why its server refused a file. */
export const pulseCareFormatters: MeetFormatters = {
  time: (timestamp) => {
    const at = new Date(timestamp);
    return `${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`;
  },
  fileSize: (bytes) =>
    bytes < 1_000_000
      ? `${Math.max(1, Math.round(bytes / 1_000))} KB`
      : `${(bytes / 1_000_000).toFixed(1)} MB`,
  uploadError: ({ status }) => {
    if (status === 403) return 'This upload took too long to start. Send the file again.';
    if (status === 413) return 'This file is too large.';
    return undefined;
  },
};

export const pulseCareRoleLabels: Readonly<Record<string, string>> = {
  doctor: 'Doctor',
  patient: 'Patient',
};

export interface ThemeModeValue {
  readonly mode: ThemeMode;
  readonly setMode: (mode: ThemeMode) => void;
}

export const ThemeModeContext = createContext<ThemeModeValue>({
  mode: 'light',
  setMode: () => {},
});

export const useThemeMode = (): ThemeModeValue => useContext(ThemeModeContext);
