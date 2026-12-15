/**
 * Umbrella Expo CNG (`expo prebuild`) config plugin for `@scriptechn/meet-react-native`.
 *
 * Provides a single one-line CNG configuration for Telemedicine Expo apps:
 *  1. Configures WebRTC iOS `Info.plist`, Android `AndroidManifest.xml`, Android Prefab
 *     `gradle.properties`, and iOS minimum deployment target — delegating to
 *     `@scriptechn/react-native-nitro-webrtc/app.plugin.js` (and
 *     `@scriptechn/react-native-nitro-webrtc-noise-suppression/app.plugin.js`) when
 *     `mediaEngine` is `'nitro'` and installed, or applying the built-in transforms directly
 *     (including for `mediaEngine: 'react-native-webrtc'`).
 *  2. Delegates to `@scriptechn/meet-react-native-callkit/app.plugin.js` when `callKit` is
 *     enabled (default `true` = scheduled-visit mode without `USE_FULL_SCREEN_INTENT` or
 *     `voip` background mode; pass `{ enableVoipPush: true, ... }` for doctor-rings-patient).
 *
 * Pure CommonJS with lazy `@expo/config-plugins` loading so `require()` succeeds cleanly
 * in Node, Bun, and `npx expo prebuild` with zero build step.
 *
 * @example
 * // app.config.js
 * plugins: [
 *   [
 *     "@scriptechn/meet-react-native",
 *     {
 *       mediaEngine: "nitro",
 *       enableNoiseSuppression: true,
 *       cameraPermission: "Allow $(PRODUCT_NAME) to access your camera for video visits.",
 *       microphonePermission: "Allow $(PRODUCT_NAME) to access your microphone for visits.",
 *       callKit: {
 *         enableVoipPush: false,
 *         channelName: "Telemedicine visits",
 *       },
 *     },
 *   ],
 * ]
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_CAMERA_PERMISSION = "Allow $(PRODUCT_NAME) to access your camera for video calls.";
const DEFAULT_MICROPHONE_PERMISSION =
  "Allow $(PRODUCT_NAME) to access your microphone for audio and video calls.";
const DEFAULT_IOS_DEPLOYMENT_TARGET = "16.4";
const DEFAULT_ANDROID_MIN_SDK_VERSION = 24;

const MEDIA_ENGINES = new Set(["nitro", "react-native-webrtc"]);
const RESOLVED_SYMBOL = Symbol("meet-react-native.resolvedOptions");
const VERSION_PATTERN = /^\d+(?:\.\d+){0,2}$/;

/**
 * @typedef {Object} MeetReactNativePluginOptions
 * @property {'nitro' | 'react-native-webrtc'} [mediaEngine='nitro']
 *   Native WebRTC engine to configure.
 * @property {boolean} [enableNoiseSuppression]
 *   Enables DeepFilterNet3 noise suppression Prefab / plugin wiring.
 *   Defaults to `true` when `mediaEngine === 'nitro'`, `false` otherwise.
 * @property {string | false} [cameraPermission]
 *   iOS `NSCameraUsageDescription` string, or `false` to omit camera permissions and features.
 * @property {string | false} [microphonePermission]
 *   iOS `NSMicrophoneUsageDescription` string, or `false` to omit microphone permissions.
 * @property {boolean} [enableBackgroundAudio=true]
 *   Adds `'audio'` to iOS `UIBackgroundModes`.
 * @property {boolean} [enableVoipBackgroundMode]
 *   Adds `'voip'` to iOS `UIBackgroundModes`. Defaults to `Boolean(callKit?.enableVoipPush)`.
 * @property {string} [iosDeploymentTarget='16.4']
 *   Minimum iOS deployment target enforced in `Podfile.properties.json` and Xcode build settings.
 * @property {number} [androidMinSdkVersion=24]
 *   Minimum Android `minSdkVersion` enforced in `gradle.properties`.
 * @property {boolean} [enableAndroidPrefab]
 *   Ensures `android.buildFeatures.prefab=true` in `gradle.properties`.
 *   Defaults to `true` when `mediaEngine === 'nitro'`, `false` otherwise.
 * @property {boolean} [enableBluetoothAudio=true]
 *   Adds `android.permission.BLUETOOTH_CONNECT` (Android 12+) alongside `MODIFY_AUDIO_SETTINGS`.
 * @property {boolean | Record<string, any>} [callKit=true]
 *   `false` disables `@scriptechn/meet-react-native-callkit` delegation.
 *   `true` enables scheduled-visit CallKit (`enableVoipPush: false`).
 *   Pass an options object to forward to `@scriptechn/meet-react-native-callkit/app.plugin.js`.
 * @property {Record<string, any>} [noiseSuppression]
 *   Optional options forwarded to `@scriptechn/react-native-nitro-webrtc-noise-suppression/app.plugin.js`.
 */

function assertBooleanOption(value, name) {
  if (typeof value !== "boolean") {
    throw new TypeError(`@scriptechn/meet-react-native: ${name} must be a boolean`);
  }
  return value;
}

function resolvePermissionOption(value, defaultValue, name) {
  if (value === undefined) {
    return { value: defaultValue, explicit: false };
  }
  if (value === false) {
    return { value: false, explicit: true };
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return { value, explicit: true };
  }
  throw new TypeError(
    `@scriptechn/meet-react-native: ${name} must be a non-empty string or false`,
  );
}

/**
 * Validates and normalizes umbrella plugin options. Idempotent on already-resolved objects.
 *
 * @param {MeetReactNativePluginOptions} [options={}]
 */
function resolveOptions(options = {}) {
  if (options && typeof options === "object" && options[RESOLVED_SYMBOL] === true) {
    return options;
  }
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("@scriptechn/meet-react-native: options must be an object");
  }

  const mediaEngine = options.mediaEngine === undefined ? "nitro" : options.mediaEngine;
  if (typeof mediaEngine !== "string" || !MEDIA_ENGINES.has(mediaEngine)) {
    throw new Error(
      `@scriptechn/meet-react-native: mediaEngine must be one of ${[...MEDIA_ENGINES].join(", ")} (received ${String(mediaEngine)})`,
    );
  }

  const enableNoiseSuppression =
    options.enableNoiseSuppression === undefined
      ? mediaEngine === "nitro"
      : assertBooleanOption(options.enableNoiseSuppression, "enableNoiseSuppression");

  const camera = resolvePermissionOption(
    options.cameraPermission,
    DEFAULT_CAMERA_PERMISSION,
    "cameraPermission",
  );
  const microphone = resolvePermissionOption(
    options.microphonePermission,
    DEFAULT_MICROPHONE_PERMISSION,
    "microphonePermission",
  );

  let callKitEnabled;
  let callKitOptions;
  let callKitExplicit;
  if (options.callKit === undefined) {
    callKitEnabled = true;
    callKitOptions = {};
    callKitExplicit = false;
  } else if (options.callKit === false) {
    callKitEnabled = false;
    callKitOptions = null;
    callKitExplicit = false;
  } else if (options.callKit === true) {
    callKitEnabled = true;
    callKitOptions = {};
    callKitExplicit = true;
  } else if (
    options.callKit !== null &&
    typeof options.callKit === "object" &&
    !Array.isArray(options.callKit)
  ) {
    callKitEnabled = true;
    callKitOptions = { ...options.callKit };
    callKitExplicit = true;
  } else {
    throw new TypeError("@scriptechn/meet-react-native: callKit must be a boolean or options object");
  }

  const enableBackgroundAudio =
    options.enableBackgroundAudio === undefined
      ? true
      : assertBooleanOption(options.enableBackgroundAudio, "enableBackgroundAudio");

  const enableVoipBackgroundMode =
    options.enableVoipBackgroundMode === undefined
      ? Boolean(callKitEnabled && callKitOptions?.enableVoipPush === true)
      : assertBooleanOption(options.enableVoipBackgroundMode, "enableVoipBackgroundMode");

  const iosDeploymentTarget =
    options.iosDeploymentTarget === undefined
      ? DEFAULT_IOS_DEPLOYMENT_TARGET
      : String(options.iosDeploymentTarget).trim();
  if (!VERSION_PATTERN.test(iosDeploymentTarget)) {
    throw new RangeError(
      `@scriptechn/meet-react-native: iosDeploymentTarget must be a numeric version like "16.4" (received "${iosDeploymentTarget}")`,
    );
  }

  const androidMinSdkVersion =
    options.androidMinSdkVersion === undefined
      ? DEFAULT_ANDROID_MIN_SDK_VERSION
      : options.androidMinSdkVersion;
  if (!Number.isInteger(androidMinSdkVersion) || androidMinSdkVersion < 1) {
    throw new RangeError(
      `@scriptechn/meet-react-native: androidMinSdkVersion must be a positive integer (received ${String(androidMinSdkVersion)})`,
    );
  }

  const enableAndroidPrefab =
    options.enableAndroidPrefab === undefined
      ? mediaEngine === "nitro"
      : assertBooleanOption(options.enableAndroidPrefab, "enableAndroidPrefab");

  const enableBluetoothAudio =
    options.enableBluetoothAudio === undefined
      ? true
      : assertBooleanOption(options.enableBluetoothAudio, "enableBluetoothAudio");

  if (
    options.noiseSuppression !== undefined &&
    (options.noiseSuppression === null ||
      typeof options.noiseSuppression !== "object" ||
      Array.isArray(options.noiseSuppression))
  ) {
    throw new TypeError("@scriptechn/meet-react-native: noiseSuppression must be an object");
  }
  const noiseSuppression = { ...(options.noiseSuppression ?? {}) };

  const resolved = {
    mediaEngine,
    enableNoiseSuppression,
    cameraPermission: camera.value,
    microphonePermission: microphone.value,
    enableBackgroundAudio,
    enableVoipBackgroundMode,
    iosDeploymentTarget,
    androidMinSdkVersion,
    enableAndroidPrefab,
    enableBluetoothAudio,
    callKitEnabled,
    callKitOptions,
    noiseSuppression,
  };

  Object.defineProperties(resolved, {
    [RESOLVED_SYMBOL]: { value: true, enumerable: false },
    _explicitCameraPermission: { value: camera.explicit, enumerable: false },
    _explicitMicrophonePermission: { value: microphone.explicit, enumerable: false },
    _callKitExplicit: { value: callKitExplicit, enumerable: false },
  });

  return resolved;
}

function compareVersions(a, b) {
  const partsA = String(a).trim().split(".").map((n) => Number.parseInt(n, 10) || 0);
  const partsB = String(b).trim().split(".").map((n) => Number.parseInt(n, 10) || 0);
  const maxLength = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLength; i += 1) {
    const left = partsA[i] ?? 0;
    const right = partsB[i] ?? 0;
    if (left < right) return -1;
    if (left > right) return 1;
  }
  return 0;
}

function isModuleNotFoundError(error, specifier) {
  if (!error || typeof error !== "object") return false;
  const code = error.code;
  if (code !== "MODULE_NOT_FOUND" && code !== "ERR_MODULE_NOT_FOUND") {
    return false;
  }
  if (!specifier) return true;
  return typeof error.message === "string" ? error.message.includes(specifier) : true;
}

function tryLoadPlugin(specifier, fallbackFilePath) {
  try {
    const loaded = require(specifier);
    return typeof loaded === "function" ? loaded : loaded?.default ?? null;
  } catch (error) {
    if (!isModuleNotFoundError(error, specifier)) {
      throw error;
    }
  }

  if (fallbackFilePath && fs.existsSync(fallbackFilePath)) {
    const loaded = require(fallbackFilePath);
    return typeof loaded === "function" ? loaded : loaded?.default ?? null;
  }

  return null;
}

function loadNitroWebRTCPlugin() {
  return tryLoadPlugin("@scriptechn/react-native-nitro-webrtc/app.plugin.js");
}

function loadNoiseSuppressionPlugin() {
  return tryLoadPlugin("@scriptechn/react-native-nitro-webrtc-noise-suppression/app.plugin.js");
}

function loadCallKitPlugin() {
  return tryLoadPlugin(
    "@scriptechn/meet-react-native-callkit/app.plugin.js",
    path.resolve(__dirname, "..", "react-native-callkit", "app.plugin.js"),
  );
}

function loadExpoConfigPlugins() {
  try {
    return require("expo/config-plugins");
  } catch (expoErr) {
    try {
      return require("@expo/config-plugins");
    } catch {
      const error = new Error(
        "@scriptechn/meet-react-native: could not load 'expo/config-plugins' or '@expo/config-plugins'. Install Expo before running prebuild.",
      );
      error.cause = expoErr;
      throw error;
    }
  }
}

/**
 * Returns WebRTC Android permissions for the given options (excluding CallKit permissions).
 *
 * @param {MeetReactNativePluginOptions} [options={}]
 * @returns {string[]}
 */
function webrtcAndroidPermissions(options = {}) {
  const resolved = resolveOptions(options);
  const permissions = [
    "android.permission.INTERNET",
    "android.permission.ACCESS_NETWORK_STATE",
  ];
  if (resolved.cameraPermission !== false) {
    permissions.push("android.permission.CAMERA");
  }
  if (resolved.microphonePermission !== false) {
    permissions.push("android.permission.RECORD_AUDIO");
  }
  permissions.push("android.permission.MODIFY_AUDIO_SETTINGS");
  if (resolved.enableBluetoothAudio) {
    permissions.push("android.permission.BLUETOOTH_CONNECT");
  }
  permissions.push("android.permission.WAKE_LOCK");
  return permissions;
}

function webrtcAndroidFeatures(options = {}) {
  const resolved = resolveOptions(options);
  if (resolved.cameraPermission === false) {
    return [];
  }
  return [
    { "android:name": "android.hardware.camera", "android:required": "false" },
    { "android:name": "android.hardware.camera.autofocus", "android:required": "false" },
  ];
}

function applyWebRTCInfoPlistConfig(infoPlist, resolved) {
  if (resolved.cameraPermission !== false) {
    if (resolved._explicitCameraPermission || !infoPlist.NSCameraUsageDescription) {
      infoPlist.NSCameraUsageDescription = resolved.cameraPermission;
    }
  }

  if (resolved.microphonePermission !== false) {
    if (resolved._explicitMicrophonePermission || !infoPlist.NSMicrophoneUsageDescription) {
      infoPlist.NSMicrophoneUsageDescription = resolved.microphonePermission;
    }
  }

  if (resolved.enableBackgroundAudio || resolved.enableVoipBackgroundMode) {
    const existing = Array.isArray(infoPlist.UIBackgroundModes) ? infoPlist.UIBackgroundModes : [];
    const modes = new Set(existing);
    if (resolved.enableBackgroundAudio) {
      modes.add("audio");
    }
    if (resolved.enableVoipBackgroundMode) {
      modes.add("voip");
    }
    infoPlist.UIBackgroundModes = [...modes];
  }

  return infoPlist;
}

function applyWebRTCAndroidManifestConfig(androidManifest, resolved) {
  androidManifest.manifest = androidManifest.manifest ?? {};
  const manifest = androidManifest.manifest;

  manifest["uses-permission"] = Array.isArray(manifest["uses-permission"])
    ? manifest["uses-permission"]
    : [];
  for (const permission of webrtcAndroidPermissions(resolved)) {
    if (!manifest["uses-permission"].some((item) => item?.$?.["android:name"] === permission)) {
      manifest["uses-permission"].push({ $: { "android:name": permission } });
    }
  }

  const features = webrtcAndroidFeatures(resolved);
  if (features.length > 0) {
    manifest["uses-feature"] = Array.isArray(manifest["uses-feature"])
      ? manifest["uses-feature"]
      : [];
    for (const feature of features) {
      const featureName = feature["android:name"];
      if (!manifest["uses-feature"].some((item) => item?.$?.["android:name"] === featureName)) {
        manifest["uses-feature"].push({ $: { ...feature } });
      }
    }
  }

  return androidManifest;
}

function upsertGradleProperty(gradleProperties, key, value) {
  let keptFirst = false;
  for (let i = 0; i < gradleProperties.length; ) {
    const item = gradleProperties[i];
    if (item && item.type === "property" && item.key === key) {
      if (!keptFirst) {
        item.value = String(value);
        keptFirst = true;
        i += 1;
      } else {
        gradleProperties.splice(i, 1);
      }
    } else {
      i += 1;
    }
  }
  if (!keptFirst) {
    gradleProperties.push({ type: "property", key, value: String(value) });
  }
}

/**
 * Pure Android `gradle.properties` transformation (WebRTC + Prefab + optional noise suppression).
 *
 * @param {Array<{ type: string, key?: string, value?: string }>} gradleProperties
 * @param {MeetReactNativePluginOptions} [options={}]
 */
function applyGradlePropertiesConfig(gradleProperties, options = {}) {
  const resolved = resolveOptions(options);
  const needsPrefab =
    resolved.enableAndroidPrefab ||
    (resolved.mediaEngine === "nitro" && resolved.enableNoiseSuppression);

  if (needsPrefab) {
    upsertGradleProperty(gradleProperties, "android.buildFeatures.prefab", "true");
  }

  const existingMinSdk = gradleProperties.find(
    (item) => item && item.type === "property" && item.key === "android.minSdkVersion",
  );
  const parsedExisting = existingMinSdk ? Number.parseInt(String(existingMinSdk.value), 10) : NaN;
  const targetMinSdk =
    Number.isInteger(parsedExisting) && parsedExisting >= resolved.androidMinSdkVersion
      ? parsedExisting
      : resolved.androidMinSdkVersion;
  upsertGradleProperty(gradleProperties, "android.minSdkVersion", String(targetMinSdk));

  if (resolved.mediaEngine === "nitro" && resolved.enableNoiseSuppression) {
    if (resolved.noiseSuppression.disableDeepFilterNet === true) {
      upsertGradleProperty(gradleProperties, "nitroDeepFilterNetDisabled", "true");
    }
    if (
      typeof resolved.noiseSuppression.androidLibDir === "string" &&
      resolved.noiseSuppression.androidLibDir.trim().length > 0
    ) {
      upsertGradleProperty(
        gradleProperties,
        "nitroDeepFilterNetLibDir",
        resolved.noiseSuppression.androidLibDir.trim(),
      );
    }
  }

  return gradleProperties;
}

/**
 * Pure iOS `Podfile.properties.json` transformation.
 *
 * @param {Record<string, string>} podfileProperties
 * @param {MeetReactNativePluginOptions} [options={}]
 */
function applyPodfilePropertiesConfig(podfileProperties, options = {}) {
  const resolved = resolveOptions(options);
  const current = podfileProperties["ios.deploymentTarget"];
  if (
    !current ||
    !VERSION_PATTERN.test(String(current).trim()) ||
    compareVersions(String(current), resolved.iosDeploymentTarget) < 0
  ) {
    podfileProperties["ios.deploymentTarget"] = resolved.iosDeploymentTarget;
  }
  return podfileProperties;
}

function applyXcodeDeploymentTargetConfig(xcodeProject, options = {}) {
  const resolved = resolveOptions(options);
  if (!xcodeProject || typeof xcodeProject.pbxXCBuildConfigurationSection !== "function") {
    return xcodeProject;
  }

  const configurations = xcodeProject.pbxXCBuildConfigurationSection();
  if (!configurations || typeof configurations !== "object") {
    return xcodeProject;
  }

  for (const entry of Object.values(configurations)) {
    const buildSettings = entry && typeof entry === "object" ? entry.buildSettings : null;
    const rawTarget = buildSettings?.IPHONEOS_DEPLOYMENT_TARGET;
    if (typeof rawTarget !== "string") continue;

    const isQuoted = rawTarget.startsWith('"') && rawTarget.endsWith('"');
    const unquoted = isQuoted ? rawTarget.slice(1, -1) : rawTarget;
    if (
      VERSION_PATTERN.test(unquoted.trim()) &&
      compareVersions(unquoted, resolved.iosDeploymentTarget) < 0
    ) {
      buildSettings.IPHONEOS_DEPLOYMENT_TARGET = isQuoted
        ? `"${resolved.iosDeploymentTarget}"`
        : resolved.iosDeploymentTarget;
    }
  }

  return xcodeProject;
}

/**
 * Pure composed iOS `Info.plist` transformation (WebRTC + CallKit when enabled).
 *
 * @param {Record<string, any>} infoPlist
 * @param {MeetReactNativePluginOptions} [options={}]
 * @param {Record<string, any>} [expoConfig]
 */
function applyInfoPlistConfig(infoPlist, options = {}, expoConfig) {
  const resolved = resolveOptions(options);
  applyWebRTCInfoPlistConfig(infoPlist, resolved);

  if (resolved.callKitEnabled) {
    const callKitPlugin = loadCallKitPlugin();
    if (callKitPlugin?._internal?.applyInfoPlist && callKitPlugin?._internal?.resolveOptions) {
      const resolvedCallKit = callKitPlugin._internal.resolveOptions(resolved.callKitOptions ?? {});
      const broadcast =
        expoConfig && callKitPlugin._internal.resolveBroadcastOptions
          ? callKitPlugin._internal.resolveBroadcastOptions(expoConfig, resolvedCallKit)
          : null;
      callKitPlugin._internal.applyInfoPlist(infoPlist, resolvedCallKit, broadcast);
    }
  }

  return infoPlist;
}

/**
 * Pure composed Android `AndroidManifest.xml` transformation (WebRTC + CallKit when enabled).
 *
 * @param {{ manifest?: Record<string, any> }} androidManifest
 * @param {MeetReactNativePluginOptions} [options={}]
 * @param {(manifest: any) => any} [getMainApplication]
 */
function applyAndroidManifestConfig(androidManifest, options = {}, getMainApplication) {
  const resolved = resolveOptions(options);
  applyWebRTCAndroidManifestConfig(androidManifest, resolved);

  if (resolved.callKitEnabled) {
    const callKitPlugin = loadCallKitPlugin();
    if (callKitPlugin?._internal?.applyAndroidManifest && callKitPlugin?._internal?.resolveOptions) {
      const resolvedCallKit = callKitPlugin._internal.resolveOptions(resolved.callKitOptions ?? {});
      const resolveApp =
        typeof getMainApplication === "function"
          ? getMainApplication
          : (doc) => {
              doc.manifest.application =
                Array.isArray(doc.manifest.application) && doc.manifest.application.length > 0
                  ? doc.manifest.application
                  : [{ $: {} }];
              return doc.manifest.application[0];
            };
      callKitPlugin._internal.applyAndroidManifest(androidManifest, resolvedCallKit, resolveApp);
    }
  }

  return androidManifest;
}

function buildNitroPluginOptions(resolved) {
  const forwarded = {
    enableBackgroundAudio: resolved.enableBackgroundAudio,
    enableVoipBackgroundMode: resolved.enableVoipBackgroundMode,
    iosDeploymentTarget: resolved.iosDeploymentTarget,
    androidMinSdkVersion: resolved.androidMinSdkVersion,
    enableAndroidPrefab: resolved.enableAndroidPrefab,
    enableBluetoothAudio: resolved.enableBluetoothAudio,
  };
  if (resolved._explicitCameraPermission) {
    forwarded.cameraPermission = resolved.cameraPermission;
  }
  if (resolved._explicitMicrophonePermission) {
    forwarded.microphonePermission = resolved.microphonePermission;
  }
  return forwarded;
}

function applyBuiltInWebRTCMods(config, resolved) {
  const {
    withAndroidManifest,
    withGradleProperties,
    withInfoPlist,
    withPodfileProperties,
    withXcodeProject,
  } = loadExpoConfigPlugins();

  config = withInfoPlist(config, (modConfig) => {
    applyWebRTCInfoPlistConfig(modConfig.modResults, resolved);
    return modConfig;
  });

  config = withAndroidManifest(config, (modConfig) => {
    applyWebRTCAndroidManifestConfig(modConfig.modResults, resolved);
    return modConfig;
  });

  config = withGradleProperties(config, (modConfig) => {
    applyGradlePropertiesConfig(modConfig.modResults, resolved);
    return modConfig;
  });

  if (typeof withPodfileProperties === "function") {
    config = withPodfileProperties(config, (modConfig) => {
      applyPodfilePropertiesConfig(modConfig.modResults, resolved);
      return modConfig;
    });
  }

  if (typeof withXcodeProject === "function") {
    config = withXcodeProject(config, (modConfig) => {
      applyXcodeDeploymentTargetConfig(modConfig.modResults, resolved);
      return modConfig;
    });
  }

  return config;
}

/**
 * Umbrella Expo CNG config plugin for `@scriptechn/meet-react-native`.
 *
 * @param {Record<string, any>} config
 * @param {MeetReactNativePluginOptions} [options={}]
 * @returns {Record<string, any>}
 */
function withMeetReactNative(config, options = {}) {
  const resolved = resolveOptions(options);

  // 1. WebRTC engine configuration (delegate to @scriptechn/react-native-nitro-webrtc when installed)
  const nitroPlugin = resolved.mediaEngine === "nitro" ? loadNitroWebRTCPlugin() : null;
  if (nitroPlugin) {
    config = nitroPlugin(config, buildNitroPluginOptions(resolved));
  } else {
    config = applyBuiltInWebRTCMods(config, resolved);
  }

  // 2. DeepFilterNet3 Noise Suppression plugin (when Nitro engine + noise suppression enabled)
  if (resolved.mediaEngine === "nitro" && resolved.enableNoiseSuppression) {
    const noiseSuppressionPlugin = loadNoiseSuppressionPlugin();
    if (noiseSuppressionPlugin) {
      config = noiseSuppressionPlugin(config, resolved.noiseSuppression);
    } else if (nitroPlugin) {
      // Ensure Prefab and any explicit noise suppression flags are still applied even if the
      // noise-suppression package plugin is not installed alongside Nitro core.
      const { withGradleProperties } = loadExpoConfigPlugins();
      config = withGradleProperties(config, (modConfig) => {
        applyGradlePropertiesConfig(modConfig.modResults, resolved);
        return modConfig;
      });
    }
  }

  // 3. CallKit / Core Telecom delegation
  if (resolved.callKitEnabled) {
    const callKitPlugin = loadCallKitPlugin();
    if (callKitPlugin) {
      config = callKitPlugin(config, resolved.callKitOptions ?? {});
    } else if (resolved._callKitExplicit) {
      throw new Error(
        "@scriptechn/meet-react-native: callKit was enabled, but '@scriptechn/meet-react-native-callkit' is not installed. Install it or set `callKit: false`.",
      );
    }
  }

  return config;
}

withMeetReactNative.default = withMeetReactNative;
withMeetReactNative.withMeetReactNative = withMeetReactNative;
withMeetReactNative.resolveOptions = resolveOptions;
withMeetReactNative.applyInfoPlistConfig = applyInfoPlistConfig;
withMeetReactNative.applyAndroidManifestConfig = applyAndroidManifestConfig;
withMeetReactNative.applyGradlePropertiesConfig = applyGradlePropertiesConfig;
withMeetReactNative.applyPodfilePropertiesConfig = applyPodfilePropertiesConfig;
withMeetReactNative.applyXcodeDeploymentTargetConfig = applyXcodeDeploymentTargetConfig;
withMeetReactNative.DEFAULT_CAMERA_PERMISSION = DEFAULT_CAMERA_PERMISSION;
withMeetReactNative.DEFAULT_MICROPHONE_PERMISSION = DEFAULT_MICROPHONE_PERMISSION;
withMeetReactNative.DEFAULT_IOS_DEPLOYMENT_TARGET = DEFAULT_IOS_DEPLOYMENT_TARGET;
withMeetReactNative.DEFAULT_ANDROID_MIN_SDK_VERSION = DEFAULT_ANDROID_MIN_SDK_VERSION;
withMeetReactNative._internal = {
  resolveOptions,
  compareVersions,
  webrtcAndroidPermissions,
  webrtcAndroidFeatures,
  applyWebRTCInfoPlistConfig,
  applyWebRTCAndroidManifestConfig,
  applyInfoPlistConfig,
  applyAndroidManifestConfig,
  applyGradlePropertiesConfig,
  applyPodfilePropertiesConfig,
  applyXcodeDeploymentTargetConfig,
  buildNitroPluginOptions,
  loadNitroWebRTCPlugin,
  loadNoiseSuppressionPlugin,
  loadCallKitPlugin,
  loadExpoConfigPlugins,
};

module.exports = withMeetReactNative;
