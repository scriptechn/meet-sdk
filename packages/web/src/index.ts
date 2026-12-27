export {
  createWebMediaAdapter,
  type NetworkInformationLike,
  type WebMediaAdapterOptions,
  type WebNavigatorLike,
  type WebWindowLike,
} from './web-media-adapter.js';

export {
  RNNOISE_WORKLET_PROCESSOR_NAME,
  createRnnoiseAudioProcessor,
  isAudioWorkletNoiseSuppressionSupported,
  loadRnnoiseWasmBytes,
  type RnnoiseAudioProcessorOptions,
  type WebAudioProcessorFactory,
  type WebAudioProcessorHandle,
} from './web-noise-suppression.js';

export {
  computeGridTileSize,
  resolveSpotlightKey,
  resolveStageLayout,
  type GridTileSize,
  type ResolveStageLayoutOptions,
  type StageLayout,
  type StageLayoutMode,
  type StageLayoutTile,
} from './stage-layout.js';

export {
  VoiceLevelBars,
  usePeerAudioLevel,
  type VoiceLevelBarsProps,
} from './components/VoiceLevelBars.js';

export {
  VideoTile,
  type VideoTileProps,
  type VideoTileSlotExtra,
} from './components/VideoTile.js';

export {
  SidePanelDrawer,
  type SidePanelDrawerProps,
} from './components/SidePanelDrawer.js';

export {
  DataSaverMenuItem,
  LowDataModeBanner,
  NetworkQualityBadge,
  type DataSaverMenuItemProps,
} from './components/NetworkQualityBadge.js';

export {
  MeetingScreen,
  type MeetingJoinChoices,
  type MeetingScreenProps,
} from './components/MeetingScreen.js';

// White-label theme, brand and labels
export {
  arabicMeetLabels,
  clinicalLightTheme,
  createMeetTheme,
  defaultMeetLabels,
  formatMeetLabel,
  getContrastRatio,
  getMeetThemeStyle,
  getMeetThemeVars,
  meetDarkTheme,
  meetLightTheme,
  type CreateMeetThemeOptions,
  type MeetBrandConfig,
  type MeetDirection,
  type MeetLabelKey,
  type MeetLabels,
  type MeetTheme,
  type MeetThemeTokens,
} from './theme.js';

export {
  MeetThemeProvider,
  useMeetLabels,
  useMeetUi,
  type MeetThemeProviderProps,
  type MeetUiOptions,
  type MeetUiValue,
} from './components/MeetUi.js';

export * from './components/Icons.js';

export { WebPluginErrorFallback } from './components/PluginErrorFallback.js';

export {
  createBuiltInPlugins,
  createChatPlugin,
  createParticipantsPlugin,
  createRecordingPlugin,
  type BuiltInPluginsConfig,
  type ChatPluginOptions,
  type ParticipantsPluginOptions,
  type RecordingPluginOptions,
} from './plugins/index.js';

// Convenience re-exports from @scriptechn/meet-react-core for host applications
export {
  ALL_SLOT_IDS,
  MeetingProvider,
  PluginComponentRenderer,
  PluginErrorBoundary,
  PluginGuardRejectedError,
  PluginSlot,
  shallowEqual,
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
  type ChatTypingPeer,
  type MeetFormatters,
  type MeetingPlugin,
  type MeetingPluginContext,
  type MeetingProviderProps,
  type PanelDef,
  type PluginComponentProps,
  type PluginComponentRendererProps,
  type PluginErrorFallbackProps,
  type SlotEntry,
  type SlotId,
  type ToolbarItemDef,
} from '@scriptechn/meet-react-core';

export {
  AUDIO_ONLY_CHANGED_EVENT,
  UploadRejectedError,
  isMeetSdkError,
  type AudioOnlyChange,
  type NetworkQualityLevel,
  type NetworkQualitySnapshot,
} from '@scriptechn/meet-client-core';
