import type { ReactNode } from 'react';
import {
  MeetIcon,
  Pressable,
  SafeAreaView,
  Text,
  View,
  createThemedStyles,
  useMobileMeetTheme,
} from '@scriptechn/meet-react-native';
import { PersonAvatar } from './ui.js';

export interface IncomingVisitCallProps {
  readonly callerName: string;
  readonly specialty: string;
  readonly isVideo: boolean;
  readonly onAnswer: () => void;
  readonly onDecline: () => void;
}

/**
 * In-app ringing screen. It accompanies the system call screen while the app is open, and stands
 * in for it in builds without native calling.
 */
export function IncomingVisitCall({
  callerName,
  specialty,
  isVideo,
  onAnswer,
  onDecline,
}: IncomingVisitCallProps): ReactNode {
  const styles = useStyles();
  const { colors } = useMobileMeetTheme().tokens;
  return (
    <SafeAreaView style={styles.screen} testID="telemed-incoming-ring-banner">
      <View style={styles.caller} accessibilityLiveRegion="assertive">
        <PersonAvatar name={callerName} size={112} />
        <Text style={styles.name} accessibilityRole="header">
          {callerName}
        </Text>
        <Text style={styles.detail}>
          {isVideo ? 'Incoming video visit' : 'Incoming audio visit'}
        </Text>
        <Text style={styles.detail}>{specialty}</Text>
      </View>

      <View style={styles.actions}>
        <View style={styles.action}>
          <Pressable
            onPress={onDecline}
            style={({ pressed }) => [styles.disc, styles.decline, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel="Decline"
            testID="telemed-incoming-decline-btn"
          >
            <MeetIcon name="end-call" size={30} color={colors.onDanger} />
          </Pressable>
          <Text style={styles.actionLabel}>Decline</Text>
        </View>
        <View style={styles.action}>
          <Pressable
            onPress={onAnswer}
            style={({ pressed }) => [styles.disc, styles.answer, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel="Answer"
            testID="telemed-incoming-answer-btn"
          >
            <MeetIcon name={isVideo ? 'camera' : 'mic'} size={30} color={colors.onAccent} />
          </Pressable>
          <Text style={styles.actionLabel}>Answer</Text>
        </View>
      </View>
    </SafeAreaView>
  );
}

const useStyles = createThemedStyles(({ colors, typography }) => ({
  screen: { flex: 1, backgroundColor: colors.canvas, justifyContent: 'space-between' },
  caller: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8, padding: 24 },
  name: { ...typography.display, color: colors.text, textAlign: 'center', marginTop: 16 },
  detail: { ...typography.body, color: colors.textMuted, textAlign: 'center' },
  actions: {
    flexDirection: 'row',
    justifyContent: 'space-evenly',
    paddingHorizontal: 24,
    paddingBottom: 56,
  },
  action: { alignItems: 'center', gap: 10 },
  actionLabel: { ...typography.label, color: colors.text },
  disc: {
    width: 76,
    height: 76,
    borderRadius: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  decline: { backgroundColor: colors.danger },
  answer: { backgroundColor: colors.accentStrong },
  pressed: { opacity: 0.85 },
}));
