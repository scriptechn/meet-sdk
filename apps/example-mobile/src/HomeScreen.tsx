import type { ReactNode } from 'react';
import {
  MeetIcon,
  Pressable,
  SafeAreaView,
  ScrollView,
  Text,
  TextInput,
  View,
  createThemedStyles,
  useMobileMeetBrand,
  useMobileMeetTheme,
  useRNPrimitives,
} from '@scriptechn/meet-react-native';
import type { ThemeMode } from './branding.js';
import { Button, PersonAvatar, VitalsRow } from './ui.js';
import type { ScheduledVisitAppointment, VisitRole } from './visits.js';

const ROLES: readonly { readonly id: VisitRole; readonly label: string }[] = [
  { id: 'patient', label: 'Patient' },
  { id: 'doctor', label: 'Doctor' },
];

export interface HomeScreenProps {
  readonly appointment: ScheduledVisitAppointment;
  readonly role: VisitRole;
  readonly onRoleChange: (role: VisitRole) => void;
  readonly themeMode: ThemeMode;
  readonly onToggleTheme: () => void;
  readonly systemCallsAvailable: boolean;
  readonly joining: boolean;
  readonly apiBaseUrl?: string;
  readonly onApiBaseUrlChange?: (next: string) => void;
  readonly visitId?: string;
  readonly onVisitIdChange?: (next: string) => void;
  readonly error?: string | null;
  readonly onJoin: () => void;
  readonly onSimulateIncomingCall: () => void;
}

export function HomeScreen({
  appointment,
  role,
  onRoleChange,
  themeMode,
  onToggleTheme,
  systemCallsAvailable,
  joining,
  apiBaseUrl,
  onApiBaseUrlChange,
  visitId,
  onVisitIdChange,
  error,
  onJoin,
  onSimulateIncomingCall,
}: HomeScreenProps): ReactNode {
  const styles = useStyles();
  const { tokens } = useMobileMeetTheme();
  const brand = useMobileMeetBrand();
  const { Platform, StatusBar } = useRNPrimitives();
  const isDoctor = role === 'doctor';
  const otherPerson = isDoctor ? appointment.patientName : appointment.clinicianName;
  const topInset = Platform?.OS === 'android' ? (StatusBar?.currentHeight ?? 0) : 0;

  return (
    <SafeAreaView style={[styles.screen, { paddingTop: topInset }]} testID="telemed-home-screen">
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.header}>
          {brand.logo}
          <Text style={styles.brandName}>{brand.name}</Text>
          <Pressable
            onPress={onToggleTheme}
            style={({ pressed }) => [styles.themeToggle, pressed && styles.themeTogglePressed]}
            accessibilityRole="button"
            accessibilityLabel={`Switch to ${themeMode === 'light' ? 'dark' : 'light'} theme`}
            hitSlop={6}
            testID="telemed-theme-toggle"
          >
            <Text style={styles.themeToggleText}>{themeMode === 'light' ? 'Dark' : 'Light'}</Text>
          </Pressable>
        </View>

        <Text style={styles.title} accessibilityRole="header">
          Upcoming visits
        </Text>

        <View style={styles.roles} accessibilityRole="tablist" accessibilityLabel="View as">
          {ROLES.map(({ id, label }) => (
            <Pressable
              key={id}
              onPress={() => onRoleChange(id)}
              style={[styles.role, role === id && styles.roleActive]}
              accessibilityRole="tab"
              accessibilityState={{ selected: role === id }}
              accessibilityLabel={label}
              testID={`telemed-role-${id}`}
            >
              <Text style={[styles.roleText, role === id && styles.roleTextActive]}>{label}</Text>
            </Pressable>
          ))}
        </View>

        <View style={styles.card} testID="telemed-appointment-card">
          <View style={styles.time}>
            <MeetIcon name="clock" size={16} color={tokens.colors.accentText} />
            <Text style={styles.timeText}>{appointment.scheduledTimeLabel}</Text>
          </View>

          <View style={styles.person}>
            <PersonAvatar name={otherPerson} size={52} />
            <View style={styles.personCopy}>
              <Text style={styles.personName}>{otherPerson}</Text>
              <Text style={styles.personDetail}>{appointment.specialty}</Text>
            </View>
          </View>

          {appointment.reason && <Text style={styles.reason}>{appointment.reason}</Text>}

          <View style={styles.vitals} testID="telemed-vitals-preview">
            <View style={styles.vitalsHeading}>
              <Text style={styles.sectionLabel}>
                {isDoctor ? 'Latest vitals' : 'Your latest vitals'}
              </Text>
              {appointment.patientVitals.recordedAtLabel && (
                <Text style={styles.sectionDetail}>
                  {appointment.patientVitals.recordedAtLabel}
                </Text>
              )}
            </View>
            <VitalsRow vitals={appointment.patientVitals} />
          </View>

          {error ? (
            <View style={styles.errorBox} testID="telemed-home-error">
              <Text style={styles.errorText}>{error}</Text>
            </View>
          ) : null}

          <Button
            label={joining ? 'Opening visit…' : 'Join visit'}
            disabled={joining}
            onPress={onJoin}
            testID="telemed-join-visit-btn"
          />
        </View>

        {onApiBaseUrlChange && onVisitIdChange ? (
          <View style={styles.connectionCard} testID="telemed-connection-card">
            <Text style={styles.sectionLabel}>Meeting server</Text>
            <View style={styles.inputRow}>
              <Text style={styles.inputLabel}>Visit ID</Text>
              <TextInput
                value={visitId ?? appointment.visitId}
                onChangeText={onVisitIdChange}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="visit-101"
                placeholderTextColor={tokens.colors.textMuted}
                style={styles.input}
                testID="telemed-visit-id-input"
              />
            </View>
            <View style={styles.inputRow}>
              <Text style={styles.inputLabel}>Server URL</Text>
              <TextInput
                value={apiBaseUrl ?? ''}
                onChangeText={onApiBaseUrlChange}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="https://meet.example.com"
                placeholderTextColor={tokens.colors.textMuted}
                style={styles.input}
                testID="telemed-server-url-input"
              />
            </View>
          </View>
        ) : null}

        {!isDoctor && (
          <View style={styles.ring}>
            <Text style={styles.sectionLabel}>Or wait for the call</Text>
            <Text style={styles.ringText}>
              {systemCallsAvailable
                ? `${appointment.clinicianName} can ring you, even when the app is closed.`
                : `${appointment.clinicianName} can ring you. This build has no system calling, so the preview rings inside the app.`}
            </Text>
            <Button
              tone="secondary"
              label="Simulate incoming doctor call"
              disabled={joining}
              onPress={onSimulateIncomingCall}
              testID="telemed-simulate-incoming-btn"
            />
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const useStyles = createThemedStyles(({ colors, radii, typography }) => ({
  screen: { flex: 1, backgroundColor: colors.canvas },
  content: {
    width: '100%',
    maxWidth: 560,
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 32,
    gap: 18,
  },

  header: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 },
  brandName: { ...typography.headline, color: colors.text, flex: 1 },
  themeToggle: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.control,
  },
  themeTogglePressed: { backgroundColor: colors.controlPressed },
  themeToggleText: { ...typography.label, color: colors.controlIcon },

  title: { ...typography.display, color: colors.text },

  roles: {
    flexDirection: 'row',
    padding: 4,
    borderRadius: radii.medium,
    backgroundColor: colors.control,
  },
  role: {
    flex: 1,
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.small,
  },
  roleActive: { backgroundColor: colors.surface },
  roleText: { ...typography.label, color: colors.textMuted },
  roleTextActive: { color: colors.text },

  card: {
    padding: 20,
    gap: 18,
    borderRadius: radii.large,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
  },
  time: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  timeText: { ...typography.label, color: colors.accentText },
  person: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  personCopy: { flex: 1, gap: 2 },
  personName: { ...typography.title, color: colors.text },
  personDetail: { ...typography.body, color: colors.textMuted },
  reason: { ...typography.body, color: colors.text },

  vitals: { gap: 10 },
  vitalsHeading: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
  },
  sectionLabel: { ...typography.label, color: colors.text },
  sectionDetail: { ...typography.footnote, color: colors.textMuted },

  ring: { gap: 10, paddingHorizontal: 4, paddingTop: 6 },
  ringText: { ...typography.body, color: colors.textMuted },

  errorBox: {
    padding: 12,
    borderRadius: radii.small,
    backgroundColor: colors.dangerSoft,
  },
  errorText: { ...typography.footnote, color: colors.dangerText },

  connectionCard: {
    padding: 16,
    gap: 12,
    borderRadius: radii.large,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
  },
  inputRow: { gap: 6 },
  inputLabel: { ...typography.caption, color: colors.textMuted },
  input: {
    minHeight: 42,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radii.small,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.canvas,
    color: colors.text,
    ...typography.body,
  },
}));
