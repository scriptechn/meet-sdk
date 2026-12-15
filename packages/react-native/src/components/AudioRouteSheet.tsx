import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type {
  AudioRoute,
  AudioRouteKind,
  AudioSessionState,
  MeetCallKit,
} from '@scriptechn/meet-react-native-callkit';
import { MeetingInternalContext } from '@scriptechn/meet-react-core';
import {
  Modal,
  Pressable,
  ScrollView,
  Text,
  View,
  createStyleSheet,
} from '../rn-primitives.js';

export const DEFAULT_FALLBACK_AUDIO_ROUTES: readonly AudioRoute[] = [
  { id: 'speaker', kind: 'speaker', name: 'Speaker' },
  { id: 'earpiece', kind: 'earpiece', name: 'Phone Earpiece' },
];

export function formatAudioRouteKind(kind: AudioRouteKind): string {
  switch (kind) {
    case 'earpiece':
      return 'Earpiece';
    case 'speaker':
      return 'Speaker';
    case 'bluetooth':
      return 'Bluetooth';
    case 'wired-headset':
      return 'Wired Headset';
    case 'streaming':
      return 'Streaming';
    case 'unknown':
      return 'Audio Device';
  }
}

export function formatAudioRouteLabel(route: AudioRoute): string {
  const trimmed = route.name?.trim();
  return trimmed ? trimmed : formatAudioRouteKind(route.kind);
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
  testID = 'audio-route-sheet',
}: AudioRouteSheetProps): ReactNode {
  const meetingCtx = useContext(MeetingInternalContext);
  const [sessionState, setSessionState] = useState<AudioSessionState | null>(() => {
    if (!callKit) return null;
    try {
      return callKit.getAudioSessionState();
    } catch {
      return null;
    }
  });
  const [busyRouteId, setBusyRouteId] = useState<string | null>(null);
  const [busyNoise, setBusyNoise] = useState(false);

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

  const noiseEnabled =
    controlledNoiseSuppression ?? meetingCtx?.state.noiseSuppressionEnabled ?? false;

  if (!visible) {
    return null;
  }

  const handleSelectRoute = async (route: AudioRoute) => {
    setBusyRouteId(route.id);
    try {
      if (onSelectRoute) {
        await onSelectRoute(route);
      } else if (callKit && callId) {
        const next = await callKit.requestAudioRoute(callId, route.id);
        setSessionState(next);
      }
      onClose();
    } finally {
      setBusyRouteId(null);
    }
  };

  const handleToggleNoiseSuppression = async () => {
    const next = !noiseEnabled;
    setBusyNoise(true);
    try {
      if (onToggleNoiseSuppression) {
        await onToggleNoiseSuppression(next);
      } else if (meetingCtx) {
        await meetingCtx.pluginContext.commands.setNoiseSuppression(next);
      }
    } finally {
      setBusyNoise(false);
    }
  };

  const handleOpenSystemPicker = async () => {
    if (!callKit) return;
    await callKit.presentAudioRoutePicker();
  };

  const sheetBody = (
    <View style={styles.backdrop} testID={testID}>
      <Pressable
        style={styles.dismissOverlay}
        onPress={onClose}
        accessibilityLabel="Dismiss audio settings"
      />
      <View style={styles.sheet}>
        <View style={styles.handle} />
        <View style={styles.header}>
          <Text style={styles.title}>Audio & Noise Suppression</Text>
          <Pressable onPress={onClose} style={styles.closeBtn} testID="audio-route-sheet-close">
            <Text style={styles.closeBtnText}>Done</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.scrollArea}>
          {/* DeepFilterNet3 AI Noise Suppression Live Toggle */}
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>VOICE CLARITY</Text>
            <Pressable
              onPress={() => {
                void handleToggleNoiseSuppression();
              }}
              disabled={busyNoise}
              testID="audio-sheet-noise-suppression-toggle"
              accessibilityRole="switch"
              accessibilityState={{ checked: noiseEnabled }}
              style={[styles.noiseCard, noiseEnabled && styles.noiseCardActive]}
            >
              <View style={styles.noiseInfo}>
                <Text style={styles.noiseTitle}>DeepFilterNet3 Noise Suppression</Text>
                <Text style={styles.noiseSubtitle}>
                  Removes home, clinic, and street background noise in real time
                </Text>
              </View>
              <View style={[styles.statusPill, noiseEnabled && styles.statusPillOn]}>
                <Text style={styles.statusPillText}>{noiseEnabled ? 'ON' : 'OFF'}</Text>
              </View>
            </Pressable>
          </View>

          {/* OS Audio Output Routes from CallKit / Core Telecom */}
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>AUDIO OUTPUT</Text>
            {effectiveRoutes.map((route) => {
              const selected = route.id === activeRouteId;
              return (
                <Pressable
                  key={route.id}
                  onPress={() => {
                    void handleSelectRoute(route);
                  }}
                  disabled={busyRouteId !== null}
                  testID={`audio-route-option-${route.id}`}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  style={[styles.routeRow, selected && styles.routeRowSelected]}
                >
                  <View style={styles.routeMeta}>
                    <Text style={styles.routeName}>{formatAudioRouteLabel(route)}</Text>
                    <Text style={styles.routeKind}>{formatAudioRouteKind(route.kind)}</Text>
                  </View>
                  <Text style={styles.routeCheck}>{selected ? 'Active' : ''}</Text>
                </Pressable>
              );
            })}

            {callKit && (
              <Pressable
                onPress={() => {
                  void handleOpenSystemPicker();
                }}
                testID="audio-route-system-picker"
                style={styles.systemPickerBtn}
              >
                <Text style={styles.systemPickerText}>More AirPlay & Bluetooth Devices...</Text>
              </Pressable>
            )}
          </View>
        </ScrollView>
      </View>
    </View>
  );

  if (inline) {
    return sheetBody;
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
      testID={`${testID}-modal`}
    >
      {sheetBody}
    </Modal>
  );
}

const styles = createStyleSheet({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(2, 6, 23, 0.65)',
  },
  dismissOverlay: {
    flex: 1,
  },
  sheet: {
    backgroundColor: '#0f172a',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 28,
    maxHeight: '75%',
    borderTopWidth: 1,
    borderColor: '#1e293b',
  },
  handle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#475569',
    alignSelf: 'center',
    marginBottom: 12,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  title: {
    color: '#f8fafc',
    fontSize: 17,
    fontWeight: '700',
  },
  closeBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#1e293b',
  },
  closeBtnText: {
    color: '#38bdf8',
    fontSize: 13,
    fontWeight: '600',
  },
  scrollArea: {
    flexGrow: 0,
  },
  section: {
    marginBottom: 18,
  },
  sectionLabel: {
    color: '#94a3b8',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    marginBottom: 8,
  },
  noiseCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 14,
    borderRadius: 12,
    backgroundColor: '#1e293b',
    borderWidth: 1,
    borderColor: '#334155',
    gap: 12,
  },
  noiseCardActive: {
    borderColor: '#38bdf8',
    backgroundColor: '#0c2740',
  },
  noiseInfo: {
    flex: 1,
  },
  noiseTitle: {
    color: '#f8fafc',
    fontSize: 14,
    fontWeight: '700',
    marginBottom: 2,
  },
  noiseSubtitle: {
    color: '#94a3b8',
    fontSize: 12,
  },
  statusPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: '#334155',
  },
  statusPillOn: {
    backgroundColor: '#0284c7',
  },
  statusPillText: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '700',
  },
  routeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: '#1e293b',
    marginBottom: 8,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  routeRowSelected: {
    borderColor: '#38bdf8',
    backgroundColor: '#0c2740',
  },
  routeMeta: {
    flex: 1,
  },
  routeName: {
    color: '#f8fafc',
    fontSize: 14,
    fontWeight: '600',
  },
  routeKind: {
    color: '#94a3b8',
    fontSize: 12,
    marginTop: 2,
  },
  routeCheck: {
    color: '#38bdf8',
    fontSize: 12,
    fontWeight: '700',
  },
  systemPickerBtn: {
    marginTop: 4,
    paddingVertical: 12,
    alignItems: 'center',
    borderRadius: 10,
    backgroundColor: '#172033',
    borderWidth: 1,
    borderColor: '#334155',
  },
  systemPickerText: {
    color: '#cbd5e1',
    fontSize: 13,
    fontWeight: '600',
  },
});
