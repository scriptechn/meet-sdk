import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  MeetClient,
  type JoinMeetingOptions,
  type UploadInput,
} from '@scriptechn/meet-client-core';
import {
  getMeetCallKit,
  isMeetCallKitAvailable,
  type CallSnapshot,
  type MeetCallKit,
} from '@scriptechn/meet-react-native-callkit';
import {
  MeetingProvider,
  MobileMeetingScreen,
  Pressable,
  SafeAreaView,
  ScrollView,
  Text,
  View,
  createDefaultMobilePlugins,
  createNitroWebRTCMediaAdapter,
  createStyleSheet,
  loadOptionalModule,
  openExternalUrl,
  type MeetingPlugin,
} from '@scriptechn/meet-react-native';
import {
  createEPrescriptionMobilePlugin,
  createPatientVitalsBadgePlugin,
  createTelemedConsentController,
  createTelemedConsentGuardPlugin,
  type PatientVitalsSnapshot,
} from './plugins/telemed-mobile-plugins.js';

// ============================================================================
// Expo Document Picker -> S3 Presigned PUT Upload Bridge
// ============================================================================

interface ExpoDocumentPickerAsset {
  readonly uri: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly size?: number;
}

interface ExpoDocumentPickerModule {
  getDocumentAsync(options?: {
    type?: string | readonly string[];
    multiple?: boolean;
    copyToCacheDirectory?: boolean;
  }): Promise<{
    readonly canceled: boolean;
    readonly assets?: readonly ExpoDocumentPickerAsset[];
  }>;
}

/**
 * `expo-document-picker` ready S3 attachment picker hook for `createMobileChatPlugin`.
 *
 * In a real Expo / RN 0.88+ app, install `expo-document-picker` and this helper will
 * open the native iOS Files / Android Storage Access Framework sheet, convert the
 * selected medical PDF/image into an `UploadInput`, and stream it directly to S3 via
 * presigned PUT with live progress & cancel support.
 */
export function createExpoDocumentPickerHandler(
  pickerOverride?: ExpoDocumentPickerModule,
): () => Promise<readonly UploadInput[] | null> {
  return async () => {
    const picker =
      pickerOverride ??
      loadOptionalModule<ExpoDocumentPickerModule>('expo-document-picker');

    if (!picker?.getDocumentAsync) {
      return null;
    }

    const result = await picker.getDocumentAsync({
      type: ['application/pdf', 'image/*', 'text/plain'],
      multiple: false,
      copyToCacheDirectory: true,
    });

    if (result.canceled || !result.assets || result.assets.length === 0) {
      return null;
    }

    const uploads: UploadInput[] = [];
    for (const asset of result.assets) {
      const response = await fetch(asset.uri);
      const blob = await response.blob();
      uploads.push({
        name: asset.name,
        type: asset.mimeType ?? blob.type ?? 'application/octet-stream',
        size: asset.size ?? blob.size,
        data: blob,
      });
    }

    return uploads;
  };
}

// ============================================================================
// Telemedicine Appointment Configuration & Incoming Call Routing
// ============================================================================

export interface ScheduledVisitAppointment {
  readonly visitId: string;
  readonly roomId: string;
  readonly token: string;
  readonly clinicianName: string;
  readonly patientName: string;
  readonly specialty: string;
  readonly scheduledTimeLabel: string;
  readonly patientVitals: PatientVitalsSnapshot;
}

export interface TelemedAppProps {
  /** Signaling WebSocket endpoint (e.g. `wss://meet.yourclinic.com/ws`). */
  readonly signalingUrl?: string;
  /** Scheduled visit details fetched from the host telemedicine backend. */
  readonly appointment?: ScheduledVisitAppointment;
  /** Optional injected `MeetCallKit` instance (defaults to native module when linked). */
  readonly callKit?: MeetCallKit | null;
  /** Optional `expo-document-picker` override. */
  readonly documentPicker?: ExpoDocumentPickerModule;
}

const DEMO_APPOINTMENT: ScheduledVisitAppointment = {
  visitId: 'visit-2026-0419',
  roomId: 'room-telemed-0419',
  token: 'demo-signed-visit-jwt',
  clinicianName: 'Dr. Nadia Mansour, MD',
  patientName: 'Layla Hassan',
  specialty: 'Cardiology Follow-up',
  scheduledTimeLabel: 'Today • 14:30',
  patientVitals: {
    heartRateBpm: 72,
    bloodPressure: '118/76',
    spo2Percent: 99,
    temperatureC: 36.7,
    recordedAtLabel: '2m ago',
  },
};

function parseIncomingCallRoom(snapshot: CallSnapshot, fallbackRoomId: string): {
  roomId: string;
  token: string;
} {
  if (snapshot.opaqueContext) {
    try {
      const parsed = JSON.parse(snapshot.opaqueContext) as {
        roomId?: string;
        token?: string;
      };
      if (parsed.roomId && parsed.token) {
        return { roomId: parsed.roomId, token: parsed.token };
      }
    } catch {
      // Fall back to default visit credentials
    }
  }
  return {
    roomId: snapshot.handle || fallbackRoomId,
    token: DEMO_APPOINTMENT.token,
  };
}

/**
 * Full React Native 0.88+ (SwiftPM) Telemedicine Example App.
 *
 * Showcases:
 * - **Flow A — Scheduled Appointment**: "Join Visit" starts a CallKit / Core Telecom
 *   managed call (`startScheduledCall`) with zero PushKit requirement.
 * - **Flow B — Incoming VoIP Call**: Listens to `callKit.onTransition` (including cold-start
 *   lock-screen answer replay) so when the doctor rings the patient, answering transitions
 *   straight into `<MobileMeetingScreen />`.
 * - **DeepFilterNet3 AI Noise Suppression** enabled by default for noisy home & clinic audio.
 * - **Encrypted S3 medical file attachments** wired with `expo-document-picker`.
 * - **Custom Telemedicine Plugins**: Doctor e-Prescription bottom sheet (`keepMounted: true`),
 *   Patient Vitals `tile.badge`, and Pre-Join Telehealth Informed Consent guard.
 */
export function TelemedMobileApp({
  signalingUrl = 'wss://meet.example.clinic/meet-ws',
  appointment = DEMO_APPOINTMENT,
  callKit: injectedCallKit,
  documentPicker,
}: TelemedAppProps): ReactNode {
  const [activeCallId, setActiveCallId] = useState<string | null>(null);
  const [ringingCall, setRingingCall] = useState<CallSnapshot | null>(null);
  const [inMeetingFlow, setInMeetingFlow] = useState(false);
  const [activeJoinOptions, setActiveJoinOptions] = useState<JoinMeetingOptions>({
    roomId: appointment.roomId,
    token: appointment.token,
    audio: true,
    video: true,
  });

  // Resolve CallKit safely when running inside a native RN 0.88+ build (null in pure preview/tests)
  const callKit = useMemo<MeetCallKit | null>(() => {
    if (injectedCallKit !== undefined) {
      return injectedCallKit;
    }
    return isMeetCallKitAvailable() ? getMeetCallKit() : null;
  }, [injectedCallKit]);

  // 1. Nitro WebRTC + DeepFilterNet3 adapter + Headless MeetClient (StrictMode-safe lifecycle!)
  //    Escape hatch: swap `createNitroWebRTCMediaAdapter` to `createFallbackRNWebRTCMediaAdapter()` if blocked on Nitro.
  const [{ mediaAdapter, client }] = useState(() => {
    const adapter = createNitroWebRTCMediaAdapter({
      handlerName: 'Chrome111',
      initialNoiseSuppression: true,
      captureTimeoutMs: 10_000,
    });
    const meetClient = new MeetClient({
      url: signalingUrl,
      mediaAdapter: adapter,
      enableSimulcast: true,
      enableEncryption: true,
    });
    return { mediaAdapter: adapter, client: meetClient };
  });

  // Enable DeepFilterNet3 by default; only tear down on real unmount (not StrictMode double-invoke)
  useEffect(() => {
    let active = true;
    void client.setNoiseSuppression(true);
    return () => {
      active = false;
      queueMicrotask(() => {
        if (!active) {
          void mediaAdapter.dispose();
          void client.destroy();
        }
      });
    };
  }, [client, mediaAdapter]);

  // 3. Shared Pre-Join Informed Consent controller
  const consentController = useMemo(() => createTelemedConsentController(false), []);

  // 4. Built-in mobile plugins + Telemedicine clinical plugins
  const plugins = useMemo<readonly MeetingPlugin[]>(
    () => [
      ...createDefaultMobilePlugins({
        chat: {
          pickFile: createExpoDocumentPickerHandler(documentPicker),
          openUrl: async (url) => {
            await openExternalUrl(url);
          },
        },
        recording: {
          requireConsent: true,
        },
      }),
      createEPrescriptionMobilePlugin(),
      createPatientVitalsBadgePlugin({
        defaultVitals: appointment.patientVitals,
      }),
      createTelemedConsentGuardPlugin(consentController),
    ],
    [appointment.patientVitals, consentController, documentPicker],
  );

  // 5. Flow B — Incoming Call Handler (Doctor Rings Patient via VoIP Push / FCM -> CallKit Answer)
  useEffect(() => {
    if (!callKit) {
      return;
    }

    const handleSnapshot = (snapshot: CallSnapshot) => {
      if (snapshot.direction === 'incoming' && snapshot.system === 'ringing') {
        setRingingCall(snapshot);
        return;
      }

      if (snapshot.direction === 'incoming' && snapshot.system === 'accepted') {
        // Patient answered on iOS CallKit / Android lock screen -> transition straight into call!
        const target = parseIncomingCallRoom(snapshot, appointment.roomId);
        consentController.setConsentAccepted(true);
        setRingingCall(null);
        setActiveCallId(snapshot.callId);
        setActiveJoinOptions({
          roomId: target.roomId,
          token: target.token,
          audio: true,
          video: snapshot.mediaType === 'video',
        });
        setInMeetingFlow(true);
        return;
      }

      if (snapshot.system === 'ended') {
        setRingingCall((prev) => (prev?.callId === snapshot.callId ? null : prev));
        setActiveCallId((prev) => (prev === snapshot.callId ? null : prev));
      }
    };

    // Replay any call answered from a killed app before JS booted
    for (const existing of callKit.getCalls()) {
      handleSnapshot(existing);
    }

    return callKit.onTransition((transition) => {
      handleSnapshot(transition.snapshot);
    });
  }, [callKit, appointment.roomId, consentController]);

  // 6. Flow A — Scheduled Appointment ("Join Visit" button)
  const handleStartScheduledVisit = useCallback(async () => {
    const joinOpts: JoinMeetingOptions = {
      roomId: appointment.roomId,
      token: appointment.token,
      audio: true,
      video: true,
    };
    setActiveJoinOptions(joinOpts);

    if (callKit) {
      await callKit.startScheduledCall({
        callId: appointment.visitId,
        displayName: appointment.clinicianName,
        handle: appointment.roomId,
        mediaType: 'video',
        opaqueContext: JSON.stringify({
          roomId: appointment.roomId,
          token: appointment.token,
        }),
      });
      setActiveCallId(appointment.visitId);
    }

    client.enterPrejoin(appointment.roomId);
    setInMeetingFlow(true);
  }, [appointment, callKit, client]);

  const handleAnswerIncomingInApp = useCallback(async () => {
    if (!ringingCall || !callKit) return;
    await callKit.answerCall(ringingCall.callId);
  }, [ringingCall, callKit]);

  const handleDeclineIncomingInApp = useCallback(async () => {
    if (!ringingCall || !callKit) return;
    await callKit.end(ringingCall.callId, 'declined');
    setRingingCall(null);
  }, [ringingCall, callKit]);

  const handleExitMeeting = useCallback(() => {
    setInMeetingFlow(false);
    setActiveCallId(null);
  }, []);

  // --- Active Meeting Screen (Prejoin -> Lobby -> Connected -> Post-call) ---
  if (inMeetingFlow) {
    return (
      <MeetingProvider
        client={client}
        plugins={plugins}
        metadata={{
          appointmentId: appointment.visitId,
          specialty: appointment.specialty,
          patientVitals: appointment.patientVitals,
        }}
      >
        <MobileMeetingScreen
          title={appointment.specialty}
          joinOptions={activeJoinOptions}
          callKit={
            callKit && activeCallId
              ? {
                  callKit,
                  callId: activeCallId,
                  // For Flow B (already answered on CallKit), autoJoin connects immediately;
                  // for Flow A (scheduled visit), prejoin lets user sign Telehealth Consent first.
                  autoJoin: consentController.isConsentAccepted(),
                  joinOptions: activeJoinOptions,
                }
              : null
          }
          onLeave={handleExitMeeting}
        />
      </MeetingProvider>
    );
  }

  // --- Home / Upcoming Telemedicine Visit Screen ---
  return (
    <SafeAreaView style={styles.homeScreen} testID="telemed-home-screen">
      <ScrollView contentContainerStyle={styles.homeContent}>
        <Text style={styles.brandTag}>SCRIPTECH TELEMED • RN 0.88+ SWIFTPM</Text>
        <Text style={styles.homeTitle}>Your Upcoming Visit</Text>

        {/* Flow B: In-app Incoming Ringing Banner (synced with CallKit / FCM) */}
        {ringingCall && (
          <View style={styles.incomingCard} testID="telemed-incoming-ring-banner">
            <Text style={styles.incomingLabel}>INCOMING TELEMEDICINE CALL</Text>
            <Text style={styles.incomingCaller}>{ringingCall.displayName}</Text>
            <View style={styles.incomingActions}>
              <Pressable
                onPress={() => {
                  void handleAnswerIncomingInApp();
                }}
                style={styles.answerBtn}
                testID="telemed-incoming-answer-btn"
              >
                <Text style={styles.answerBtnText}>Answer Visit</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  void handleDeclineIncomingInApp();
                }}
                style={styles.declineBtn}
                testID="telemed-incoming-decline-btn"
              >
                <Text style={styles.declineBtnText}>Decline</Text>
              </Pressable>
            </View>
          </View>
        )}

        {/* Flow A: Scheduled Appointment Card */}
        <View style={styles.appointmentCard}>
          <Text style={styles.specialtyBadge}>{appointment.specialty}</Text>
          <Text style={styles.clinicianName}>{appointment.clinicianName}</Text>
          <Text style={styles.visitTime}>{appointment.scheduledTimeLabel}</Text>

          <View style={styles.featurePills}>
            <View style={styles.featurePill}>
              <Text style={styles.featurePillText}>Nitro WebRTC • Chrome111 L3T3</Text>
            </View>
            <View style={styles.featurePill}>
              <Text style={styles.featurePillText}>DeepFilterNet3 Noise Suppression: ON</Text>
            </View>
            <View style={styles.featurePill}>
              <Text style={styles.featurePillText}>
                {callKit ? 'CallKit / Core Telecom: Ready' : 'CallKit: Preview Mode'}
              </Text>
            </View>
          </View>

          <Pressable
            onPress={() => {
              void handleStartScheduledVisit();
            }}
            style={styles.joinVisitBtn}
            testID="telemed-join-visit-btn"
          >
            <Text style={styles.joinVisitBtnText}>Join Visit</Text>
          </Pressable>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

export default TelemedMobileApp;

const styles = createStyleSheet({
  homeScreen: {
    flex: 1,
    backgroundColor: '#020617',
  },
  homeContent: {
    padding: 20,
    gap: 16,
  },
  brandTag: {
    color: '#38bdf8',
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1,
  },
  homeTitle: {
    color: '#f8fafc',
    fontSize: 26,
    fontWeight: '800',
  },
  incomingCard: {
    backgroundColor: '#052e16',
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: '#22c55e',
    gap: 10,
  },
  incomingLabel: {
    color: '#86efac',
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  incomingCaller: {
    color: '#ffffff',
    fontSize: 19,
    fontWeight: '700',
  },
  incomingActions: {
    flexDirection: 'row',
    gap: 10,
  },
  answerBtn: {
    flex: 1,
    backgroundColor: '#16a34a',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  answerBtnText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
  },
  declineBtn: {
    flex: 1,
    backgroundColor: '#991b1b',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  declineBtnText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
  },
  appointmentCard: {
    backgroundColor: '#0f172a',
    borderRadius: 18,
    padding: 18,
    borderWidth: 1,
    borderColor: '#1e293b',
    gap: 10,
  },
  specialtyBadge: {
    color: '#7dd3fc',
    fontSize: 12,
    fontWeight: '700',
  },
  clinicianName: {
    color: '#f8fafc',
    fontSize: 20,
    fontWeight: '800',
  },
  visitTime: {
    color: '#94a3b8',
    fontSize: 14,
  },
  featurePills: {
    gap: 6,
    marginVertical: 6,
  },
  featurePill: {
    backgroundColor: '#1e293b',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  featurePillText: {
    color: '#cbd5e1',
    fontSize: 12,
    fontWeight: '600',
  },
  joinVisitBtn: {
    marginTop: 6,
    backgroundColor: '#0284c7',
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  joinVisitBtnText: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '800',
  },
});
