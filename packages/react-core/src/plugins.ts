import type { ComponentType } from 'react';
import type {
  ChatMessage,
  PresignedDownloadResult,
  RoomStateSnapshot,
  ServerEventName,
} from '@scriptechn/meet-protocol';
import type {
  ClientEventHandler,
  JoinMeetingOptions,
  MeetClient,
  MeetClientState,
  PluginMessageHandler,
  SendChatMessageOptions,
  StartRecordingOptions,
  UploadFileOptions,
  UploadHandle,
  UploadInput,
} from '@scriptechn/meet-client-core';

export const ALL_SLOT_IDS = [
  'prejoin.content',
  'lobby.content',
  'header.start',
  'header.center',
  'header.end',
  'banner.top',
  'stage.source',
  'stage.overlay',
  'tile.badge',
  'tile.overlay',
  'tile.menu',
  'floating',
  'postcall',
] as const;

export type SlotId = (typeof ALL_SLOT_IDS)[number];

export type ToolbarPlacement = 'primary' | 'overflow';

export type BadgeValue = string | number | boolean | null | undefined;

export type GuardResult =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string };

export type GuardEvaluationResult =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string; readonly blockedByPluginId: string };

export class PluginGuardRejectedError extends Error {
  readonly guard: 'beforeJoin' | 'beforeRecordingStart';
  readonly pluginId: string;
  readonly reason: string;

  constructor(
    guard: 'beforeJoin' | 'beforeRecordingStart',
    pluginId: string,
    reason: string,
  ) {
    super(`Plugin "${pluginId}" blocked ${guard}: ${reason}`);
    this.name = 'PluginGuardRejectedError';
    this.guard = guard;
    this.pluginId = pluginId;
    this.reason = reason;
  }
}

export interface MeetingPluginCommands {
  join(options: JoinMeetingOptions): Promise<RoomStateSnapshot>;
  leave(reason?: string): Promise<void>;
  setHeld(held: boolean): Promise<void>;

  toggleMic(constraints?: MediaTrackConstraints): Promise<boolean>;
  toggleCam(constraints?: MediaTrackConstraints): Promise<boolean>;
  toggleScreenShare(constraints?: MediaStreamConstraints | Record<string, unknown>): Promise<boolean>;
  toggleNoiseSuppression(): Promise<boolean>;
  enableMic(constraints?: MediaTrackConstraints): Promise<void>;
  disableMic(): Promise<void>;
  muteMic(): Promise<void>;
  unmuteMic(constraints?: MediaTrackConstraints): Promise<void>;
  enableCam(constraints?: MediaTrackConstraints): Promise<void>;
  disableCam(): Promise<void>;
  startScreenShare(constraints?: MediaStreamConstraints | Record<string, unknown>): Promise<void>;
  stopScreenShare(): Promise<void>;
  setNoiseSuppression(enabled: boolean): Promise<void>;
  setLowDataMode(enabled: boolean): Promise<void>;
  setAudioOnly(enabled: boolean): Promise<void>;
  setPreferredVideoPeer(peerId: string | null): Promise<void>;

  sendChatMessage(options: SendChatMessageOptions): Promise<ChatMessage | undefined>;
  sendTyping(isTyping: boolean): Promise<void>;
  uploadFile(file: UploadInput, options?: UploadFileOptions): UploadHandle;
  /** Takes a file off the list of uploads, for example a failed one. One still being sent is cancelled. */
  dismissUpload(uploadId: string): void;
  getAttachmentDownloadUrl(fileId: string): Promise<PresignedDownloadResult>;
  getChatHistory(options?: { limit?: number; before?: number }): Promise<ChatMessage[]>;

  startRecording(options?: StartRecordingOptions): Promise<unknown>;
  stopRecording(): Promise<unknown>;
  respondRecordingConsent(
    recordingId: string,
    decision: 'accepted' | 'declined',
  ): Promise<unknown>;

  lockRoom(): Promise<void>;
  unlockRoom(): Promise<void>;
  admitLobbyPeer(peerId: string): Promise<void>;
  rejectLobbyPeer(peerId: string): Promise<void>;
  mutePeer(peerId: string): Promise<void>;
  stopPeerVideo(peerId: string): Promise<void>;
  kickPeer(peerId: string): Promise<void>;
  closeRoom(): Promise<void>;

  readonly activePanelId: string | null;
  openPanel(panelId: string): void;
  closePanel(panelId?: string): void;
  togglePanel(panelId: string): void;
}

export type MeetingCommands = MeetingPluginCommands;

export interface MeetingPluginEvents {
  on(event: ServerEventName | string, handler: ClientEventHandler): () => void;
}

export interface MeetingPluginMessages {
  send(
    pluginId: string,
    topic: string,
    payload?: unknown,
    targetPeerId?: string,
  ): Promise<void>;
  on<T = unknown>(
    pluginId: string,
    topic: string,
    handler: PluginMessageHandler<T>,
  ): () => void;
}

export interface MeetingPluginContext {
  readonly state: Readonly<MeetClientState>;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly commands: MeetingPluginCommands;
  readonly events: MeetingPluginEvents;
  readonly messages: MeetingPluginMessages;
}

export interface PluginComponentProps<TExtra = Record<string, unknown>> {
  readonly ctx: MeetingPluginContext;
  readonly pluginId: string;
  readonly panelId?: string;
  readonly slotId?: SlotId;
  readonly extra?: TExtra;
}

export interface PanelDef<TComponent = ComponentType<PluginComponentProps>> {
  readonly id: string;
  readonly title: string;
  readonly icon?: string | TComponent;
  readonly width?: number | string;
  readonly keepMounted?: boolean;
  /**
   * `false` for a panel that must stay open, e.g. one that holds the only way on: it gets no close
   * button (default: `true`). Your plugin can still close it itself.
   */
  readonly closable?: boolean;
  readonly order?: number;
  readonly component: TComponent;
  readonly visible?: (ctx: MeetingPluginContext) => boolean;
  readonly badge?: (ctx: MeetingPluginContext) => BadgeValue;
}

export interface ToolbarItemDef<TComponent = ComponentType<PluginComponentProps>> {
  readonly id: string;
  readonly label: string;
  readonly icon?: string | TComponent;
  readonly placement: ToolbarPlacement;
  readonly order: number;
  readonly component?: TComponent;
  readonly active?: (ctx: MeetingPluginContext) => boolean;
  readonly disabled?: (ctx: MeetingPluginContext) => boolean;
  readonly visible?: (ctx: MeetingPluginContext) => boolean;
  readonly badge?: (ctx: MeetingPluginContext) => BadgeValue;
  readonly onPress: (ctx: MeetingPluginContext) => void | Promise<void>;
}

export interface SlotEntry<TComponent = ComponentType<PluginComponentProps>> {
  readonly id: string;
  readonly order?: number;
  readonly component: TComponent;
  readonly visible?: (ctx: MeetingPluginContext) => boolean;
}

export interface MeetingPluginGuards {
  readonly beforeJoin?: (
    ctx: MeetingPluginContext,
    params?: JoinMeetingOptions,
  ) => GuardResult | Promise<GuardResult>;
  readonly beforeRecordingStart?: (
    ctx: MeetingPluginContext,
    params?: StartRecordingOptions,
  ) => GuardResult | Promise<GuardResult>;
}

export interface MeetingPlugin<TComponent = ComponentType<PluginComponentProps>> {
  readonly id: string;
  readonly panels?: readonly PanelDef<TComponent>[];
  readonly toolbar?: readonly ToolbarItemDef<TComponent>[];
  readonly slots?: Partial<Record<SlotId, readonly SlotEntry<TComponent>[]>>;
  readonly guards?: MeetingPluginGuards;
  readonly setup?: (ctx: MeetingPluginContext) => void | (() => void);
}

export interface ResolvedPanel<TComponent = ComponentType<PluginComponentProps>>
  extends PanelDef<TComponent> {
  readonly pluginId: string;
  readonly isActive: boolean;
  readonly isMounted: boolean;
  readonly badgeValue: BadgeValue;
}

export interface ResolvedToolbarItem<TComponent = ComponentType<PluginComponentProps>>
  extends ToolbarItemDef<TComponent> {
  readonly pluginId: string;
  readonly isActive: boolean;
  readonly isDisabled: boolean;
  readonly badgeValue: BadgeValue;
}

export interface ResolvedSlotEntry<TComponent = ComponentType<PluginComponentProps>>
  extends SlotEntry<TComponent> {
  readonly pluginId: string;
  readonly slotId: SlotId;
}

export interface PanelRegistryState {
  readonly activePanelId: string | null;
  readonly openedPanels: ReadonlySet<string>;
}

export type PanelRegistryAction =
  | { readonly type: 'open'; readonly panelId: string }
  | { readonly type: 'close'; readonly panelId?: string }
  | { readonly type: 'toggle'; readonly panelId: string }
  | { readonly type: 'unmount'; readonly panelId: string };

export function createInitialPanelState(): PanelRegistryState {
  return {
    activePanelId: null,
    openedPanels: new Set<string>(),
  };
}

/**
 * Pure state reducer managing `activePanelId` and `openedPanels`.
 * Closing a panel sets `activePanelId` to `null` while retaining its ID in `openedPanels`
 * so panels with `keepMounted: true` mount once and remain mounted while hidden.
 */
export function reducePanelState(
  state: PanelRegistryState,
  action: PanelRegistryAction,
): PanelRegistryState {
  switch (action.type) {
    case 'open': {
      const nextOpened = state.openedPanels.has(action.panelId)
        ? state.openedPanels
        : new Set([...state.openedPanels, action.panelId]);
      if (state.activePanelId === action.panelId && nextOpened === state.openedPanels) {
        return state;
      }
      return {
        activePanelId: action.panelId,
        openedPanels: nextOpened,
      };
    }

    case 'close': {
      if (state.activePanelId === null) {
        return state;
      }
      if (action.panelId && state.activePanelId !== action.panelId) {
        return state;
      }
      return {
        activePanelId: null,
        openedPanels: state.openedPanels,
      };
    }

    case 'toggle': {
      if (state.activePanelId === action.panelId) {
        return {
          activePanelId: null,
          openedPanels: state.openedPanels,
        };
      }
      const nextOpened = state.openedPanels.has(action.panelId)
        ? state.openedPanels
        : new Set([...state.openedPanels, action.panelId]);
      return {
        activePanelId: action.panelId,
        openedPanels: nextOpened,
      };
    }

    case 'unmount': {
      const had = state.openedPanels.has(action.panelId);
      const wasActive = state.activePanelId === action.panelId;
      if (!had && !wasActive) {
        return state;
      }
      const nextOpened = new Set(state.openedPanels);
      nextOpened.delete(action.panelId);
      return {
        activePanelId: wasActive ? null : state.activePanelId,
        openedPanels: nextOpened,
      };
    }
  }
}

function safeVisible(
  predicate: ((ctx: MeetingPluginContext) => boolean) | undefined,
  ctx: MeetingPluginContext,
): boolean {
  if (!predicate) {
    return true;
  }
  try {
    return Boolean(predicate(ctx));
  } catch {
    return false;
  }
}

function safeBadge(
  fn: ((ctx: MeetingPluginContext) => BadgeValue) | undefined,
  ctx: MeetingPluginContext,
): BadgeValue {
  if (!fn) {
    return undefined;
  }
  try {
    return fn(ctx);
  } catch {
    return undefined;
  }
}

function safeBoolean(
  fn: ((ctx: MeetingPluginContext) => boolean) | undefined,
  ctx: MeetingPluginContext,
): boolean {
  if (!fn) {
    return false;
  }
  try {
    return Boolean(fn(ctx));
  } catch {
    return false;
  }
}

export function resolvePanels<TComponent = ComponentType<PluginComponentProps>>(
  plugins: readonly MeetingPlugin<TComponent>[],
  ctx: MeetingPluginContext,
  panelState: PanelRegistryState,
): readonly ResolvedPanel<TComponent>[] {
  const items: Array<{ panel: ResolvedPanel<TComponent>; order: number; index: number }> = [];
  let index = 0;

  for (const plugin of plugins) {
    if (!plugin.panels) continue;
    for (const panel of plugin.panels) {
      if (!safeVisible(panel.visible, ctx)) continue;
      const isActive = panelState.activePanelId === panel.id;
      const isMounted =
        isActive || (Boolean(panel.keepMounted) && panelState.openedPanels.has(panel.id));
      items.push({
        order: panel.order ?? 0,
        index: index++,
        panel: {
          ...panel,
          pluginId: plugin.id,
          isActive,
          isMounted,
          badgeValue: safeBadge(panel.badge, ctx),
        },
      });
    }
  }

  items.sort((a, b) => a.order - b.order || a.index - b.index);
  return items.map((i) => i.panel);
}

export function resolveToolbarItems<TComponent = ComponentType<PluginComponentProps>>(
  plugins: readonly MeetingPlugin<TComponent>[],
  ctx: MeetingPluginContext,
): {
  readonly all: readonly ResolvedToolbarItem<TComponent>[];
  readonly primary: readonly ResolvedToolbarItem<TComponent>[];
  readonly overflow: readonly ResolvedToolbarItem<TComponent>[];
} {
  const items: Array<{ item: ResolvedToolbarItem<TComponent>; index: number }> = [];
  let index = 0;

  for (const plugin of plugins) {
    if (!plugin.toolbar) continue;
    for (const item of plugin.toolbar) {
      if (!safeVisible(item.visible, ctx)) continue;
      items.push({
        index: index++,
        item: {
          ...item,
          pluginId: plugin.id,
          isActive: safeBoolean(item.active, ctx),
          isDisabled: safeBoolean(item.disabled, ctx),
          badgeValue: safeBadge(item.badge, ctx),
        },
      });
    }
  }

  items.sort((a, b) => a.item.order - b.item.order || a.index - b.index);
  const all = items.map((i) => i.item);
  const primary = all.filter((i) => i.placement === 'primary');
  const overflow = all.filter((i) => i.placement === 'overflow');

  return { all, primary, overflow };
}

export function resolveSlotEntries<TComponent = ComponentType<PluginComponentProps>>(
  plugins: readonly MeetingPlugin<TComponent>[],
  slotId: SlotId,
  ctx: MeetingPluginContext,
): readonly ResolvedSlotEntry<TComponent>[] {
  const items: Array<{ entry: ResolvedSlotEntry<TComponent>; order: number; index: number }> = [];
  let index = 0;

  for (const plugin of plugins) {
    const slotEntries = plugin.slots?.[slotId];
    if (!slotEntries) continue;
    for (const entry of slotEntries) {
      if (!safeVisible(entry.visible, ctx)) continue;
      items.push({
        order: entry.order ?? 0,
        index: index++,
        entry: {
          ...entry,
          pluginId: plugin.id,
          slotId,
        },
      });
    }
  }

  items.sort((a, b) => a.order - b.order || a.index - b.index);
  return items.map((i) => i.entry);
}

/**
 * Runs all plugin `beforeJoin` guards sequentially.
 * Short-circuits and blocks join as soon as any guard returns `{ allow: false, reason }`.
 */
export async function runBeforeJoinGuards<TComponent = ComponentType<PluginComponentProps>>(
  plugins: readonly MeetingPlugin<TComponent>[],
  ctx: MeetingPluginContext,
  params?: JoinMeetingOptions,
): Promise<GuardEvaluationResult> {
  for (const plugin of plugins) {
    const guard = plugin.guards?.beforeJoin;
    if (!guard) continue;
    try {
      const result = await guard(ctx, params);
      if (!result.allow) {
        return {
          allow: false,
          reason: result.reason,
          blockedByPluginId: plugin.id,
        };
      }
    } catch (err) {
      return {
        allow: false,
        reason: err instanceof Error ? err.message : String(err),
        blockedByPluginId: plugin.id,
      };
    }
  }
  return { allow: true };
}

/**
 * Runs all plugin `beforeRecordingStart` guards sequentially.
 * Short-circuits and blocks recording as soon as any guard returns `{ allow: false, reason }`.
 */
export async function runBeforeRecordingStartGuards<TComponent = ComponentType<PluginComponentProps>>(
  plugins: readonly MeetingPlugin<TComponent>[],
  ctx: MeetingPluginContext,
  params?: StartRecordingOptions,
): Promise<GuardEvaluationResult> {
  for (const plugin of plugins) {
    const guard = plugin.guards?.beforeRecordingStart;
    if (!guard) continue;
    try {
      const result = await guard(ctx, params);
      if (!result.allow) {
        return {
          allow: false,
          reason: result.reason,
          blockedByPluginId: plugin.id,
        };
      }
    } catch (err) {
      return {
        allow: false,
        reason: err instanceof Error ? err.message : String(err),
        blockedByPluginId: plugin.id,
      };
    }
  }
  return { allow: true };
}

export interface PluginRegistryValue<TComponent = ComponentType<PluginComponentProps>> {
  readonly plugins: readonly MeetingPlugin<TComponent>[];
  readonly panels: readonly ResolvedPanel<TComponent>[];
  readonly mountedPanels: readonly ResolvedPanel<TComponent>[];
  readonly activePanel: ResolvedPanel<TComponent> | null;
  readonly toolbar: {
    readonly all: readonly ResolvedToolbarItem<TComponent>[];
    readonly primary: readonly ResolvedToolbarItem<TComponent>[];
    readonly overflow: readonly ResolvedToolbarItem<TComponent>[];
  };
  readonly activePanelId: string | null;
  readonly openedPanels: ReadonlySet<string>;
  getSlot(slotId: SlotId): readonly ResolvedSlotEntry<TComponent>[];
  openPanel(panelId: string): void;
  closePanel(panelId?: string): void;
  togglePanel(panelId: string): void;
  unmountPanel(panelId: string): void;
  runBeforeJoinGuards(params?: JoinMeetingOptions): Promise<GuardEvaluationResult>;
  runBeforeRecordingStartGuards(params?: StartRecordingOptions): Promise<GuardEvaluationResult>;
}

/**
 * Builds guarded `MeetingPluginCommands` bound to a `MeetClient` and panel controls.
 * Shared by `<MeetingProvider>` and standalone headless testing.
 */
export function createMeetingCommands(params: {
  readonly client: MeetClient;
  readonly activePanelId: string | null;
  readonly openPanel: (panelId: string) => void;
  readonly closePanel: (panelId?: string) => void;
  readonly togglePanel: (panelId: string) => void;
  readonly evaluateBeforeJoin: (options?: JoinMeetingOptions) => Promise<GuardEvaluationResult>;
  readonly evaluateBeforeRecordingStart: (
    options?: StartRecordingOptions,
  ) => Promise<GuardEvaluationResult>;
}): MeetingPluginCommands {
  const {
    client,
    activePanelId,
    openPanel,
    closePanel,
    togglePanel,
    evaluateBeforeJoin,
    evaluateBeforeRecordingStart,
  } = params;

  return {
    join: async (options) => {
      const guard = await evaluateBeforeJoin(options);
      if (!guard.allow) {
        throw new PluginGuardRejectedError('beforeJoin', guard.blockedByPluginId, guard.reason);
      }
      return client.join(options);
    },
    leave: (reason) => client.leave(reason),
    setHeld: (held) => client.setHeld(held),

    toggleMic: (constraints) => client.toggleMic(constraints),
    toggleCam: (constraints) => client.toggleCam(constraints),
    toggleScreenShare: (constraints) => client.toggleScreenShare(constraints),
    toggleNoiseSuppression: () => client.toggleNoiseSuppression(),
    enableMic: (constraints) => client.enableMic(constraints),
    disableMic: () => client.disableMic(),
    muteMic: () => client.muteMic(),
    unmuteMic: (constraints) => client.unmuteMic(constraints),
    enableCam: (constraints) => client.enableCam(constraints),
    disableCam: () => client.disableCam(),
    startScreenShare: (constraints) => client.startScreenShare(constraints),
    stopScreenShare: () => client.stopScreenShare(),
    setNoiseSuppression: (enabled) => client.setNoiseSuppression(enabled),
    setLowDataMode: (enabled) => client.setLowDataMode(enabled),
    setAudioOnly: (enabled) => client.setAudioOnly(enabled),
    setPreferredVideoPeer: (peerId) => client.setPreferredVideoPeer(peerId),

    sendChatMessage: (options) => client.sendChatMessage(options),
    sendTyping: (isTyping) => client.sendTyping(isTyping),
    uploadFile: (file, options) => client.uploadFile(file, options),
    dismissUpload: (uploadId) => client.dismissUpload(uploadId),
    getAttachmentDownloadUrl: (fileId) => client.getAttachmentDownloadUrl(fileId),
    getChatHistory: (options) => client.getChatHistory(options),

    startRecording: async (options) => {
      const guard = await evaluateBeforeRecordingStart(options);
      if (!guard.allow) {
        throw new PluginGuardRejectedError(
          'beforeRecordingStart',
          guard.blockedByPluginId,
          guard.reason,
        );
      }
      return client.startRecording(options);
    },
    stopRecording: () => client.stopRecording(),
    respondRecordingConsent: (recordingId, decision) =>
      client.respondRecordingConsent(recordingId, decision),

    lockRoom: () => client.lockRoom(),
    unlockRoom: () => client.unlockRoom(),
    admitLobbyPeer: (peerId) => client.admitLobbyPeer(peerId),
    rejectLobbyPeer: (peerId) => client.rejectLobbyPeer(peerId),
    mutePeer: (peerId) => client.mutePeer(peerId),
    stopPeerVideo: (peerId) => client.stopPeerVideo(peerId),
    kickPeer: (peerId) => client.kickPeer(peerId),
    closeRoom: () => client.closeRoom(),

    activePanelId,
    openPanel,
    closePanel,
    togglePanel,
  };
}
