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
  type MeetingCommands,
  type MeetingPlugin,
  type MeetingPluginCommands,
  type MeetingPluginContext,
  type MeetingPluginEvents,
  type MeetingPluginMessages,
  type PanelRegistryState,
  type PluginComponentProps,
  type PluginRegistryValue,
  type ResolvedSlotEntry,
  type SlotId,
} from './plugins.js';

/**
 * High-speed shallow equality comparator for selector slices (primitives, arrays, plain records).
 * Uses `Object.is` per field so `NaN` and `-0/+0` behave identically to React's own equality check.
 */
export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!;
    if (
      !Object.prototype.hasOwnProperty.call(objB, key) ||
      !Object.is(objA[key], objB[key])
    ) {
      return false;
    }
  }
  return true;
}

export type { MeetingCommands };

export interface MeetingInternalContextValue {
  readonly client: MeetClient;
  readonly plugins: readonly MeetingPlugin<any>[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly panelState: PanelRegistryState;
  readonly commands: MeetingPluginCommands;
  readonly events: MeetingPluginEvents;
  readonly messages: MeetingPluginMessages;
  readonly openPanel: (panelId: string) => void;
  readonly closePanel: (panelId?: string) => void;
  readonly togglePanel: (panelId: string) => void;
  readonly unmountPanel: (panelId: string) => void;
  readonly evaluateBeforeJoin: (params?: JoinMeetingOptions) => Promise<GuardEvaluationResult>;
  readonly evaluateBeforeRecordingStart: (
    params?: StartRecordingOptions,
  ) => Promise<GuardEvaluationResult>;
  /**
   * Live snapshot accessor kept for backward compatibility.
   * Does not trigger React context re-renders on store mutations; use `useMeetSelector` for reactive subscriptions.
   */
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

/**
 * Fine-grained external-store selector hook backed directly by `useSyncExternalStore`.
 * Caches the previous selected value and skips React re-renders completely whenever
 * `isEqual(prevSelection, nextSelection)` returns `true`.
 */
export function useMeetSelector<T>(
  selector: (state: MeetClientState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const { client } = useMeetingInternalContext();

  const selectorRef = useRef(selector);
  selectorRef.current = selector;

  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;

  const cacheRef = useRef<{
    hasValue: boolean;
    client: MeetClient | undefined;
    state: MeetClientState | undefined;
    selector: ((state: MeetClientState) => T) | undefined;
    selection: T | undefined;
  }>({
    hasValue: false,
    client: undefined,
    state: undefined,
    selector: undefined,
    selection: undefined,
  });

  const getSelectedSnapshot = useCallback((): T => {
    const nextState = client.getSnapshot();
    const currentSelector = selectorRef.current;
    const cache = cacheRef.current;

    if (
      cache.hasValue &&
      cache.client === client &&
      Object.is(cache.state, nextState) &&
      cache.selector === currentSelector
    ) {
      return cache.selection as T;
    }

    const nextSelection = currentSelector(nextState);
    if (
      cache.hasValue &&
      cache.client === client &&
      isEqualRef.current(cache.selection as T, nextSelection)
    ) {
      cache.state = nextState;
      cache.selector = currentSelector;
      return cache.selection as T;
    }

    cache.hasValue = true;
    cache.client = client;
    cache.state = nextState;
    cache.selector = currentSelector;
    cache.selection = nextSelection;
    return nextSelection;
  }, [client]);

  return useSyncExternalStore(client.subscribe, getSelectedSnapshot, getSelectedSnapshot);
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

  const events: MeetingPluginEvents = useMemo(
    () => ({
      on: client.on.bind(client),
    }),
    [client],
  );

  const messages: MeetingPluginMessages = useMemo(
    () => ({
      send: client.sendPluginMessage.bind(client),
      on: client.onPluginMessage.bind(client),
    }),
    [client],
  );

  // Referentially stable plugin context: `state` reads the live snapshot without triggering provider re-renders.
  const pluginContext: MeetingPluginContext = useMemo(
    () => ({
      get state(): MeetClientState {
        return client.getSnapshot();
      },
      metadata,
      commands,
      events,
      messages,
    }),
    [client, metadata, commands, events, messages],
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

  const getSlot = useCallback(
    (slotId: SlotId) => resolveSlotEntries(plugins, slotId, pluginContext),
    [plugins, pluginContext],
  );

  const registry: PluginRegistryValue = useMemo(() => {
    const panels = resolvePanels(plugins, pluginContext, panelState);
    const mountedPanels = panels.filter((p) => p.isMounted);
    const activePanel = panels.find((p) => p.isActive) ?? null;
    const toolbar = resolveToolbarItems(plugins, pluginContext);
    return {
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
    };
  }, [
    plugins,
    pluginContext,
    panelState,
    getSlot,
    openPanel,
    closePanel,
    togglePanel,
    unmountPanel,
    evaluateBeforeJoin,
    evaluateBeforeRecordingStart,
  ]);

  // Context value stays referentially stable across rapid client state ticks (scores, activeSpeaker, uploads, etc.)
  const contextValue: MeetingInternalContextValue = useMemo(
    () => ({
      client,
      plugins,
      metadata,
      panelState,
      commands,
      events,
      messages,
      openPanel,
      closePanel,
      togglePanel,
      unmountPanel,
      evaluateBeforeJoin,
      evaluateBeforeRecordingStart,
      get state(): MeetClientState {
        return client.getSnapshot();
      },
      pluginContext,
      registry,
      onPluginError,
    }),
    [
      client,
      plugins,
      metadata,
      panelState,
      commands,
      events,
      messages,
      openPanel,
      closePanel,
      togglePanel,
      unmountPanel,
      evaluateBeforeJoin,
      evaluateBeforeRecordingStart,
      pluginContext,
      registry,
      onPluginError,
    ],
  );

  return (
    <MeetingInternalContext.Provider value={contextValue}>
      {children}
    </MeetingInternalContext.Provider>
  );
}

function areResolvedSlotEntriesEqual(
  a: readonly ResolvedSlotEntry[],
  b: readonly ResolvedSlotEntry[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ea = a[i]!;
    const eb = b[i]!;
    if (
      ea.pluginId !== eb.pluginId ||
      ea.id !== eb.id ||
      ea.slotId !== eb.slotId ||
      ea.component !== eb.component
    ) {
      return false;
    }
  }
  return true;
}

export interface PluginComponentRendererProps<TExtra = Record<string, unknown>> {
  readonly component: ComponentType<PluginComponentProps<TExtra>>;
  readonly pluginId: string;
  readonly panelId?: string;
  readonly slotId?: SlotId;
  readonly extra?: TExtra;
  /** Optional fallback context when rendered outside `<MeetingProvider>` (e.g. isolated unit tests). */
  readonly fallbackCtx?: MeetingPluginContext;
}

const NOOP_UNSUBSCRIBE = () => {};
const NOOP_SUBSCRIBE = () => NOOP_UNSUBSCRIBE;

/**
 * Renders a plugin component (`PluginSlot`, `panel.side`, or custom toolbar item) with
 * automatic per-key `ctx.state` reactivity.
 *
 * - Plugins that read `ctx.state.messages` or `ctx.state.participants` during render
 *   automatically subscribe ONLY to those specific `MeetClientState` keys via
 *   `useSyncExternalStore` — staying reactive with ZERO wasted re-renders on rapid
 *   unrelated mutations (like `consumerScores` or `activeSpeakerPeerId`).
 * - Plugins that use selector hooks (`useChat()`, `useMeetSelector()`, etc.) and never
 *   read `ctx.state` record zero tracked keys and incur ZERO extra re-renders.
 * - Event handlers reading `ctx.state` always observe the latest live snapshot.
 */
export function PluginComponentRenderer<TExtra = Record<string, unknown>>({
  component: Component,
  pluginId,
  panelId,
  slotId,
  extra,
  fallbackCtx,
}: PluginComponentRendererProps<TExtra>): ReactNode {
  const internalCtx = useContext(MeetingInternalContext);
  const client = internalCtx?.client ?? null;
  const baseCtx = internalCtx?.pluginContext ?? fallbackCtx;

  const trackedValuesRef = useRef<Map<string, unknown>>(new Map());
  const versionRef = useRef(0);

  const subscribe = useCallback(
    (onStoreChange: () => void) => (client ? client.subscribe(onStoreChange) : NOOP_UNSUBSCRIBE),
    [client],
  );

  const getVersion = useCallback((): number => {
    if (!client) {
      return versionRef.current;
    }
    const tracked = trackedValuesRef.current;
    if (tracked.size === 0) {
      return versionRef.current;
    }
    const snap = client.getSnapshot() as unknown as Record<string, unknown>;
    let changed = false;
    for (const [key, prevVal] of tracked) {
      const nextVal = snap[key];
      if (!Object.is(prevVal, nextVal)) {
        tracked.set(key, nextVal);
        changed = true;
      }
    }
    if (changed) {
      versionRef.current += 1;
    }
    return versionRef.current;
  }, [client]);

  const version = useSyncExternalStore(
    client ? subscribe : NOOP_SUBSCRIBE,
    getVersion,
    getVersion,
  );

  const stateProxy = useMemo<MeetClientState | null>(() => {
    if (!client) {
      return null;
    }
    trackedValuesRef.current.clear();
    return new Proxy({} as MeetClientState, {
      get(_target, prop) {
        const snap = client.getSnapshot();
        const value = Reflect.get(snap as object, prop);
        if (typeof prop === 'string' && prop in snap) {
          trackedValuesRef.current.set(prop, value);
        }
        return value;
      },
      has(_target, prop) {
        return prop in client.getSnapshot();
      },
      ownKeys() {
        return Reflect.ownKeys(client.getSnapshot());
      },
      getOwnPropertyDescriptor(_target, prop) {
        const snap = client.getSnapshot();
        const desc = Reflect.getOwnPropertyDescriptor(snap, prop);
        if (desc) {
          return { ...desc, configurable: true };
        }
        return undefined;
      },
    });
  }, [client]);

  const trackedCtx = useMemo<MeetingPluginContext | undefined>(() => {
    if (!baseCtx) {
      return undefined;
    }
    if (!stateProxy) {
      return baseCtx;
    }
    // Include `version` so a tracked-key mutation yields a fresh `ctx` reference,
    // ensuring even `React.memo`-wrapped plugin components re-render cleanly.
    void version;
    return {
      state: stateProxy,
      metadata: baseCtx.metadata,
      commands: baseCtx.commands,
      events: baseCtx.events,
      messages: baseCtx.messages,
    };
  }, [baseCtx, stateProxy, version]);

  if (!trackedCtx) {
    return null;
  }

  return (
    <Component
      ctx={trackedCtx}
      pluginId={pluginId}
      panelId={panelId}
      slotId={slotId}
      extra={extra}
    />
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
 * `PluginErrorBoundary`. Emits zero platform primitives (DOM or React Native)
 * and only re-renders when the resolved slot entries actually change.
 */
export function PluginSlot<TExtra = Record<string, unknown>>({
  slotId,
  extra,
  fallback,
  onError,
}: PluginSlotProps<TExtra>): ReactNode {
  const { plugins, pluginContext, onPluginError } = useMeetingInternalContext();

  const selectEntries = useCallback(
    (state: MeetClientState) => {
      if (plugins.length === 0) {
        return EMPTY_SLOT_ENTRIES;
      }
      const snapshotCtx: MeetingPluginContext = {
        state,
        metadata: pluginContext.metadata,
        commands: pluginContext.commands,
        events: pluginContext.events,
        messages: pluginContext.messages,
      };
      return resolveSlotEntries(plugins, slotId, snapshotCtx);
    },
    [plugins, slotId, pluginContext],
  );

  const entries = useMeetSelector(selectEntries, areResolvedSlotEntriesEqual);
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
            <PluginComponentRenderer
              component={SlotComponent}
              pluginId={entry.pluginId}
              slotId={slotId}
              extra={extra}
              fallbackCtx={pluginContext}
            />
          </PluginErrorBoundary>
        );
      })}
    </Fragment>
  );
}

const EMPTY_SLOT_ENTRIES: readonly ResolvedSlotEntry[] = Object.freeze([]);
