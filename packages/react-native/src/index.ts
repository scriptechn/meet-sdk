// React Native primitives bridge & runtime helpers
export * from './rn-primitives.js';

// White-label theming: tokens, presets, brand, labels and direction
export * from './theme.js';
export { MEET_ICON_NAMES, MeetIcon, type MeetIconName, type MeetIconProps } from './icons.js';

// MediaEngineAdapters (Nitro WebRTC + DeepFilterNet3 & react-native-webrtc fallback)
export * from './adapters/index.js';

// CallKit / Core Telecom MeetClient integration
export * from './callkit-binding.js';

// Mobile Meeting UI components
export * from './components/index.js';

// Built-in Mobile Plugins (Chat + S3 Upload, Participants + Lobby, Recording + Consent)
export * from './plugins/index.js';

// Re-export shared headless hooks, provider, slots, and plugin types from react-core
export {
  ALL_SLOT_IDS,
  MeetingProvider,
  PluginComponentRenderer,
  PluginErrorBoundary,
  PluginGuardRejectedError,
  PluginSlot,
  shallowEqual,
  createInitialPanelState,
  createMeetingCommands,
  reducePanelState,
  resolvePanels,
  resolveSlotEntries,
  resolveToolbarItems,
  runBeforeJoinGuards,
  runBeforeRecordingStartGuards,
  useActiveSpeaker,
  useAudioLevel,
  useAudioOnly,
  useChat,
  useConsumerScore,
  useLocalMedia,
  useMeetSelector,
  useMeeting,
  useNetworkQuality,
  useParticipant,
  useParticipants,
  usePeerRemoteStreams,
  usePluginContext,
  usePluginRegistry,
  useRecording,
  useViewportLayer,
} from '@scriptechn/meet-react-core';

export type {
  BadgeValue,
  ChatTypingPeer,
  GuardEvaluationResult,
  GuardResult,
  MeetFormatters,
  MeetingPlugin,
  MeetingPluginCommands,
  MeetingPluginContext,
  MeetingPluginEvents,
  MeetingPluginGuards,
  MeetingPluginMessages,
  MeetingProviderProps,
  PanelDef,
  PanelRegistryAction,
  PanelRegistryState,
  PluginComponentProps,
  PluginComponentRendererProps,
  PluginErrorBoundaryProps,
  PluginErrorFallback,
  PluginErrorFallbackProps,
  PluginRegistryValue,
  PluginSlotProps,
  ResolvedPanel,
  ResolvedSlotEntry,
  ResolvedToolbarItem,
  SlotEntry,
  SlotId,
  ToolbarItemDef,
  ToolbarPlacement,
} from '@scriptechn/meet-react-core';

export {
  AUDIO_ONLY_CHANGED_EVENT,
  UploadRejectedError,
  isMeetSdkError,
  type AudioOnlyChange,
  type NetworkQualityLevel,
  type NetworkQualitySnapshot,
} from '@scriptechn/meet-client-core';
