import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { asSdkOperation } from '@scriptechn/meet-client-core';
import type {
  AudioRoute,
  AudioRouteKind,
  AudioSessionState,
  MeetCallKit,
} from '@scriptechn/meet-react-native-callkit';
import { MeetingInternalContext } from '@scriptechn/meet-react-core';
import { MeetIcon, type MeetIconName } from '../icons.js';
import { Pressable, ScrollView, Text, View } from '../rn-primitives.js';
import { DEFAULT_MOBILE_MEET_LABELS } from '../labels.js';
import { createThemedStyles, useMobileMeetTheme, type MobileMeetLabels } from '../theme.js';
import { ActionButton, Notice, SheetFrame, SwitchTrack, useAsyncAction } from '../ui.js';

// Unnamed on purpose: rows without a device name show the localised label for their kind.
export const DEFAULT_FALLBACK_AUDIO_ROUTES: readonly AudioRoute[] = [
  { id: 'speaker', kind: 'speaker', name: '' },
  { id: 'earpiece', kind: 'earpiece', name: '' },
];

const ROUTE_ICONS: Readonly<Record<AudioRouteKind, MeetIconName>> = {
  earpiece: 'earpiece',
  speaker: 'speaker',
  bluetooth: 'bluetooth',
  'wired-headset': 'headset',
  streaming: 'speaker',
  unknown: 'speaker',
};

export function audioRouteIcon(kind: AudioRouteKind | undefined): MeetIconName {
  return (kind && ROUTE_ICONS[kind]) ?? 'speaker';
}

export function formatAudioRouteKind(
  kind: AudioRouteKind,
  labels: MobileMeetLabels = DEFAULT_MOBILE_MEET_LABELS,
): string {
  return labels.audioRouteKind(kind);
}

export function formatAudioRouteLabel(
  route: AudioRoute,
  labels: MobileMeetLabels = DEFAULT_MOBILE_MEET_LABELS,
): string {
  return route.name?.trim() || formatAudioRouteKind(route.kind, labels);
}

export interface AudioRouteSheetProps {
  readonly visible: boolean;
  readonly onClose: () => void;
  /** Optional `@scriptechn/meet-react-native-callkit` instance for native OS audio routing. */
  readonly callKit?: MeetCallKit | null;
  /** Active CallKit callId passed to `callKit.requestAudioRoute(callId, route.id)`. */
  readonly callId?: string | null;
  /** Optional controlled route list (overrides CallKit availableRoutes when provided). */
  readonly routes?: readonly AudioRoute[];
  /** Optional controlled active route id. */
  readonly currentRouteId?: string | null;
  /** Optional callback fired when the user picks an audio route. */
  readonly onSelectRoute?: (route: AudioRoute) => void | Promise<void>;
  /** Controlled DeepFilterNet3 noise suppression state (defaults to MeetingProvider state). */
  readonly noiseSuppressionEnabled?: boolean;
  /** Controlled DeepFilterNet3 toggle handler (defaults to `client.setNoiseSuppression`). */
  readonly onToggleNoiseSuppression?: (nextEnabled: boolean) => void | Promise<void>;
  /** Render inline instead of inside a RN `<Modal>` (useful for embedded sheets & tests). */
  readonly inline?: boolean;
  readonly bottomInset?: number;
  readonly testID?: string;
}

/**
 * Mobile bottom sheet presenting:
 * 1. OS audio output routes (`earpiece`, `speaker`, `bluetooth`, `wired-headset`) sourced from
 *    `@scriptechn/meet-react-native-callkit` (plus iOS native AVRoutePicker fallback).
 * 2. Live **DeepFilterNet3 AI Noise Suppression** toggle synced with `MeetClient`.
 */
export function AudioRouteSheet({
  visible,
  onClose,
  callKit,
  callId,
  routes: controlledRoutes,
  currentRouteId: controlledRouteId,
  onSelectRoute,
  noiseSuppressionEnabled: controlledNoiseSuppression,
  onToggleNoiseSuppression,
  inline = false,
  bottomInset,
  testID = 'audio-route-sheet',
}: AudioRouteSheetProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const meetingCtx = useContext(MeetingInternalContext);
  const client = meetingCtx?.client ?? null;
  const subscribeNoise = useCallback(
    (onStoreChange: () => void) => (client ? client.subscribe(onStoreChange) : () => {}),
    [client],
  );
  const getNoiseSnapshot = useCallback(
    () => (client ? client.getSnapshot().noiseSuppressionEnabled : false),
    [client],
  );
  const storeNoiseEnabled = useSyncExternalStore(
    subscribeNoise,
    getNoiseSnapshot,
    getNoiseSnapshot,
  );
  const [sessionState, setSessionState] = useState<AudioSessionState | null>(() => {
    if (!callKit) return null;
    try {
      return callKit.getAudioSessionState();
    } catch {
      return null;
    }
  });
  const { pending, error, run } = useAsyncAction();

  useEffect(() => {
    if (!callKit) {
      setSessionState(null);
      return;
    }
    try {
      setSessionState(callKit.getAudioSessionState());
    } catch {
      // Ignore read errors
    }
    return callKit.onAudioSessionChanged((next) => {
      setSessionState(next);
    });
  }, [callKit]);

  const effectiveRoutes = useMemo<readonly AudioRoute[]>(() => {
    if (controlledRoutes) {
      return controlledRoutes;
    }
    if (sessionState && sessionState.availableRoutes.length > 0) {
      return sessionState.availableRoutes;
    }
    return DEFAULT_FALLBACK_AUDIO_ROUTES;
  }, [controlledRoutes, sessionState]);

  const activeRouteId =
    controlledRouteId ?? sessionState?.currentRoute?.id ?? effectiveRoutes[0]?.id ?? null;

  const noiseEnabled = controlledNoiseSuppression ?? storeNoiseEnabled;

  const handleSelectRoute = (route: AudioRoute) =>
    run(`route:${route.id}`, labels.mediaActionFailed, async () => {
      if (onSelectRoute) {
        await onSelectRoute(route);
      } else if (callKit && callId) {
        const next = await asSdkOperation(() => callKit.requestAudioRoute(callId, route.id));
        setSessionState(next);
      }
      onClose();
    });

  const handleToggleNoiseSuppression = () =>
    run('noise', labels.mediaActionFailed, async () => {
      const next = !noiseEnabled;
      if (onToggleNoiseSuppression) {
        await onToggleNoiseSuppression(next);
      } else if (meetingCtx) {
        const { setNoiseSuppression } = meetingCtx.pluginContext.commands;
        await asSdkOperation(() => setNoiseSuppression(next));
      }
    });

  const { colors } = tokens;
  // Without CallKit or a host handler, picking a route would do nothing, so don't offer it.
  const canSelectRoute = Boolean(onSelectRoute || (callKit && callId));

  return (
    <SheetFrame
      host={inline ? 'inline' : 'modal'}
      visible={visible}
      onClose={onClose}
      title={labels.audioSheetTitle}
      closeTestID="audio-route-sheet-close"
      testID={testID}
      bottomInset={bottomInset}
    >
      <ScrollView style={styles.scroll} showsVerticalScrollIndicator={false}>
        {error && (
          <View style={styles.error}>
            <Notice tone="danger" testID="audio-route-sheet-error">
              {error}
            </Notice>
          </View>
        )}

        {canSelectRoute && <Text style={styles.sectionLabel}>{labels.audioOutput}</Text>}
        {canSelectRoute && <View style={styles.group} accessibilityRole="radiogroup">
          {effectiveRoutes.map((route, index) => {
            const selected = route.id === activeRouteId;
            const name = formatAudioRouteLabel(route, labels);
            const kind = formatAudioRouteKind(route.kind, labels);
            return (
              <Pressable
                key={route.id}
                onPress={() => {
                  void handleSelectRoute(route);
                }}
                disabled={pending !== null}
                testID={`audio-route-option-${route.id}`}
                accessibilityRole="radio"
                accessibilityLabel={name === kind ? name : `${name}, ${kind}`}
                accessibilityState={{
                  selected,
                  checked: selected,
                  busy: pending === `route:${route.id}`,
                }}
                style={({ pressed }) => [
                  styles.row,
                  index > 0 && styles.rowDivider,
                  pressed && styles.rowPressed,
                ]}
              >
                <MeetIcon
                  name={audioRouteIcon(route.kind)}
                  size={21}
                  color={selected ? colors.accentText : colors.textMuted}
                />
                <View style={styles.rowText}>
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {name}
                  </Text>
                  {name !== kind && <Text style={styles.rowSubtitle}>{kind}</Text>}
                </View>
                <View style={[styles.radio, selected && styles.radioSelected]}>
                  {selected && <View style={styles.radioDot} />}
                </View>
              </Pressable>
            );
          })}
        </View>}

        {callKit && (
          <View style={styles.systemPicker}>
            <ActionButton
              compact
              tone="secondary"
              label={labels.moreAudioDevices}
              onPress={() => {
                void run('picker', labels.mediaActionFailed, () =>
                  asSdkOperation(() => callKit.presentAudioRoutePicker()),
                );
              }}
              testID="audio-route-system-picker"
            />
          </View>
        )}

        <Text style={[styles.sectionLabel, canSelectRoute && styles.sectionSpaced]}>{labels.voiceClarity}</Text>
        <Pressable
          onPress={() => {
            void handleToggleNoiseSuppression();
          }}
          disabled={pending === 'noise'}
          testID="audio-sheet-noise-suppression-toggle"
          accessibilityRole="switch"
          accessibilityLabel={labels.noiseSuppression}
          accessibilityState={{ checked: noiseEnabled, busy: pending === 'noise' }}
          style={[styles.noiseCard, noiseEnabled && styles.noiseCardOn]}
        >
          <View style={[styles.noiseGlyph, noiseEnabled && styles.noiseGlyphOn]}>
            <MeetIcon
              name="waveform"
              size={20}
              color={noiseEnabled ? colors.onAccent : colors.textMuted}
            />
          </View>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>{labels.noiseSuppression}</Text>
            <Text style={styles.rowSubtitle}>
              {noiseEnabled ? labels.noiseSuppressionOn : labels.noiseSuppressionOff}
            </Text>
            <Text style={styles.noiseEngine}>{labels.noiseSuppressionEngine}</Text>
          </View>
          <SwitchTrack on={noiseEnabled} />
        </Pressable>
      </ScrollView>
    </SheetFrame>
  );
}

const useStyles = createThemedStyles(({ colors, radii, typography }) => ({
  scroll: { flexGrow: 0 },
  error: { marginBottom: 14 },
  sectionLabel: { ...typography.label, color: colors.textMuted, marginBottom: 8 },
  sectionSpaced: { marginTop: 22 },

  group: { borderRadius: radii.medium, backgroundColor: colors.surfaceMuted, overflow: 'hidden' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    minHeight: 58,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  rowDivider: { borderTopWidth: 1, borderTopColor: colors.hairline },
  rowPressed: { backgroundColor: colors.surfacePressed },
  rowText: { flex: 1, gap: 1 },
  rowTitle: { ...typography.headline, color: colors.text },
  rowSubtitle: { ...typography.footnote, color: colors.textMuted },

  radio: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: colors.textMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioSelected: { borderColor: colors.accent },
  radioDot: { width: 11, height: 11, borderRadius: 5.5, backgroundColor: colors.accent },

  systemPicker: { flexDirection: 'row', marginTop: 10 },

  noiseCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    padding: 16,
    borderRadius: radii.medium,
    backgroundColor: colors.surfaceMuted,
  },
  noiseCardOn: { backgroundColor: colors.accentSoft },
  noiseGlyph: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfacePressed,
  },
  noiseGlyphOn: { backgroundColor: colors.accentStrong },
  noiseEngine: { ...typography.caption, color: colors.textMuted, marginTop: 4 },
}));
