export {
  createWebMediaAdapter,
  type NetworkInformationLike,
  type WebMediaAdapterOptions,
  type WebNavigatorLike,
  type WebWindowLike,
} from './web-media-adapter.js';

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
  MeetingScreen,
  type MeetingScreenProps,
} from './components/MeetingScreen.js';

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
  PluginErrorBoundary,
  PluginGuardRejectedError,
  PluginSlot,
  useChat,
  useLocalMedia,
  useMeeting,
  useParticipants,
  usePluginContext,
  usePluginRegistry,
  useRecording,
  useViewportLayer,
  type MeetingPlugin,
  type MeetingPluginContext,
  type MeetingProviderProps,
  type PanelDef,
  type PluginComponentProps,
  type PluginErrorFallbackProps,
  type SlotEntry,
  type SlotId,
  type ToolbarItemDef,
} from '@scriptechn/meet-react-core';
