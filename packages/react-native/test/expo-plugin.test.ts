import { describe, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface GradlePropertyItem {
  type: 'property' | 'comment' | 'empty';
  key?: string;
  value?: string;
}

interface ManifestNode {
  $: Record<string, string>;
}

interface AndroidApplicationNode {
  $: Record<string, string>;
  'meta-data'?: ManifestNode[];
  service?: ManifestNode[];
  activity?: ManifestNode[];
  receiver?: ManifestNode[];
}

interface AndroidManifestDoc {
  manifest: {
    'uses-permission'?: ManifestNode[];
    'uses-feature'?: ManifestNode[];
    application?: AndroidApplicationNode[];
  };
}

interface MeetReactNativePluginModule {
  (config: Record<string, unknown>, options?: Record<string, unknown>): Record<string, unknown>;
  default: MeetReactNativePluginModule;
  withMeetReactNative: MeetReactNativePluginModule;
  DEFAULT_CAMERA_PERMISSION: string;
  DEFAULT_MICROPHONE_PERMISSION: string;
  resolveOptions(options?: Record<string, unknown>): {
    mediaEngine: 'nitro' | 'react-native-webrtc';
    enableNoiseSuppression: boolean;
    cameraPermission: string | false;
    microphonePermission: string | false;
    enableBackgroundAudio: boolean;
    enableVoipBackgroundMode: boolean;
    iosDeploymentTarget: string;
    androidMinSdkVersion: number;
    enableAndroidPrefab: boolean;
    enableBluetoothAudio: boolean;
    callKitEnabled: boolean;
    callKitOptions: Record<string, unknown> | null;
    noiseSuppression: Record<string, unknown>;
  };
  applyInfoPlistConfig(
    infoPlist: Record<string, unknown>,
    options?: Record<string, unknown>,
    expoConfig?: Record<string, unknown>,
  ): Record<string, unknown>;
  applyAndroidManifestConfig(
    androidManifest: AndroidManifestDoc,
    options?: Record<string, unknown>,
    getMainApplication?: (manifest: AndroidManifestDoc) => AndroidApplicationNode,
  ): AndroidManifestDoc;
  applyGradlePropertiesConfig(
    gradleProperties: GradlePropertyItem[],
    options?: Record<string, unknown>,
  ): GradlePropertyItem[];
  applyPodfilePropertiesConfig(
    podfileProperties: Record<string, string>,
    options?: Record<string, unknown>,
  ): Record<string, string>;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require('../app.plugin.js') as MeetReactNativePluginModule;

function createMockExpoEnv(appDelegateSource?: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-rn-plugin-'));
  const iosAppDir = path.join(tmpDir, 'ios', 'TelemedApp');
  fs.mkdirSync(iosAppDir, { recursive: true });
  const appDelegatePath = path.join(iosAppDir, 'AppDelegate.swift');
  if (appDelegateSource) {
    fs.writeFileSync(appDelegatePath, appDelegateSource, 'utf8');
  }

  const infoPlist: Record<string, unknown> = {};
  const entitlementsPlist: Record<string, unknown> = {};
  const androidManifest: AndroidManifestDoc = {
    manifest: {
      application: [{ $: { 'android:name': '.MainApplication' } }],
    },
  };
  const gradleProperties: GradlePropertyItem[] = [];
  const podfileProperties: Record<string, string> = { 'ios.deploymentTarget': '15.1' };
  const xcodeConfigs = {
    debug: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: '"15.1"' } },
    release: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: '"17.0"' } },
  };

  mock.module('expo/config-plugins', () => ({
    AndroidConfig: {
      Manifest: {
        getMainApplicationOrThrow: (manifest: AndroidManifestDoc) => {
          const app = manifest.manifest.application?.[0];
          if (!app) throw new Error('Missing main application');
          return app;
        },
      },
    },
    withInfoPlist: (config: Record<string, unknown>, fn: (c: Record<string, unknown>) => unknown) => {
      fn({ ...config, modResults: infoPlist });
      return config;
    },
    withEntitlementsPlist: (config: Record<string, unknown>, fn: (c: Record<string, unknown>) => unknown) => {
      fn({ ...config, modResults: entitlementsPlist });
      return config;
    },
    withAndroidManifest: (config: Record<string, unknown>, fn: (c: Record<string, unknown>) => unknown) => {
      fn({ ...config, modResults: androidManifest });
      return config;
    },
    withGradleProperties: (config: Record<string, unknown>, fn: (c: Record<string, unknown>) => unknown) => {
      fn({ ...config, modResults: gradleProperties });
      return config;
    },
    withPodfileProperties: (config: Record<string, unknown>, fn: (c: Record<string, unknown>) => unknown) => {
      fn({ ...config, modResults: podfileProperties });
      return config;
    },
    withXcodeProject: (config: Record<string, unknown>, fn: (c: Record<string, unknown>) => unknown) => {
      fn({
        ...config,
        modRequest: { projectRoot: tmpDir, platformProjectRoot: path.join(tmpDir, 'ios'), projectName: 'TelemedApp' },
        modResults: { pbxXCBuildConfigurationSection: () => xcodeConfigs },
      });
      return config;
    },
    withDangerousMod: (
      config: Record<string, unknown>,
      [platform, fn]: [string, (c: Record<string, unknown>) => unknown],
    ) => {
      fn({
        ...config,
        modRequest: {
          projectRoot: tmpDir,
          platformProjectRoot: path.join(tmpDir, platform),
          projectName: 'TelemedApp',
        },
      });
      return config;
    },
  }));

  return {
    tmpDir,
    appDelegatePath,
    infoPlist,
    entitlementsPlist,
    androidManifest,
    gradleProperties,
    podfileProperties,
    xcodeConfigs,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

function getPermissionNames(manifest: AndroidManifestDoc): string[] {
  return (manifest.manifest['uses-permission'] ?? []).map((p) => p.$['android:name'] ?? '');
}

describe('@scriptechn/meet-react-native umbrella Expo CNG config plugin', () => {
  test('exports CommonJS plugin function and pure helpers cleanly', () => {
    expect(typeof plugin).toBe('function');
    expect(plugin.withMeetReactNative).toBe(plugin);
    expect(plugin.default).toBe(plugin);
    expect(typeof plugin.applyInfoPlistConfig).toBe('function');
    expect(typeof plugin.applyAndroidManifestConfig).toBe('function');
    expect(typeof plugin.applyGradlePropertiesConfig).toBe('function');
    expect(typeof plugin.applyPodfilePropertiesConfig).toBe('function');
  });

  test('validates options and computes sensible Nitro + Scheduled CallKit defaults', () => {
    const resolved = plugin.resolveOptions();
    expect(resolved).toEqual({
      mediaEngine: 'nitro',
      enableNoiseSuppression: true,
      cameraPermission: plugin.DEFAULT_CAMERA_PERMISSION,
      microphonePermission: plugin.DEFAULT_MICROPHONE_PERMISSION,
      enableBackgroundAudio: true,
      enableVoipBackgroundMode: false,
      iosDeploymentTarget: '16.4',
      androidMinSdkVersion: 24,
      enableAndroidPrefab: true,
      enableBluetoothAudio: true,
      callKitEnabled: true,
      callKitOptions: {},
      noiseSuppression: {},
    });

    expect(() => plugin.resolveOptions({ mediaEngine: 'invalid-engine' })).toThrow('mediaEngine');
    expect(() => plugin.resolveOptions({ callKit: 'yes' })).toThrow(TypeError);
    expect(() => plugin.resolveOptions({ cameraPermission: '' })).toThrow(TypeError);
    expect(() => plugin.resolveOptions({ androidMinSdkVersion: 0 })).toThrow(RangeError);
  });

  test('Default Nitro + Scheduled CallKit (enableVoipPush: false): configures WebRTC, Prefab, CallKit without USE_FULL_SCREEN_INTENT or voip mode', () => {
    const env = createMockExpoEnv();
    try {
      const config = { name: 'TelemedApp', slug: 'telemed-app' };
      plugin(config, {});

      // iOS Info.plist: camera, mic, audio background mode ONLY (no voip!), MeetCallKit scheduled config
      expect(env.infoPlist.NSCameraUsageDescription).toBe(plugin.DEFAULT_CAMERA_PERMISSION);
      expect(env.infoPlist.NSMicrophoneUsageDescription).toBe(plugin.DEFAULT_MICROPHONE_PERMISSION);
      expect(env.infoPlist.UIBackgroundModes).toEqual(['audio']);
      expect(env.infoPlist.MeetCallKit).toMatchObject({ enableVoipPush: false, enableScreenBroadcast: false });

      // Android manifest: WebRTC + Scheduled CallKit permissions, NO USE_FULL_SCREEN_INTENT
      const perms = getPermissionNames(env.androidManifest);
      expect(perms).toContain('android.permission.INTERNET');
      expect(perms).toContain('android.permission.ACCESS_NETWORK_STATE');
      expect(perms).toContain('android.permission.CAMERA');
      expect(perms).toContain('android.permission.RECORD_AUDIO');
      expect(perms).toContain('android.permission.MODIFY_AUDIO_SETTINGS');
      expect(perms).toContain('android.permission.BLUETOOTH_CONNECT');
      expect(perms).toContain('android.permission.WAKE_LOCK');
      expect(perms).toContain('android.permission.MANAGE_OWN_CALLS');
      expect(perms).toContain('android.permission.FOREGROUND_SERVICE_PHONE_CALL');
      expect(perms).not.toContain('android.permission.USE_FULL_SCREEN_INTENT');

      expect(env.androidManifest.manifest['uses-feature']).toEqual([
        { $: { 'android:name': 'android.hardware.camera', 'android:required': 'false' } },
        { $: { 'android:name': 'android.hardware.camera.autofocus', 'android:required': 'false' } },
      ]);

      // CallKit native components registered on <application>
      const app = env.androidManifest.manifest.application?.[0];
      expect(app?.service?.some((s) => s.$['android:name'] === 'com.scriptechn.meet.callkit.CallForegroundService')).toBe(true);
      expect(app?.activity?.some((a) => a.$['android:name'] === 'com.scriptechn.meet.callkit.IncomingCallActivity')).toBe(true);
      expect(app?.receiver?.some((r) => r.$['android:name'] === 'com.scriptechn.meet.callkit.CallNotificationActionReceiver')).toBe(true);

      // Android Prefab + minSdkVersion + iOS deployment target
      expect(env.gradleProperties).toEqual([
        { type: 'property', key: 'android.buildFeatures.prefab', value: 'true' },
        { type: 'property', key: 'android.minSdkVersion', value: '24' },
      ]);
      expect(env.podfileProperties['ios.deploymentTarget']).toBe('16.4');
      expect(env.xcodeConfigs.debug.buildSettings.IPHONEOS_DEPLOYMENT_TARGET).toBe('"16.4"');
      expect(env.xcodeConfigs.release.buildSettings.IPHONEOS_DEPLOYMENT_TARGET).toBe('"17.0"');
    } finally {
      env.cleanup();
    }
  });

  test('Doctor-Rings-Patient CallKit (enableVoipPush: true): enables voip background mode, USE_FULL_SCREEN_INTENT, and PushKit bootstrap', () => {
    const appDelegate = [
      'import Expo',
      '',
      '@main',
      'class AppDelegate: ExpoAppDelegate {',
      '  public override func application(',
      '    _ application: UIApplication,',
      '    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil',
      '  ) -> Bool {',
      '    return super.application(application, didFinishLaunchingWithOptions: launchOptions)',
      '  }',
      '}',
    ].join('\n');

    const env = createMockExpoEnv(appDelegate);
    try {
      const config = { name: 'TelemedApp', slug: 'telemed-app' };
      plugin(config, {
        callKit: {
          enableVoipPush: true,
          channelName: 'Incoming Doctor Calls',
          iosApsEnvironment: 'production',
        },
      });

      // iOS Info.plist includes BOTH audio and voip without duplicates
      expect(env.infoPlist.UIBackgroundModes).toEqual(['audio', 'voip']);
      expect(env.infoPlist.MeetCallKit).toMatchObject({ enableVoipPush: true });
      expect(env.entitlementsPlist['aps-environment']).toBe('production');

      // Early PushKit bootstrap injected into AppDelegate.swift
      const updatedDelegate = fs.readFileSync(env.appDelegatePath, 'utf8');
      expect(updatedDelegate).toContain('internal import MeetCallKit');
      expect(updatedDelegate).toContain('MeetCallKitBootstrap.startVoipPushRegistry()');

      // Android manifest includes USE_FULL_SCREEN_INTENT and channel config metadata
      const perms = getPermissionNames(env.androidManifest);
      expect(perms).toContain('android.permission.USE_FULL_SCREEN_INTENT');
      const app = env.androidManifest.manifest.application?.[0];
      const meta = app?.['meta-data']?.find(
        (m) => m.$['android:name'] === 'com.scriptechn.meet.callkit.CONFIG',
      );
      expect(JSON.parse(meta?.$['android:value'] ?? '{}')).toMatchObject({
        enableVoipPush: true,
        incomingChannelName: 'Incoming Doctor Calls',
      });
    } finally {
      env.cleanup();
    }
  });

  test('callKit: false disables CallKit delegation cleanly', () => {
    const env = createMockExpoEnv();
    try {
      const config = { name: 'TelemedApp', slug: 'telemed-app' };
      plugin(config, { callKit: false });

      expect(env.infoPlist.MeetCallKit).toBeUndefined();
      expect(env.infoPlist.UIBackgroundModes).toEqual(['audio']);

      const perms = getPermissionNames(env.androidManifest);
      expect(perms).toContain('android.permission.CAMERA');
      expect(perms).toContain('android.permission.RECORD_AUDIO');
      expect(perms).not.toContain('android.permission.MANAGE_OWN_CALLS');
      expect(perms).not.toContain('android.permission.FOREGROUND_SERVICE_PHONE_CALL');
      expect(perms).not.toContain('android.permission.USE_FULL_SCREEN_INTENT');

      const app = env.androidManifest.manifest.application?.[0];
      expect(app?.service).toBeUndefined();
      expect(app?.activity).toBeUndefined();
      expect(app?.receiver).toBeUndefined();
      expect(app?.['meta-data']).toBeUndefined();
    } finally {
      env.cleanup();
    }
  });

  test('cameraPermission: false omits camera permissions and camera uses-feature entries', () => {
    const env = createMockExpoEnv();
    try {
      const config = { name: 'AudioOnlyClinic', slug: 'audio-only-clinic' };
      plugin(config, {
        cameraPermission: false,
        microphonePermission: 'Allow AudioOnlyClinic to access your microphone for voice visits.',
      });

      expect(env.infoPlist.NSCameraUsageDescription).toBeUndefined();
      expect(env.infoPlist.NSMicrophoneUsageDescription).toBe(
        'Allow AudioOnlyClinic to access your microphone for voice visits.',
      );

      const perms = getPermissionNames(env.androidManifest);
      expect(perms).not.toContain('android.permission.CAMERA');
      expect(perms).toContain('android.permission.RECORD_AUDIO');
      expect(env.androidManifest.manifest['uses-feature']).toBeUndefined();
    } finally {
      env.cleanup();
    }
  });

  test('mediaEngine: "react-native-webrtc" applies WebRTC transforms directly without forcing Prefab', () => {
    const env = createMockExpoEnv();
    try {
      const config = { name: 'FallbackApp', slug: 'fallback-app' };
      plugin(config, { mediaEngine: 'react-native-webrtc', callKit: false });

      expect(env.infoPlist.NSCameraUsageDescription).toBe(plugin.DEFAULT_CAMERA_PERMISSION);
      expect(getPermissionNames(env.androidManifest)).toContain('android.permission.CAMERA');
      expect(env.gradleProperties).toEqual([
        { type: 'property', key: 'android.minSdkVersion', value: '24' },
      ]);
      expect(env.gradleProperties.some((p) => p.key === 'android.buildFeatures.prefab')).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  test('idempotency: applying the plugin twice produces zero duplicate permissions, features, background modes, CallKit entries, or gradle properties', () => {
    const appDelegate = [
      'import Expo',
      '',
      '@main',
      'class AppDelegate: ExpoAppDelegate {',
      '  public override func application(',
      '    _ application: UIApplication,',
      '    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil',
      '  ) -> Bool {',
      '    return super.application(application, didFinishLaunchingWithOptions: launchOptions)',
      '  }',
      '}',
    ].join('\n');

    const env = createMockExpoEnv(appDelegate);
    try {
      const config = { name: 'TelemedApp', slug: 'telemed-app' };
      const options = {
        callKit: {
          enableVoipPush: true,
          channelName: 'Clinic Calls',
        },
      };

      plugin(config, options);
      const snapshotAfterFirst = {
        infoPlist: structuredClone(env.infoPlist),
        androidManifest: structuredClone(env.androidManifest),
        gradleProperties: structuredClone(env.gradleProperties),
        podfileProperties: structuredClone(env.podfileProperties),
        appDelegate: fs.readFileSync(env.appDelegatePath, 'utf8'),
      };

      plugin(config, options);

      expect(env.infoPlist).toEqual(snapshotAfterFirst.infoPlist);
      expect(env.androidManifest).toEqual(snapshotAfterFirst.androidManifest);
      expect(env.gradleProperties).toEqual(snapshotAfterFirst.gradleProperties);
      expect(env.podfileProperties).toEqual(snapshotAfterFirst.podfileProperties);
      expect(fs.readFileSync(env.appDelegatePath, 'utf8')).toBe(snapshotAfterFirst.appDelegate);

      const perms = getPermissionNames(env.androidManifest);
      expect(new Set(perms).size).toBe(perms.length);
      expect(env.gradleProperties.filter((p) => p.key === 'android.buildFeatures.prefab').length).toBe(1);
      expect(env.gradleProperties.filter((p) => p.key === 'android.minSdkVersion').length).toBe(1);
      expect((env.infoPlist.UIBackgroundModes as string[]).length).toBe(2);
    } finally {
      env.cleanup();
    }
  });

  test('pure helpers compose WebRTC + CallKit transforms cleanly without invoking Expo mods', () => {
    const plist: Record<string, unknown> = {};
    plugin.applyInfoPlistConfig(plist, { callKit: { enableVoipPush: true } });
    plugin.applyInfoPlistConfig(plist, { callKit: { enableVoipPush: true } });
    expect(plist.UIBackgroundModes).toEqual(['audio', 'voip']);
    expect(plist.MeetCallKit).toMatchObject({ enableVoipPush: true });

    const manifest: AndroidManifestDoc = { manifest: {} };
    plugin.applyAndroidManifestConfig(manifest, { callKit: { enableVoipPush: false } });
    plugin.applyAndroidManifestConfig(manifest, { callKit: { enableVoipPush: false } });
    const perms = getPermissionNames(manifest);
    expect(new Set(perms).size).toBe(perms.length);
    expect(perms).toContain('android.permission.CAMERA');
    expect(perms).toContain('android.permission.MANAGE_OWN_CALLS');
    expect(perms).not.toContain('android.permission.USE_FULL_SCREEN_INTENT');

    const gradleProps: GradlePropertyItem[] = [];
    plugin.applyGradlePropertiesConfig(gradleProps);
    plugin.applyGradlePropertiesConfig(gradleProps);
    expect(gradleProps).toEqual([
      { type: 'property', key: 'android.buildFeatures.prefab', value: 'true' },
      { type: 'property', key: 'android.minSdkVersion', value: '24' },
    ]);
  });

  test('delegates to @scriptechn/react-native-nitro-webrtc and noise-suppression plugins when installed', () => {
    const calls: Array<{ plugin: string; options: unknown }> = [];

    mock.module('@scriptechn/react-native-nitro-webrtc/app.plugin.js', () => ({
      default: (config: Record<string, unknown>, opts: unknown) => {
        calls.push({ plugin: 'nitro', options: opts });
        return config;
      },
    }));
    mock.module('@scriptechn/react-native-nitro-webrtc-noise-suppression/app.plugin.js', () => ({
      default: (config: Record<string, unknown>, opts: unknown) => {
        calls.push({ plugin: 'noise-suppression', options: opts });
        return config;
      },
    }));

    const config = { name: 'TelemedApp' };
    plugin(config, {
      mediaEngine: 'nitro',
      enableNoiseSuppression: true,
      cameraPermission: 'Custom camera',
      callKit: false,
      noiseSuppression: { disableDeepFilterNet: false },
    });

    expect(calls).toEqual([
      {
        plugin: 'nitro',
        options: {
          cameraPermission: 'Custom camera',
          enableBackgroundAudio: true,
          enableVoipBackgroundMode: false,
          iosDeploymentTarget: '16.4',
          androidMinSdkVersion: 24,
          enableAndroidPrefab: true,
          enableBluetoothAudio: true,
        },
      },
      {
        plugin: 'noise-suppression',
        options: { disableDeepFilterNet: false },
      },
    ]);
  });
});
