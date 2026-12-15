import type { ReactNode } from 'react';
import {
  View,
  createMobileMeetTheme,
  mobileClinicalLightTheme,
  mobileMeetDarkTheme,
  useMobileMeetTheme,
  type MobileMeetBrandConfig,
  type MobileMeetLabels,
  type MobileMeetTheme,
} from '@scriptechn/meet-react-native';

/**
 * Everything that turns the generic meeting SDK into PulseCare: two themes, a brand and a
 * handful of labels. Nothing here reaches into SDK internals.
 */

export type ThemeMode = 'light' | 'dark';

export const pulseCareThemes: Readonly<Record<ThemeMode, MobileMeetTheme>> = {
  light: mobileClinicalLightTheme,
  dark: createMobileMeetTheme({
    name: 'pulsecare-dark',
    base: mobileMeetDarkTheme,
    tokens: {
      colors: {
        accent: '#35c4b5',
        accentStrong: '#0f766e',
        accentSoft: 'rgba(53, 196, 181, 0.16)',
        accentText: '#86e0d6',
        activeSpeaker: '#35c4b5',
        bubbleMine: '#0f766e',
      },
    },
  }),
};

/** Medical cross, drawn with views so the example needs no SVG dependency. */
export function PulseCareLogo({ size = 26 }: { readonly size?: number }): ReactNode {
  const { colors } = useMobileMeetTheme().tokens;
  const arm = Math.round(size * 0.36);
  const bar = {
    position: 'absolute',
    borderRadius: Math.round(size * 0.12),
    backgroundColor: colors.accent,
  } as const;
  const offset = (size - arm) / 2;
  return (
    <View style={{ width: size, height: size }}>
      <View style={[bar, { top: 0, left: offset, width: arm, height: size }]} />
      <View style={[bar, { top: offset, left: 0, width: size, height: arm }]} />
    </View>
  );
}

export const pulseCareBrand: MobileMeetBrandConfig = {
  name: 'PulseCare Mobile',
  logo: <PulseCareLogo />,
};

const ENDED_REASONS: Readonly<Record<string, string>> = {
  user_left: 'You left the visit.',
  callkit_ended: 'You left the visit.',
  room_closed: 'The doctor ended this visit.',
  moderator_closed: 'The doctor ended this visit.',
  kicked: 'You were removed from this visit.',
  lobby_rejected: 'The care team could not admit you to this visit.',
};

export const pulseCareLabels: Partial<MobileMeetLabels> = {
  join: 'Join visit',
  joinFailed: 'We could not connect you to this visit. Try again.',
  prejoinSubtitle: 'Check how you look and sound before the visit starts.',
  lobbyTitle: 'Virtual waiting room',
  lobbyMessage: () => 'Your care team knows you are here and will let you in shortly.',
  waitingTitle: 'You are in the visit',
  waitingMessage: 'Waiting for the other person to join.',
  participantsTitle: 'In this visit',
  recordingConsentTitle: 'Can we record this visit?',
  recordingConsentMessage: 'Nothing is captured unless everyone accepts.',
  endCall: 'End visit',
  inCall: (count) => `In the room (${count})`,
  lockRoom: 'Lock visit',
  unlockRoom: 'Unlock visit',
  endForAll: 'End for everyone',
  endedTitle: 'Visit complete',
  endedWithErrorTitle: 'Visit disconnected',
  endedMessage: 'Thank you. You can leave this screen whenever you are ready.',
  endedReason: (reason) => ENDED_REASONS[reason] ?? null,
  rejoin: 'Rejoin visit',
  done: 'Back to appointments',
};
