/**
 * Expo 58+ / React Native 0.88+ (SwiftPM) configuration for PulseCare Mobile,
 * the Meet SDK telemedicine example app.
 *
 * Demonstrates BOTH supported `@scriptechn/meet-react-native-callkit` deployment modes:
 *
 * 1. **Flow A — Scheduled Appointment Mode (`enableVoipPush: false`, default)**
 *    - Patient taps "Join Visit" inside the app -> `callKit.startScheduledCall(...)`.
 *    - Grants iOS CallKit / Android Core Telecom background audio survival, lock-screen
 *      controls, and Bluetooth/Speaker routing WITHOUT PushKit VoIP certificates or
 *      Google Play `USE_FULL_SCREEN_INTENT` policy review.
 *
 * 2. **Flow B — Doctor-Rings-Patient Mode (`enableVoipPush: true`)**
 *    - Toggle via `EXPO_PUBLIC_ENABLE_VOIP_PUSH=true` (or set directly below).
 *    - Adds iOS PushKit VoIP push wake-from-killed support (`apns-push-type: voip`) and
 *      Android high-priority FCM full-screen ringing UI with native cancellation tombstones.
 */

export interface ExpoConfigContext {
  readonly config?: Record<string, unknown>;
}

export interface TelemedCallKitPluginOptions {
  readonly enableVoipPush: boolean;
  readonly enableScreenBroadcast: boolean;
  readonly handleType: 'generic' | 'phoneNumber' | 'emailAddress';
  readonly includesCallsInRecents: boolean;
  readonly supportsVideo: boolean;
  readonly maximumCallGroups: number;
  readonly ringingTimeoutSeconds: number;
  readonly cancellationMemorySeconds: number;
  readonly accentColor: string;
  readonly iosAppGroup?: string;
  readonly iosApsEnvironment?: 'development' | 'production';
  readonly channels: {
    readonly incomingId: string;
    readonly incomingName: string;
    readonly ongoingId: string;
    readonly ongoingName: string;
  };
  readonly labels: {
    readonly fallbackDisplayName: string;
    readonly incomingVideoCallTitle: string;
    readonly incomingAudioCallTitle: string;
    readonly answerLabel: string;
    readonly declineLabel: string;
    readonly endLabel: string;
    readonly inProgressText: string;
    readonly inProgressMutedText: string;
    readonly onHoldText: string;
  };
}

export interface TelemedExpoConfig {
  readonly name: string;
  readonly slug: string;
  readonly version: string;
  readonly scheme: string;
  readonly orientation: 'portrait' | 'default' | 'landscape';
  readonly userInterfaceStyle: 'light' | 'dark' | 'automatic';
  readonly newArchEnabled: boolean;
  readonly ios: {
    readonly bundleIdentifier: string;
    readonly buildNumber: string;
    readonly supportsTablet: boolean;
    readonly deploymentTarget: string;
    readonly infoPlist: Record<string, unknown>;
  };
  readonly android: {
    readonly package: string;
    readonly versionCode: number;
    readonly permissions: readonly string[];
  };
  readonly plugins: readonly (string | readonly [string, Record<string, unknown>])[];
  readonly extra: {
    readonly signalingUrl: string;
    readonly enableVoipPush: boolean;
    readonly swiftPmEnabled: boolean;
  };
}

export interface CreateTelemedExpoConfigOptions {
  /**
   * - `false` (default): Flow A — Scheduled Appointment mode (no PushKit / VoIP required).
   * - `true`: Flow B — Doctor-Rings-Patient mode (PushKit VoIP + Android full-screen ring).
   */
  readonly enableVoipPush?: boolean;
  readonly enableScreenBroadcast?: boolean;
  readonly signalingUrl?: string;
}

export function createTelemedExpoConfig(
  options: CreateTelemedExpoConfigOptions = {},
): TelemedExpoConfig {
  const enableVoipPush =
    options.enableVoipPush ?? process.env.EXPO_PUBLIC_ENABLE_VOIP_PUSH === 'true';
  const enableScreenBroadcast = options.enableScreenBroadcast ?? false;
  const signalingUrl =
    options.signalingUrl ??
    process.env.EXPO_PUBLIC_MEET_SIGNALING_URL ??
    'wss://meet.example.clinic/meet-ws';

  const callKitPluginOptions: TelemedCallKitPluginOptions = {
    // ── Mode Switch ──────────────────────────────────────────────────────────
    // false = Flow A (Scheduled Appointments only — simplest App Store / Play Store review)
    // true  = Flow B (Doctor-Rings-Patient — enables PushKit VoIP + Android full-screen ring)
    enableVoipPush,
    enableScreenBroadcast,
    handleType: 'generic',
    includesCallsInRecents: false, // Recommended for HIPAA/telemedicine privacy
    supportsVideo: true,
    maximumCallGroups: 1,
    ringingTimeoutSeconds: 45,
    cancellationMemorySeconds: 60,
    accentColor: '#0d9488', // Matches `mobileClinicalLightTheme`
    ...(enableScreenBroadcast ? { iosAppGroup: 'group.com.scriptechn.telemed' } : {}),
    ...(enableVoipPush ? { iosApsEnvironment: 'development' as const } : {}),
    channels: {
      incomingId: 'telemed_incoming_visits',
      incomingName: 'Incoming Telemedicine Visits',
      ongoingId: 'telemed_ongoing_visits',
      ongoingName: 'Active Telemedicine Visit',
    },
    labels: {
      fallbackDisplayName: 'Care Team',
      incomingVideoCallTitle: 'Incoming Video Visit',
      incomingAudioCallTitle: 'Incoming Audio Visit',
      answerLabel: 'Join Visit',
      declineLabel: 'Decline',
      endLabel: 'End Visit',
      inProgressText: 'Telemedicine visit in progress',
      inProgressMutedText: 'Telemedicine visit (muted)',
      onHoldText: 'Telemedicine visit on hold',
    },
  };

  return {
    name: 'PulseCare Mobile',
    slug: 'scriptechn-telemed-mobile',
    version: '0.1.0',
    scheme: 'scriptechntelemed',
    orientation: 'portrait',
    userInterfaceStyle: 'automatic',
    // React Native 0.88+ Bridgeless / New Architecture + SwiftPM native modules
    newArchEnabled: true,
    ios: {
      bundleIdentifier: 'com.scriptechn.telemed.mobile',
      buildNumber: '1',
      supportsTablet: true,
      deploymentTarget: '16.0',
      infoPlist: {
        NSCameraUsageDescription:
          'Camera access is required so your clinician can see you during video visits.',
        NSMicrophoneUsageDescription:
          'Microphone access is required for voice communication and DeepFilterNet3 noise suppression during visits.',
        UIBackgroundModes: enableVoipPush ? ['audio', 'voip'] : ['audio'],
      },
    },
    android: {
      package: 'com.scriptechn.telemed.mobile',
      versionCode: 1,
      permissions: [
        'android.permission.CAMERA',
        'android.permission.RECORD_AUDIO',
        'android.permission.BLUETOOTH_CONNECT',
        'android.permission.MODIFY_AUDIO_SETTINGS',
      ],
    },
    plugins: [
      [
        '@scriptechn/meet-react-native-callkit',
        callKitPluginOptions as unknown as Record<string, unknown>,
      ],
    ],
    extra: {
      signalingUrl,
      enableVoipPush,
      swiftPmEnabled: true,
    },
  };
}

export default function expoConfig(_ctx: ExpoConfigContext = {}): TelemedExpoConfig {
  return createTelemedExpoConfig();
}
