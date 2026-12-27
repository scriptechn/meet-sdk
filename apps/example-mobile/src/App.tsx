import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  MeetClient,
  type JoinMeetingOptions,
} from '@scriptechn/meet-client-core';
import {
  getMeetCallKit,
  isMeetCallKitAvailable,
  type CallSnapshot,
  type MeetCallKit,
} from '@scriptechn/meet-react-native-callkit';
import {
  MobileMeetThemeProvider,
  MobileMeetingScreen,
  createDefaultMobilePlugins,
  createNitroWebRTCMediaAdapter,
  loadOptionalModule,
  type MobileSafeAreaInsets,
  type MobileUploadInput,
  type NitroWebRTCAdapterOptions,
  type MeetingPlugin,
  type NitroRTCVideoViewProps,
} from '@scriptechn/meet-react-native';
import { pulseCareBrand, pulseCareFormatters, pulseCareLabels, pulseCareThemes, type ThemeMode } from './branding.js';
import { HomeScreen } from './HomeScreen.js';
import { IncomingVisitCall } from './IncomingVisitCall.js';
import {
  createEPrescriptionMobilePlugin,
  createPatientVitalsBadgePlugin,
  createPrescriptionLog,
  createTelemedConsentController,
  createTelemedConsentGuardPlugin,
  createVisitSummaryPlugin,
} from './plugins/telemed-mobile-plugins.js';
import { DEMO_APPOINTMENT, type ScheduledVisitAppointment, type VisitRole } from './visits.js';

export type { ScheduledVisitAppointment } from './visits.js';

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
): () => Promise<readonly MobileUploadInput[] | null> {
  return async () => {
    const picker =
      pickerOverride ??
      loadOptionalModule<ExpoDocumentPickerModule>('expo-document-picker');

    if (!picker?.getDocumentAsync) {
      return null;
    }

    const result = await picker.getDocumentAsync({
      type: ['image/*', 'application/pdf', 'text/plain'],
      multiple: true,
      copyToCacheDirectory: true,
    });

    if (result.canceled || !result.assets || result.assets.length === 0) {
      return null;
    }

    const uploads: MobileUploadInput[] = [];
    for (const asset of result.assets) {
      const response = await fetch(asset.uri);
      const blob = await response.blob();
      const resolvedType = asset.mimeType ?? blob.type ?? 'application/octet-stream';
      const isImage = resolvedType.toLowerCase().startsWith('image/');
      uploads.push({
        name: asset.name,
        type: resolvedType,
        size: asset.size ?? blob.size,
        data: blob,
        ...(isImage && asset.uri ? { previewUri: asset.uri } : {}),
      });
    }

    return uploads;
  };
}

// ============================================================================
// PulseCare Mobile
// ============================================================================

export interface TelemedAppProps {
  /** Optional live NestJS API base URL (e.g. `https://meet.example.clinic`). When set, mints real visit tokens via `/api/visits/:visitId/token`. */
  readonly apiBaseUrl?: string;
  /** Signaling WebSocket endpoint (e.g. `wss://meet.yourclinic.com/meet-ws`). Derived from `apiBaseUrl` when omitted. */
  readonly signalingUrl?: string;
  /** Scheduled visit details fetched from the host telemedicine backend. */
  readonly appointment?: ScheduledVisitAppointment;
  /** Optional injected `MeetCallKit` instance (defaults to native module when linked). */
  readonly callKit?: MeetCallKit | null;
  /**
   * Asks for `POST_NOTIFICATIONS` before the first system call. Android 13+ refuses the call
   * without it, and the visit then goes on without lock-screen controls.
   */
  readonly requestCallNotifications?: () => Promise<unknown>;
  /** Optional `expo-document-picker` override. */
  readonly documentPicker?: ExpoDocumentPickerModule;
  /** Native WebRTC modules for the media adapter. Metro can't find them by name (see README). */
  readonly mediaAdapterOptions?: NitroWebRTCAdapterOptions;
  /** `RTCVideoView` from `@scriptechn/react-native-nitro-webrtc-view`. */
  readonly videoViewComponent?: ComponentType<NitroRTCVideoViewProps>;
  /** Safe-area insets (e.g. from `react-native-safe-area-context` on Android 15+ edge-to-edge). */
  readonly safeAreaInsets?: MobileSafeAreaInsets;
}

interface MintedVisitSession {
  readonly token: string;
  readonly visitId: string;
  readonly wsPath?: string;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function deriveWsUrl(apiBaseUrl: string, wsPath = '/meet-ws'): string {
  const clean = normalizeBaseUrl(apiBaseUrl);
  return `${clean.replace(/^http/i, 'ws')}${wsPath}`;
}

async function mintVisitTokenFromApi(
  apiBaseUrl: string,
  visitId: string,
  params: { role: VisitRole; displayName: string },
): Promise<MintedVisitSession> {
  const base = normalizeBaseUrl(apiBaseUrl);
  const res = await fetch(`${base}/api/visits/${encodeURIComponent(visitId)}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `Failed to obtain visit token (HTTP ${res.status})`);
  }
  return (await res.json()) as MintedVisitSession;
}

interface ActiveVisit {
  readonly joinOptions: JoinMeetingOptions;
  /** System call that owns audio and the lock screen, when native calling is available. */
  readonly callId: string | null;
  /** Skips pre-join. Only for an answered call whose consent is already on file. */
  readonly autoJoin: boolean;
}

interface RingingCall {
  readonly snapshot: CallSnapshot;
  /** Rings inside the app only, because this build has no native calling. */
  readonly preview: boolean;
}

function parseIncomingCall(
  snapshot: CallSnapshot,
  fallback: { readonly roomId: string; readonly token: string },
): { readonly roomId: string; readonly token: string } {
  if (snapshot.opaqueContext) {
    try {
      const parsed = JSON.parse(snapshot.opaqueContext) as { roomId?: unknown; token?: unknown };
      if (typeof parsed.roomId === 'string' && typeof parsed.token === 'string') {
        return { roomId: parsed.roomId, token: parsed.token };
      }
    } catch {
      // Not our payload: use the scheduled visit
    }
  }
  return { roomId: snapshot.handle || fallback.roomId, token: fallback.token };
}

const uniqueId = () => Date.now().toString(36);

/**
 * PulseCare Mobile: a telemedicine app built on `@scriptechn/meet-react-native`.
 *
 * - **Flow A, scheduled visit**: "Join visit" starts a CallKit / Core Telecom managed call
 *   (`startScheduledCall`, no PushKit needed) and opens the pre-join consent gate.
 * - **Flow B, the doctor rings**: follows `callKit.onTransition`, including an answer from the
 *   lock screen that cold-started the app. Without native calling, the home screen previews it.
 * - The meeting UI is branded entirely through `theme`, `brand`, `labels` and `plugins`.
 */
export function TelemedMobileApp({
  apiBaseUrl: initialApiBaseUrl,
  signalingUrl,
  appointment = DEMO_APPOINTMENT,
  callKit: injectedCallKit,
  requestCallNotifications,
  documentPicker,
  mediaAdapterOptions,
  videoViewComponent,
  safeAreaInsets,
}: TelemedAppProps): ReactNode {
  const [themeMode, setThemeMode] = useState<ThemeMode>('light');
  const [role, setRole] = useState<VisitRole>('patient');
  const [serverUrl, setServerUrl] = useState<string>(initialApiBaseUrl ?? '');
  const [visitIdInput, setVisitIdInput] = useState<string>(appointment.visitId);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [visit, setVisit] = useState<ActiveVisit | null>(null);
  const [ringing, setRinging] = useState<RingingCall | null>(null);
  const [opening, setOpening] = useState(false);

  const theme = pulseCareThemes[themeMode];
  const activeRoomId = visitIdInput.trim() || appointment.roomId;
  const fallbackToken = appointment.tokens?.[role] ?? appointment.token;
  const effectiveSignalingUrl =
    signalingUrl ??
    (serverUrl.trim() ? deriveWsUrl(serverUrl) : 'wss://meet.example.clinic/meet-ws');

  // Null in builds without the native module (previews, tests, Expo Go)
  const callKit = useMemo<MeetCallKit | null>(() => {
    if (injectedCallKit !== undefined) return injectedCallKit;
    return isMeetCallKitAvailable() ? getMeetCallKit() : null;
  }, [injectedCallKit]);

  // Nitro WebRTC + DeepFilterNet3. Recreated if the host edits the live server URL.
  const mediaAdapterOptionsRef = useRef(mediaAdapterOptions);
  mediaAdapterOptionsRef.current = mediaAdapterOptions;

  const { mediaAdapter, client } = useMemo(() => {
    const adapter = createNitroWebRTCMediaAdapter({
      handlerName: 'Chrome111',
      initialNoiseSuppression: true,
      captureTimeoutMs: 10_000,
      ...mediaAdapterOptionsRef.current,
    });
    const meetClient = new MeetClient({
      url: effectiveSignalingUrl,
      mediaAdapter: adapter,
      enableSimulcast: true,
      enableEncryption: true,
    });
    return { mediaAdapter: adapter, client: meetClient };
  }, [effectiveSignalingUrl]);

  // Noise suppression is on by default. Tear down on a real unmount only, because StrictMode
  // runs effects twice.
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

  const [consent] = useState(() => createTelemedConsentController(false));
  const [prescriptions] = useState(createPrescriptionLog);

  const plugins = useMemo<readonly MeetingPlugin[]>(
    () => [
      ...createDefaultMobilePlugins({
        chat: { pickFile: createExpoDocumentPickerHandler(documentPicker) },
        recording: { requireConsent: true },
      }),
      createEPrescriptionMobilePlugin({ log: prescriptions }),
      createPatientVitalsBadgePlugin({ defaultVitals: appointment.patientVitals }),
      createTelemedConsentGuardPlugin(consent),
      createVisitSummaryPlugin({ appointment, log: prescriptions }),
    ],
    [appointment, consent, documentPicker, prescriptions],
  );

  const normalizedApiBaseUrl = serverUrl.trim() ? normalizeBaseUrl(serverUrl) : '';
  const activeVisitId = visit?.joinOptions.roomId ?? activeRoomId;
  const effectiveAuthToken = authToken ?? visit?.joinOptions.token ?? undefined;

  const metadata = useMemo(
    () => ({
      appointmentId: appointment.visitId,
      visitId: activeVisitId,
      ...(normalizedApiBaseUrl ? { apiBaseUrl: normalizedApiBaseUrl } : {}),
      ...(effectiveAuthToken ? { authToken: effectiveAuthToken } : {}),
      specialty: appointment.specialty,
      patientVitals: appointment.patientVitals,
    }),
    [appointment, activeVisitId, normalizedApiBaseUrl, effectiveAuthToken],
  );

  const openVisit = useCallback(
    async (next: ActiveVisit) => {
      const state = client.getSnapshot().connectionState;
      if (state !== 'idle' && state !== 'prejoin' && state !== 'ended') {
        await client.leave('switched_visit');
      }
      client.enterPrejoin(next.joinOptions.roomId);
      setRinging(null);
      setVisit(next);
      // With a system call, the CallKit binding joins. A failure shows on the meeting screen.
      if (next.autoJoin && !next.callId) client.join(next.joinOptions).catch(() => undefined);
    },
    [client],
  );

  const answerVisit = useCallback(
    (snapshot: CallSnapshot, callId: string | null) => {
      const target = parseIncomingCall(snapshot, {
        roomId: appointment.roomId,
        token: appointment.tokens?.patient ?? appointment.token,
      });
      setAuthToken(target.token);
      prescriptions.clear();
      return openVisit({
        joinOptions: { ...target, audio: true, video: snapshot.mediaType === 'video' },
        callId,
        // Answering is not consent: first-time callers still see the consent gate.
        autoJoin: consent.isConsentAccepted(),
      });
    },
    [appointment, consent, openVisit, prescriptions],
  );

  // Flow B: the doctor rings through VoIP push / FCM
  const answeredCallId = useRef<string | null>(null);
  useEffect(() => {
    if (!callKit) return;

    const handleSnapshot = (snapshot: CallSnapshot) => {
      if (snapshot.system === 'ended') {
        setRinging((prev) => (prev?.snapshot.callId === snapshot.callId ? null : prev));
        // Once joined, the meeting screen leaves and shows the summary by itself. Before that
        // there was no visit to summarise.
        if (client.getSnapshot().connectionState === 'prejoin') {
          setVisit((prev) => (prev?.callId === snapshot.callId ? null : prev));
        }
        return;
      }
      if (snapshot.direction !== 'incoming') return;
      if (snapshot.system === 'ringing') {
        setRinging({ snapshot, preview: false });
      } else if (snapshot.system === 'accepted' && answeredCallId.current !== snapshot.callId) {
        // Later mute and hold transitions are `accepted` too, so open each call only once
        answeredCallId.current = snapshot.callId;
        void answerVisit(snapshot, snapshot.callId);
      }
    };

    // Replay a call answered from the lock screen before JavaScript started
    for (const existing of callKit.getCalls()) handleSnapshot(existing);
    return callKit.onTransition((transition) => handleSnapshot(transition.snapshot));
  }, [callKit, answerVisit, client]);

  const resolveLiveCredentials = useCallback(async (): Promise<{
    readonly roomId: string;
    readonly token: string;
  }> => {
    const cleanServer = serverUrl.trim();
    if (!cleanServer) {
      setAuthToken(fallbackToken);
      return { roomId: activeRoomId, token: fallbackToken };
    }
    const displayName = role === 'doctor' ? appointment.clinicianName : appointment.patientName;
    const minted = await mintVisitTokenFromApi(cleanServer, activeRoomId, { role, displayName });
    setAuthToken(minted.token);
    return { roomId: minted.visitId, token: minted.token };
  }, [activeRoomId, appointment.clinicianName, appointment.patientName, fallbackToken, role, serverUrl]);

  // Flow A: the scheduled visit
  const scheduledCalls = useRef(0);
  const joinScheduledVisit = useCallback(async () => {
    setOpening(true);
    setHomeError(null);
    try {
      const creds = await resolveLiveCredentials();
      let callId: string | null = null;
      if (callKit) {
        // The first attempt uses the visit id, so it converges with a doctor ringing the same
        // visit. Ended call ids are not reused.
        scheduledCalls.current += 1;
        const id =
          scheduledCalls.current === 1
            ? creds.roomId
            : `${creds.roomId}-${uniqueId()}`;
        try {
          await requestCallNotifications?.();
          const { snapshot } = await callKit.startScheduledCall({
            callId: id,
            displayName: role === 'doctor' ? appointment.patientName : appointment.clinicianName,
            handle: creds.roomId,
            mediaType: 'video',
            opaqueContext: JSON.stringify({ roomId: creds.roomId, token: creds.token }),
          });
          // A refused call comes back already ended. Bound to the visit, it would end that too.
          if (snapshot && snapshot.system !== 'ended') callId = id;
        } catch {
          // The visit still works without system call integration
        }
      }
      await openVisit({
        joinOptions: { roomId: creds.roomId, token: creds.token, audio: true, video: true },
        callId,
        autoJoin: false,
      });
    } catch (err) {
      setHomeError(err instanceof Error ? err.message : 'Unable to reach meeting server');
    } finally {
      setOpening(false);
    }
  }, [appointment.clinicianName, appointment.patientName, callKit, openVisit, requestCallNotifications, resolveLiveCredentials, role]);

  const startScheduledVisit = () => {
    prescriptions.clear();
    void joinScheduledVisit();
  };

  const simulateIncomingCall = async () => {
    setHomeError(null);
    let creds = { roomId: activeRoomId, token: fallbackToken };
    if (serverUrl.trim()) {
      try {
        creds = await resolveLiveCredentials();
      } catch (err) {
        setHomeError(err instanceof Error ? err.message : 'Unable to reach meeting server');
        return;
      }
    }
    const descriptor = {
      callId: `${creds.roomId}-ring-${uniqueId()}`,
      displayName: appointment.clinicianName,
      handle: creds.roomId,
      mediaType: 'video' as const,
      opaqueContext: JSON.stringify({ roomId: creds.roomId, token: creds.token }),
    };
    if (callKit) {
      try {
        await callKit.reportIncomingCall(descriptor);
        return;
      } catch {
        // The system refused (for example Do Not Disturb), so preview inside the app
      }
    }
    setRinging({
      preview: true,
      snapshot: {
        ...descriptor,
        direction: 'incoming',
        system: 'ringing',
        session: 'idle',
        isMuted: false,
        isHeld: false,
        seq: 0,
        createdAt: Date.now(),
      },
    });
  };

  const answerRinging = () => {
    if (!ringing) return;
    if (ringing.preview) void answerVisit(ringing.snapshot, null);
    else void callKit?.answerCall(ringing.snapshot.callId);
  };

  const declineRinging = () => {
    if (!ringing) return;
    if (!ringing.preview) void callKit?.end(ringing.snapshot.callId, 'declined');
    setRinging(null);
  };

  const changeRole = (next: VisitRole) => {
    if (next === role) return;
    // Consent belongs to a person, not to the device
    consent.setConsentAccepted(false);
    setRole(next);
  };

  const closeVisit = () => {
    const callId = visit?.callId;
    setVisit(null);
    setAuthToken(null);
    if (callId) void callKit?.end(callId, 'local-ended');
  };

  const callKitBinding = useMemo(
    () =>
      callKit && visit?.callId
        ? {
            callKit,
            callId: visit.callId,
            autoJoin: visit.autoJoin,
            joinOptions: visit.joinOptions,
          }
        : null,
    [callKit, visit],
  );

  if (visit) {
    return (
      <MobileMeetingScreen
        client={client}
        plugins={plugins}
        metadata={metadata}
        theme={theme}
        brand={pulseCareBrand}
        labels={pulseCareLabels}
        formatters={pulseCareFormatters}
        title={appointment.specialty}
        joinOptions={visit.joinOptions}
        callKit={callKitBinding}
        // An answered call joins at once, so leave the camera free for it
        previewMediaAdapter={visit.autoJoin ? undefined : mediaAdapter}
        videoViewComponent={videoViewComponent}
        safeAreaInsets={safeAreaInsets}
        onCancelJoin={closeVisit}
        onRejoin={joinScheduledVisit}
        onPostCallDone={closeVisit}
      />
    );
  }

  return (
    <MobileMeetThemeProvider theme={theme} brand={pulseCareBrand} labels={pulseCareLabels}>
      {ringing ? (
        <IncomingVisitCall
          callerName={ringing.snapshot.displayName}
          specialty={appointment.specialty}
          isVideo={ringing.snapshot.mediaType === 'video'}
          onAnswer={answerRinging}
          onDecline={declineRinging}
        />
      ) : (
        <HomeScreen
          appointment={appointment}
          role={role}
          onRoleChange={changeRole}
          themeMode={themeMode}
          onToggleTheme={() => setThemeMode((mode) => (mode === 'light' ? 'dark' : 'light'))}
          systemCallsAvailable={callKit !== null}
          joining={opening}
          apiBaseUrl={serverUrl}
          onApiBaseUrlChange={initialApiBaseUrl !== undefined ? setServerUrl : undefined}
          visitId={visitIdInput}
          onVisitIdChange={initialApiBaseUrl !== undefined ? setVisitIdInput : undefined}
          error={homeError}
          onJoin={startScheduledVisit}
          onSimulateIncomingCall={() => void simulateIncomingCall()}
        />
      )}
    </MobileMeetThemeProvider>
  );
}

export default TelemedMobileApp;
