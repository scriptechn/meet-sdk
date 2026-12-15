import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useSyncExternalStore,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import type {
  JoinMeetingOptions,
  MeetClient,
  MeetClientState,
  StartRecordingOptions,
} from '@scriptechn/meet-client-core';
import {
  PluginErrorBoundary,
  type PluginErrorFallback,
} from './error-boundary.js';
import {
  createInitialPanelState,
  createMeetingCommands,
  reducePanelState,
  resolvePanels,
  resolveSlotEntries,
  resolveToolbarItems,
  runBeforeJoinGuards,
  runBeforeRecordingStartGuards,
  type GuardEvaluationResult,
  type MeetingPlugin,
  type MeetingPluginCommands,
  type MeetingPluginContext,
  type PluginComponentProps,
  type PluginRegistryValue,
  type SlotId,
} from './plugins.js';

export interface MeetingInternalContextValue {
  readonly client: MeetClient;
  readonly state: MeetClientState;
  readonly pluginContext: MeetingPluginContext;
  readonly registry: PluginRegistryValue;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
}

const EMPTY_PLUGINS: readonly MeetingPlugin<any>[] = Object.freeze([]);
const EMPTY_METADATA: Readonly<Record<string, unknown>> = Object.freeze({});

export const MeetingInternalContext = createContext<MeetingInternalContextValue | null>(null);

export function useMeetingInternalContext(): MeetingInternalContextValue {
  const ctx = useContext(MeetingInternalContext);
  if (!ctx) {
    throw new Error('Meet hooks must be used within a <MeetingProvider>.');
  }
  return ctx;
}

export interface MeetingProviderProps {
  readonly client: MeetClient;
  readonly plugins?: readonly MeetingPlugin<any>[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  readonly children?: ReactNode;
}

export function MeetingProvider({
  client,
  plugins = EMPTY_PLUGINS,
  metadata = EMPTY_METADATA,
  onPluginError,
  children,
}: MeetingProviderProps): ReactNode {
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  const [panelState, dispatchPanel] = useReducer(
    reducePanelState,
    undefined,
    createInitialPanelState,
  );

  const openPanel = useCallback((panelId: string) => {
    dispatchPanel({ type: 'open', panelId });
  }, []);

  const closePanel = useCallback((panelId?: string) => {
    dispatchPanel({ type: 'close', panelId });
  }, []);

  const togglePanel = useCallback((panelId: string) => {
    dispatchPanel({ type: 'toggle', panelId });
  }, []);

  const unmountPanel = useCallback((panelId: string) => {
    dispatchPanel({ type: 'unmount', panelId });
  }, []);

  const latestPluginsRef = useRef(plugins);
  latestPluginsRef.current = plugins;

  const latestOnPluginErrorRef = useRef(onPluginError);
  latestOnPluginErrorRef.current = onPluginError;

  const latestPluginCtxRef = useRef<MeetingPluginContext | null>(null);

  const evaluateBeforeJoin = useCallback(
    async (params?: JoinMeetingOptions): Promise<GuardEvaluationResult> => {
      const ctx = latestPluginCtxRef.current;
      if (!ctx) {
        return { allow: true };
      }
      return runBeforeJoinGuards(latestPluginsRef.current, ctx, params);
    },
    [],
  );

  const evaluateBeforeRecordingStart = useCallback(
    async (params?: StartRecordingOptions): Promise<GuardEvaluationResult> => {
      const ctx = latestPluginCtxRef.current;
      if (!ctx) {
        return { allow: true };
      }
      return runBeforeRecordingStartGuards(latestPluginsRef.current, ctx, params);
    },
    [],
  );

  const commands: MeetingPluginCommands = useMemo(
    () =>
      createMeetingCommands({
        client,
        activePanelId: panelState.activePanelId,
        openPanel,
        closePanel,
        togglePanel,
        evaluateBeforeJoin,
        evaluateBeforeRecordingStart,
      }),
    [
      client,
      evaluateBeforeJoin,
      evaluateBeforeRecordingStart,
      panelState.activePanelId,
      openPanel,
      closePanel,
      togglePanel,
    ],
  );

  const events = useMemo(
    () => ({
      on: client.on.bind(client),
    }),
    [client],
  );

  const messages = useMemo(
    () => ({
      send: client.sendPluginMessage.bind(client),
      on: client.onPluginMessage.bind(client),
    }),
    [client],
  );

  const pluginContext: MeetingPluginContext = useMemo(
    () => ({
      state,
      metadata,
      commands,
      events,
      messages,
    }),
    [state, metadata, commands, events, messages],
  );

  latestPluginCtxRef.current = pluginContext;

  // Run plugin `setup(ctx)` hooks once per plugin list / client change, safely isolated
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    const ctx = latestPluginCtxRef.current;
    if (!ctx) {
      return;
    }

    for (const plugin of plugins) {
      if (!plugin.setup) continue;
      try {
        const cleanup = plugin.setup(ctx);
        if (typeof cleanup === 'function') {
          cleanups.push(cleanup);
        }
      } catch (err) {
        latestOnPluginErrorRef.current?.(
          plugin.id,
          err instanceof Error ? err : new Error(String(err)),
          { componentStack: '' },
        );
      }
    }

    return () => {
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          // Isolate plugin teardown errors
        }
      }
    };
  }, [client, plugins]);

  const panels = useMemo(
    () => resolvePanels(plugins, pluginContext, panelState),
    [plugins, pluginContext, panelState],
  );

  const mountedPanels = useMemo(
    () => panels.filter((p) => p.isMounted),
    [panels],
  );

  const activePanel = useMemo(
    () => panels.find((p) => p.isActive) ?? null,
    [panels],
  );

  const toolbar = useMemo(
    () => resolveToolbarItems(plugins, pluginContext),
    [plugins, pluginContext],
  );

  const getSlot = useCallback(
    (slotId: SlotId) => resolveSlotEntries(plugins, slotId, pluginContext),
    [plugins, pluginContext],
  );

  const registry: PluginRegistryValue = useMemo(
    () => ({
      plugins,
      panels,
      mountedPanels,
      activePanel,
      toolbar,
      activePanelId: panelState.activePanelId,
      openedPanels: panelState.openedPanels,
      getSlot,
      openPanel,
      closePanel,
      togglePanel,
      unmountPanel,
      runBeforeJoinGuards: evaluateBeforeJoin,
      runBeforeRecordingStartGuards: evaluateBeforeRecordingStart,
    }),
    [
      plugins,
      panels,
      mountedPanels,
      activePanel,
      toolbar,
      panelState.activePanelId,
      panelState.openedPanels,
      getSlot,
      openPanel,
      closePanel,
      togglePanel,
      unmountPanel,
      evaluateBeforeJoin,
      evaluateBeforeRecordingStart,
    ],
  );

  const contextValue: MeetingInternalContextValue = useMemo(
    () => ({
      client,
      state,
      pluginContext,
      registry,
      onPluginError,
    }),
    [client, state, pluginContext, registry, onPluginError],
  );

  return (
    <MeetingInternalContext.Provider value={contextValue}>
      {children}
    </MeetingInternalContext.Provider>
  );
}

export interface PluginSlotProps<TExtra = Record<string, unknown>> {
  readonly slotId: SlotId;
  readonly extra?: TExtra;
  readonly fallback?: PluginErrorFallback;
  readonly onError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
}

/**
 * Headless slot renderer that wraps EVERY plugin slot component in its own
 * `PluginErrorBoundary`. Emits zero platform primitives (DOM or React Native).
 */
export function PluginSlot<TExtra = Record<string, unknown>>({
  slotId,
  extra,
  fallback,
  onError,
}: PluginSlotProps<TExtra>): ReactNode {
  const { registry, pluginContext, onPluginError } = useMeetingInternalContext();
  const entries = registry.getSlot(slotId);
  const errorHandler = onError ?? onPluginError;

  if (entries.length === 0) {
    return null;
  }

  return (
    <Fragment>
      {entries.map((entry) => {
        const SlotComponent = entry.component as ComponentType<PluginComponentProps<TExtra>>;
        return (
          <PluginErrorBoundary
            key={`${entry.pluginId}:${slotId}:${entry.id}`}
            pluginId={entry.pluginId}
            surface={`slot:${slotId}`}
            fallback={fallback}
            onError={errorHandler}
          >
            <SlotComponent
              ctx={pluginContext}
              pluginId={entry.pluginId}
              slotId={slotId}
              extra={extra}
            />
          </PluginErrorBoundary>
        );
      })}
    </Fragment>
  );
}
