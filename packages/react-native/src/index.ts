// React Native primitives bridge & runtime helpers
export * from './rn-primitives.js';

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
  PluginErrorBoundary,
  PluginGuardRejectedError,
  PluginSlot,
  createInitialPanelState,
  createMeetingCommands,
  reducePanelState,
  resolvePanels,
  resolveSlotEntries,
  resolveToolbarItems,
  runBeforeJoinGuards,
  runBeforeRecordingStartGuards,
  useChat,
  useLocalMedia,
  useMeeting,
  useParticipants,
  usePluginContext,
  usePluginRegistry,
  useRecording,
  useViewportLayer,
} from '@scriptechn/meet-react-core';

export type {
  BadgeValue,
  GuardEvaluationResult,
  GuardResult,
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
