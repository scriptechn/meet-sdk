/**
 * Expo config plugin for @scriptechn/meet-react-native-callkit.
 *
 * Every host-specific value — notification channels, labels, adapter class, App
 * Group, extension identifiers — is an option here (and can be overridden at
 * runtime with `callKit.configure()`). Nothing app-specific is baked in.
 *
 * ```js
 * // app.config.js
 * plugins: [
 *   ["@scriptechn/meet-react-native-callkit", {
 *     enableVoipPush: true,            // Flow B (ringing). Default false: scheduled visits only.
 *     enableScreenBroadcast: false,    // iOS broadcast extension + Android media projection.
 *     channelName: "Visit calls",
 *     nativeAdapterClass: { ios: "VisitCallAdapter", android: "com.acme.visits.VisitCallAdapter" },
 *     iosAppGroup: "group.com.acme.visits",
 *   }],
 * ]
 * ```
 */
const fs = require("node:fs");
const path = require("node:path");

const MODULE_DIRECTORY = __dirname;

const IOS_CONFIG_INFO_KEY = "MeetCallKit";
const ANDROID_CONFIG_METADATA_KEY = "com.scriptechn.meet.callkit.CONFIG";
const ANDROID_PACKAGE = "com.scriptechn.meet.callkit";
const IOS_INJECTED_DIRECTORY = "MeetCallKitInjected";

/** Info.plist keys react-native-webrtc also reads to find the broadcast plumbing. */
const IOS_WEBRTC_APP_GROUP_KEY = "RTCAppGroupIdentifier";
const IOS_WEBRTC_EXTENSION_KEY = "RTCScreenSharingExtension";
/** Read by MeetScreenBroadcastHandler from the extension's own Info.plist. */
const IOS_BROADCAST_APP_GROUP_KEY = "MeetCallKitAppGroupIdentifier";

const IOS_BROADCAST_SOURCES = [
  "MeetScreenBroadcastHandler.swift",
  "MeetScreenBroadcastSampleUploader.swift",
  "MeetScreenBroadcastSocketConnection.swift",
];

const HANDLE_TYPES = new Set(["generic", "phoneNumber", "emailAddress"]);

/** Option keys forwarded verbatim into both native configurations. */
const SHARED_CONFIG_KEYS = [
  "fallbackDisplayName",
  "fallbackHandle",
  "ringingTimeoutSeconds",
  "cancellationMemorySeconds",
  "useDefaultPayloadAdapter",
];
const IOS_CONFIG_KEYS = [
  "handleType",
  "includesCallsInRecents",
  "supportsVideo",
  "maximumCallGroups",
  "iconTemplateImageName",
  "ringtoneSound",
  "rtcClassPrefix",
];
const ANDROID_CONFIG_KEYS = ["accentColor", "notificationIcon"];

/**
 * Validates options and splits them into the iOS Info.plist dictionary and the
 * Android meta-data JSON. Pure, so it is unit-tested without Expo installed.
 */
function resolveOptions(options = {}) {
  if (options === null || typeof options !== "object") throw new TypeError("meet-callkit: options must be an object");

  const enableVoipPush = options.enableVoipPush === true;
  const enableScreenBroadcast = options.enableScreenBroadcast === true;

  if (options.handleType !== undefined && !HANDLE_TYPES.has(options.handleType)) {
    throw new Error(`meet-callkit: handleType must be one of ${[...HANDLE_TYPES].join(", ")}`);
  }

  const adapter =
    typeof options.nativeAdapterClass === "string"
      ? { ios: options.nativeAdapterClass, android: options.nativeAdapterClass }
      : { ...(options.nativeAdapterClass ?? {}) };

  const labels = { ...(options.labels ?? {}) };
  for (const [key, value] of Object.entries(labels)) {
    if (typeof value !== "string") throw new TypeError(`meet-callkit: labels.${key} must be a string`);
  }

  const channels = options.channels ?? {};
  const pick = (keys) => Object.fromEntries(keys.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));

  const ios = {
    ...pick(SHARED_CONFIG_KEYS),
    ...pick(IOS_CONFIG_KEYS),
    ...labels,
    enableVoipPush,
    enableScreenBroadcast,
  };
  if (adapter.ios) ios.nativeAdapterClass = adapter.ios;

  const android = {
    ...pick(SHARED_CONFIG_KEYS),
    ...pick(ANDROID_CONFIG_KEYS),
    ...labels,
    enableVoipPush,
    enableScreenBroadcast,
  };
  if (adapter.android) android.nativeAdapterClass = adapter.android;
  const incomingChannelName = channels.incomingName ?? options.channelName;
  if (incomingChannelName) android.incomingChannelName = incomingChannelName;
  if (channels.incomingId) android.incomingChannelId = channels.incomingId;
  if (channels.ongoingId) android.ongoingChannelId = channels.ongoingId;
  if (channels.ongoingName) android.ongoingChannelName = channels.ongoingName;

  return {
    enableVoipPush,
    enableScreenBroadcast,
    iosAppGroup: options.iosAppGroup,
    iosApsEnvironment: options.iosApsEnvironment,
    iosSceneDelegateClass: options.iosSceneDelegateClass,
    iosScreenBroadcast: options.iosScreenBroadcast ?? {},
    iosSourceFiles: options.iosSourceFiles ?? [],
    androidSourceFiles: options.androidSourceFiles ?? [],
    ios,
    android,
  };
}

/** Android permissions, gated by the flows the host enables. */
function androidPermissions(resolved) {
  const permissions = [
    "android.permission.MANAGE_OWN_CALLS",
    "android.permission.FOREGROUND_SERVICE",
    // Android 14+: the `phoneCall` foreground service that carries the ongoing
    // CallStyle notification (and keeps audio alive in the background), plus its
    // `microphone` and `camera` types, without which a backgrounded app's
    // capture is silenced. See CallForegroundService.
    "android.permission.FOREGROUND_SERVICE_PHONE_CALL",
    "android.permission.FOREGROUND_SERVICE_MICROPHONE",
    "android.permission.FOREGROUND_SERVICE_CAMERA",
    "android.permission.POST_NOTIFICATIONS",
    // Lets IncomingCallActivity hide other apps' overlays while it is on screen.
    "android.permission.HIDE_OVERLAY_WINDOWS",
  ];

  // Full-screen intents are restricted by Play policy to calling apps; only a
  // host that rings (Flow B) asks for it.
  if (resolved.enableVoipPush) permissions.push("android.permission.USE_FULL_SCREEN_INTENT");
  if (resolved.enableScreenBroadcast) permissions.push("android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION");

  return permissions;
}

/**
 * Normalises the broadcast-extension options. Returns null when screen sharing
 * is not enabled, which leaves the iOS build untouched.
 */
function resolveBroadcastOptions(config, resolved) {
  if (!resolved.enableScreenBroadcast) return null;

  const broadcast = resolved.iosScreenBroadcast;
  const appGroupIdentifier = broadcast.appGroupIdentifier ?? resolved.iosAppGroup;

  if (!appGroupIdentifier) {
    throw new Error("meet-callkit: enableScreenBroadcast requires iosAppGroup (an App Group shared with the extension).");
  }

  const applicationBundleIdentifier = config.ios?.bundleIdentifier;
  if (!applicationBundleIdentifier) {
    throw new Error("meet-callkit: enableScreenBroadcast requires ios.bundleIdentifier to be set.");
  }

  const targetName = broadcast.targetName ?? "MeetScreenBroadcast";

  return {
    appGroupIdentifier,
    targetName,
    // What ReplayKit shows in the system picker. Not the Xcode target name.
    displayName: broadcast.displayName ?? config.name ?? targetName,
    bundleIdentifier: broadcast.bundleIdentifier ?? `${applicationBundleIdentifier}.${targetName}`,
    buildNumber: broadcast.buildNumber ?? config.ios?.buildNumber ?? "1",
    deploymentTarget: broadcast.deploymentTarget ?? config.ios?.deploymentTarget ?? "16.4",
    marketingVersion: broadcast.marketingVersion ?? config.version ?? "1.0",
  };
}

function addPermissions(manifest, permissions) {
  manifest["uses-permission"] = manifest["uses-permission"] ?? [];
  for (const permission of permissions) {
    if (!manifest["uses-permission"].some((item) => item.$?.["android:name"] === permission)) {
      manifest["uses-permission"].push({ $: { "android:name": permission } });
    }
  }
}

function upsertByName(list, name, entry) {
  const filtered = (list ?? []).filter((item) => item.$?.["android:name"] !== name);
  filtered.push(entry);
  return filtered;
}

/** Applies the Android manifest changes to a parsed manifest. Pure apart from its argument. */
function applyAndroidManifest(androidManifest, resolved, getMainApplication) {
  const manifest = androidManifest.manifest;
  addPermissions(manifest, androidPermissions(resolved));

  const application = getMainApplication(androidManifest);

  application["meta-data"] = upsertByName(application["meta-data"], ANDROID_CONFIG_METADATA_KEY, {
    $: { "android:name": ANDROID_CONFIG_METADATA_KEY, "android:value": JSON.stringify(resolved.android) },
  });

  // The ongoing call notification has to be a foreground-service notification:
  // since Android 13 the platform rejects a CallStyle notification that is
  // neither that nor carrying a full-screen intent.
  application.service = upsertByName(application.service, `${ANDROID_PACKAGE}.CallForegroundService`, {
    $: {
      "android:name": `${ANDROID_PACKAGE}.CallForegroundService`,
      "android:exported": "false",
      "android:foregroundServiceType": "phoneCall|microphone|camera",
    },
  });

  application.activity = upsertByName(application.activity, `${ANDROID_PACKAGE}.IncomingCallActivity`, {
    $: {
      "android:name": `${ANDROID_PACKAGE}.IncomingCallActivity`,
      "android:exported": "false",
      "android:excludeFromRecents": "true",
      "android:launchMode": "singleInstance",
      "android:showWhenLocked": "true",
      "android:taskAffinity": "",
      "android:turnScreenOn": "true",
      "android:theme": "@android:style/Theme.Material.NoActionBar.Fullscreen",
    },
  });

  application.receiver = upsertByName(application.receiver, `${ANDROID_PACKAGE}.CallNotificationActionReceiver`, {
    $: { "android:name": `${ANDROID_PACKAGE}.CallNotificationActionReceiver`, "android:exported": "false" },
  });

  return androidManifest;
}

/** Applies the Info.plist changes. Pure apart from its argument. */
function applyInfoPlist(infoPlist, resolved, broadcast) {
  infoPlist[IOS_CONFIG_INFO_KEY] = { ...(infoPlist[IOS_CONFIG_INFO_KEY] ?? {}), ...resolved.ios };

  // PushKit needs the `voip` background mode. It is only added when VoIP push is
  // enabled — App Review rejects an unused voip mode — and never removed, in
  // case another library of the host declares it.
  const modes = new Set(infoPlist.UIBackgroundModes ?? []);
  if (resolved.enableVoipPush) modes.add("voip");
  // Keeps the call's audio alive in the background for both flows.
  modes.add("audio");
  infoPlist.UIBackgroundModes = [...modes];

  if (broadcast) {
    infoPlist[IOS_WEBRTC_APP_GROUP_KEY] = broadcast.appGroupIdentifier;
    infoPlist[IOS_WEBRTC_EXTENSION_KEY] = broadcast.bundleIdentifier;
  }

  if (resolved.iosSceneDelegateClass) {
    const configurations =
      infoPlist.UIApplicationSceneManifest?.UISceneConfigurations?.UIWindowSceneSessionRoleApplication;
    if (!configurations?.length) {
      throw new Error("meet-callkit: iosSceneDelegateClass needs a UIApplicationSceneManifest in Info.plist");
    }
    configurations[0].UISceneDelegateClassName = resolved.iosSceneDelegateClass;
  }

  return infoPlist;
}

/**
 * Injects the PushKit bootstrap at the top of `didFinishLaunchingWithOptions`.
 * A terminated-app VoIP push must create its PKPushRegistry before React Native
 * starts; Expo app-delegate subscribers run too late for that.
 */
function injectVoipBootstrap(source) {
  if (!/^(internal )?import MeetCallKit$/m.test(source)) {
    const marker = source.indexOf("\n\n@main");
    if (marker === -1) throw new Error("meet-callkit: unable to locate the generated AppDelegate import block");
    source = `${source.slice(0, marker)}\ninternal import MeetCallKit${source.slice(marker)}`;
  }

  if (!source.includes("MeetCallKitBootstrap.startVoipPushRegistry()")) {
    const methodPattern = /(didFinishLaunchingWithOptions[\s\S]*?\)\s*->\s*Bool\s*\{)/;
    if (!methodPattern.test(source)) {
      throw new Error("meet-callkit: unable to locate didFinishLaunchingWithOptions in AppDelegate.swift");
    }
    source = source.replace(methodPattern, "$1\n    MeetCallKitBootstrap.startVoipPushRegistry()");
  }

  return source;
}

function withMeetCallKit(config, options = {}) {
  const {
    withAndroidManifest,
    withDangerousMod,
    withEntitlementsPlist,
    withInfoPlist,
    withXcodeProject,
    AndroidConfig,
  } = require("expo/config-plugins");

  const resolved = resolveOptions(options);
  const broadcast = resolveBroadcastOptions(config, resolved);

  config = withAndroidManifest(config, (modConfig) => {
    applyAndroidManifest(modConfig.modResults, resolved, (manifest) =>
      AndroidConfig.Manifest.getMainApplicationOrThrow(manifest),
    );
    return modConfig;
  });

  config = withInfoPlist(config, (modConfig) => {
    applyInfoPlist(modConfig.modResults, resolved, broadcast);
    return modConfig;
  });

  if (resolved.enableVoipPush || resolved.iosApsEnvironment || broadcast) {
    config = withEntitlementsPlist(config, (modConfig) => {
      if (resolved.iosApsEnvironment) modConfig.modResults["aps-environment"] = resolved.iosApsEnvironment;
      if (broadcast) {
        const existing = modConfig.modResults["com.apple.security.application-groups"] ?? [];
        modConfig.modResults["com.apple.security.application-groups"] = [
          ...new Set([...existing, broadcast.appGroupIdentifier]),
        ];
      }
      return modConfig;
    });
  }

  if (resolved.enableVoipPush) {
    config = withDangerousMod(config, [
      "ios",
      (modConfig) => {
        const appDelegatePath = path.join(
          modConfig.modRequest.platformProjectRoot,
          modConfig.modRequest.projectName,
          "AppDelegate.swift",
        );
        if (fs.existsSync(appDelegatePath)) {
          fs.writeFileSync(appDelegatePath, injectVoipBootstrap(fs.readFileSync(appDelegatePath, "utf8")));
        }
        return modConfig;
      },
    ]);
  }

  if (resolved.androidSourceFiles.length) {
    config = withDangerousMod(config, [
      "android",
      (modConfig) => {
        copyAndroidSources(
          modConfig.modRequest.projectRoot,
          modConfig.modRequest.platformProjectRoot,
          resolved.androidSourceFiles,
        );
        return modConfig;
      },
    ]);
  }

  if (broadcast) {
    config = withEasAppExtension(config, broadcast);
    config = withDangerousMod(config, [
      "ios",
      (modConfig) => {
        writeIosScreenBroadcastExtension(modConfig, broadcast);
        return modConfig;
      },
    ]);
  }

  return withXcodeProject(config, (modConfig) => {
    copyIosSources(modConfig, resolved.iosSourceFiles);
    if (broadcast) addIosScreenBroadcastTarget(modConfig, broadcast);
    return modConfig;
  });
}

// MARK: - Screen broadcast extension

function withEasAppExtension(config, broadcast) {
  const ios = config.extra?.eas?.build?.experimental?.ios ?? {};
  config.extra = {
    ...config.extra,
    eas: {
      ...config.extra?.eas,
      build: {
        ...config.extra?.eas?.build,
        experimental: {
          ...config.extra?.eas?.build?.experimental,
          ios: {
            ...ios,
            appExtensions: [
              ...(ios.appExtensions ?? []).filter((extension) => extension.targetName !== broadcast.targetName),
              {
                targetName: broadcast.targetName,
                bundleIdentifier: broadcast.bundleIdentifier,
                entitlements: { "com.apple.security.application-groups": [broadcast.appGroupIdentifier] },
              },
            ],
          },
        },
      },
    },
  };
  return config;
}

function writeIosScreenBroadcastExtension(modConfig, broadcast) {
  const { default: plist } = require("@expo/plist");
  const targetDirectory = path.join(modConfig.modRequest.platformProjectRoot, broadcast.targetName);

  fs.mkdirSync(targetDirectory, { recursive: true });
  for (const sourceFile of IOS_BROADCAST_SOURCES) {
    fs.copyFileSync(path.join(MODULE_DIRECTORY, "ios", "broadcast", sourceFile), path.join(targetDirectory, sourceFile));
  }

  fs.writeFileSync(
    path.join(targetDirectory, "Info.plist"),
    plist.build({
      CFBundleDevelopmentRegion: "$(DEVELOPMENT_LANGUAGE)",
      CFBundleDisplayName: broadcast.displayName,
      CFBundleExecutable: "$(EXECUTABLE_NAME)",
      CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
      CFBundleInfoDictionaryVersion: "6.0",
      CFBundleName: "$(PRODUCT_NAME)",
      CFBundlePackageType: "XPC!",
      CFBundleShortVersionString: "$(MARKETING_VERSION)",
      CFBundleVersion: "$(CURRENT_PROJECT_VERSION)",
      [IOS_BROADCAST_APP_GROUP_KEY]: broadcast.appGroupIdentifier,
      NSExtension: {
        NSExtensionPointIdentifier: "com.apple.broadcast-services-upload",
        NSExtensionPrincipalClass: "$(PRODUCT_MODULE_NAME).MeetScreenBroadcastHandler",
        RPBroadcastProcessMode: "RPBroadcastProcessModeSampleBuffer",
      },
    }),
  );

  fs.writeFileSync(
    path.join(targetDirectory, `${broadcast.targetName}.entitlements`),
    plist.build({ "com.apple.security.application-groups": [broadcast.appGroupIdentifier] }),
  );
}

function addIosScreenBroadcastTarget(modConfig, broadcast) {
  const { modResults: project } = modConfig;
  const { targetName, bundleIdentifier } = broadcast;

  if (findExistingTarget(project, targetName, bundleIdentifier)) return;

  const targetUuid = project.generateUuid();
  const configurationList = project.addXCConfigurationList(
    screenBroadcastBuildConfigurations(broadcast),
    "Release",
    `Build configuration list for PBXNativeTarget "${targetName}"`,
  );
  const product = project.addProductFile(targetName, {
    basename: `${targetName}.appex`,
    group: "Embed Foundation Extensions",
    explicitFileType: "wrapper.app-extension",
    includeInIndex: 0,
    path: `${targetName}.appex`,
    settings: { ATTRIBUTES: ["RemoveHeadersOnCopy"] },
    sourceTree: "BUILT_PRODUCTS_DIR",
  });

  project.addToPbxNativeTargetSection({
    uuid: targetUuid,
    pbxNativeTarget: {
      isa: "PBXNativeTarget",
      name: targetName,
      productName: targetName,
      productReference: product.fileRef,
      productType: '"com.apple.product-type.app-extension"',
      buildConfigurationList: configurationList.uuid,
      buildPhases: [],
      buildRules: [],
      dependencies: [],
    },
  });
  project.addToPbxProjectSection({ uuid: targetUuid, pbxNativeTarget: { name: targetName } });
  project.hash.project.objects.PBXContainerItemProxy ??= {};
  project.hash.project.objects.PBXTargetDependency ??= {};
  project.addTargetDependency(project.getFirstTarget().uuid, [targetUuid]);
  addTargetAttributes(project, targetUuid);
  project.addFramework("ReplayKit.framework", { target: targetUuid });

  project.addBuildPhase(
    IOS_BROADCAST_SOURCES.map((sourceFile) => path.join(targetName, sourceFile)),
    "PBXSourcesBuildPhase",
    "Meet Screen Broadcast",
    targetUuid,
    "app_extension",
    '""',
  );
  project.addBuildPhase([], "PBXFrameworksBuildPhase", "Meet Screen Broadcast", targetUuid, "app_extension", '""');
  project.addBuildPhase(
    [],
    "PBXCopyFilesBuildPhase",
    "Embed Foundation Extensions",
    project.getFirstTarget().uuid,
    "app_extension",
    '""',
  );

  const copyPhase = project.buildPhaseObject("PBXCopyFilesBuildPhase", "Embed Foundation Extensions", product.target);
  copyPhase.files.push({ value: product.uuid, comment: `${product.basename} in ${product.group}` });
  project.addToPbxBuildFileSection(product);

  const group = project.addPbxGroup(
    [...IOS_BROADCAST_SOURCES, `${targetName}.entitlements`, "Info.plist"],
    targetName,
    targetName,
  );

  if (group.uuid) {
    const groups = project.hash.project.objects.PBXGroup;
    const mainGroup = Object.keys(groups).find((key) => !groups[key].name && !groups[key].path);
    if (mainGroup) project.addToPbxGroup(group.uuid, mainGroup);
  }
}

function findExistingTarget(project, targetName, bundleIdentifier) {
  const target = Object.values(project.pbxNativeTargetSection()).find(
    (candidate) => candidate.name?.replace(/^"(.*)"$/, "$1") === targetName,
  );
  if (!target) return false;

  const configurationList = project.pbxXCConfigurationList()[target.buildConfigurationList];
  const configuration = project.pbxXCBuildConfigurationSection()[configurationList.buildConfigurations[0].value];
  const configured = configuration.buildSettings.PRODUCT_BUNDLE_IDENTIFIER?.replace(/^"(.*)"$/, "$1");

  if (configured !== bundleIdentifier) {
    throw new Error(`meet-callkit: extension ${targetName} already exists with a different bundle identifier.`);
  }
  return true;
}

function addTargetAttributes(project, targetUuid) {
  const projectSection = project.pbxProjectSection()[project.getFirstProject().uuid];
  projectSection.attributes.TargetAttributes = projectSection.attributes.TargetAttributes ?? {};
  projectSection.attributes.TargetAttributes[targetUuid] = {
    CreatedOnToolsVersion: "15.1",
    LastSwiftMigration: 1250,
    ProvisioningStyle: "Automatic",
  };
}

function screenBroadcastBuildConfigurations(broadcast) {
  const { targetName } = broadcast;
  const common = {
    APPLICATION_EXTENSION_API_ONLY: "YES",
    CODE_SIGN_ENTITLEMENTS: `"${targetName}/${targetName}.entitlements"`,
    CODE_SIGN_STYLE: "Automatic",
    CURRENT_PROJECT_VERSION: `"${broadcast.buildNumber}"`,
    GENERATE_INFOPLIST_FILE: "NO",
    INFOPLIST_FILE: `"${targetName}/Info.plist"`,
    IPHONEOS_DEPLOYMENT_TARGET: `"${broadcast.deploymentTarget}"`,
    LD_RUNPATH_SEARCH_PATHS: ['"$(inherited)"', '"@executable_path/Frameworks"', '"@executable_path/../../Frameworks"'],
    MARKETING_VERSION: `"${broadcast.marketingVersion}"`,
    PRODUCT_BUNDLE_IDENTIFIER: `"${broadcast.bundleIdentifier}"`,
    PRODUCT_NAME: '"$(TARGET_NAME)"',
    SKIP_INSTALL: "YES",
    SWIFT_VERSION: "5.0",
    TARGETED_DEVICE_FAMILY: '"1,2"',
  };

  return [
    {
      name: "Debug",
      isa: "XCBuildConfiguration",
      buildSettings: { ...common, DEBUG_INFORMATION_FORMAT: "dwarf", SWIFT_OPTIMIZATION_LEVEL: '"-Onone"' },
    },
    {
      name: "Release",
      isa: "XCBuildConfiguration",
      buildSettings: { ...common, COPY_PHASE_STRIP: "NO", DEBUG_INFORMATION_FORMAT: '"dwarf-with-dsym"' },
    },
  ];
}

// MARK: - Injected host adapter sources

function copyAndroidSources(projectRoot, androidProjectRoot, sourceFiles) {
  for (const sourceFile of sourceFiles) {
    const sourcePath = resolveProjectPath(projectRoot, sourceFile);
    const contents = fs.readFileSync(sourcePath, "utf8");
    const packageName = contents.match(/^\s*package\s+([\w.]+)/m)?.[1];
    if (!packageName) throw new Error(`meet-callkit: injected Android source must declare a package: ${sourceFile}`);

    const destination = path.join(
      androidProjectRoot,
      "app",
      "src",
      "main",
      "java",
      ...packageName.split("."),
      path.basename(sourcePath),
    );
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(sourcePath, destination);
  }
}

function copyIosSources(modConfig, sourceFiles) {
  if (!sourceFiles.length) return;

  const { IOSConfig } = require("expo/config-plugins");
  const { modRequest, modResults: project } = modConfig;
  const target = project.getFirstTarget();
  const targetName = target.firstTarget.name;
  const injectedDirectory = path.join(modRequest.platformProjectRoot, targetName, IOS_INJECTED_DIRECTORY);

  fs.mkdirSync(injectedDirectory, { recursive: true });

  for (const sourceFile of sourceFiles) {
    const sourcePath = resolveProjectPath(modRequest.projectRoot, sourceFile);
    const fileName = path.basename(sourcePath);
    const destination = path.join(injectedDirectory, fileName);

    if (fs.existsSync(destination)) {
      if (fs.readFileSync(destination, "utf8") !== fs.readFileSync(sourcePath, "utf8")) {
        throw new Error(`meet-callkit: conflicting injected iOS source basename: ${fileName}`);
      }
      continue;
    }

    fs.copyFileSync(sourcePath, destination);
    IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
      filepath: path.join(targetName, IOS_INJECTED_DIRECTORY, fileName),
      groupName: targetName,
      project,
      targetUuid: target.uuid,
      verbose: false,
    });
  }
}

function resolveProjectPath(projectRoot, sourceFile) {
  return path.isAbsolute(sourceFile) ? sourceFile : path.join(projectRoot, sourceFile);
}

module.exports = withMeetCallKit;
module.exports._internal = {
  resolveOptions,
  resolveBroadcastOptions,
  androidPermissions,
  applyAndroidManifest,
  applyInfoPlist,
  injectVoipBootstrap,
  ANDROID_CONFIG_METADATA_KEY,
  IOS_CONFIG_INFO_KEY,
};
