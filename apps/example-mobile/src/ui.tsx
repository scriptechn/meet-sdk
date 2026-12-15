import type { ReactNode } from 'react';
import {
  Pressable,
  Text,
  View,
  createThemedStyles,
  useMobileMeetTheme,
} from '@scriptechn/meet-react-native';
import { vitalReadings, type PatientVitalsSnapshot } from './visits.js';

export type ButtonTone = 'primary' | 'secondary';

/** Full-width button drawn from the same tokens as the meeting screen. */
export function Button({
  label,
  tone = 'primary',
  disabled = false,
  onPress,
  testID,
}: {
  readonly label: string;
  readonly tone?: ButtonTone;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly testID?: string;
}): ReactNode {
  const styles = useStyles();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      style={({ pressed }) => [
        styles.button,
        tone === 'secondary' && styles.buttonSecondary,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.buttonText, tone === 'secondary' && styles.buttonTextSecondary]}>
        {label}
      </Text>
    </Pressable>
  );
}

function initials(name: string): string {
  const words = name.replace(/^(dr|prof|mr|mrs|ms)\.?\s+/i, '').split(/\s+/);
  return [words[0], words.length > 1 ? words[words.length - 1] : '']
    .map((word) => word?.charAt(0) ?? '')
    .join('')
    .toUpperCase();
}

export function PersonAvatar({
  name,
  size,
}: {
  readonly name: string;
  readonly size: number;
}): ReactNode {
  const { colors, typography } = useMobileMeetTheme().tokens;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.accentSoft,
      }}
    >
      <Text
        style={[
          typography.headline,
          {
            color: colors.accentText,
            fontSize: Math.round(size * 0.36),
            lineHeight: Math.round(size * 0.46),
          },
        ]}
      >
        {initials(name)}
      </Text>
    </View>
  );
}

/** Four readings in one row. */
export function VitalsRow({ vitals }: { readonly vitals: PatientVitalsSnapshot }): ReactNode {
  const styles = useStyles();
  return (
    <View style={styles.vitals}>
      {vitalReadings(vitals).map((reading) => (
        <View
          key={reading.key}
          style={styles.vital}
          accessible
          accessibilityLabel={`${reading.label} ${reading.value}`}
        >
          <Text style={styles.vitalValue} numberOfLines={1}>
            {reading.value}
          </Text>
          <Text style={styles.vitalLabel} numberOfLines={1}>
            {reading.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

const useStyles = createThemedStyles(({ colors, radii, typography }) => ({
  button: {
    minHeight: 52,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
    borderRadius: radii.pill,
    backgroundColor: colors.accentStrong,
  },
  buttonSecondary: { backgroundColor: colors.control },
  buttonText: { ...typography.headline, color: colors.onAccent },
  buttonTextSecondary: { color: colors.text },
  pressed: { opacity: 0.85 },
  disabled: { opacity: 0.5 },

  vitals: { flexDirection: 'row', gap: 8 },
  vital: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 10,
    borderRadius: radii.small,
    backgroundColor: colors.surfaceMuted,
  },
  vitalValue: { ...typography.headline, color: colors.text, fontVariant: ['tabular-nums'] },
  vitalLabel: { ...typography.caption, color: colors.textMuted },
}));
