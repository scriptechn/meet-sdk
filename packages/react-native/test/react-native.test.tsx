import { describe, expect, test } from 'bun:test';
import React, {
  Component,
  Fragment,
  isValidElement,
  useEffect,
  useState,
  type Context,
  type ErrorInfo,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  MeetClient,
  type DeviceOptions,
  type MediaConsumerLike,
  type MediaDeviceLike,
  type MediaProducerLike,
  type MediaStreamLike,
  type MediaTrackLike,
  type MediaTransportLike,
  type SignalingConnectionState,
  type SignalingTransport,
  UploadRejectedError,
  type UploadInput,
} from '@scriptechn/meet-client-core';
import { MeetProtocolError } from '@scriptechn/meet-protocol';
import type {
  AttachmentDescriptor,
  ClientAction,
  ParticipantSnapshot,
  Permission,
  RoomStateSnapshot,
} from '@scriptechn/meet-protocol';
import type {
  AudioRoute,
  AudioSessionState,
  CallEndReason,
  CallSnapshot,
  CallTransition,
  CommandResult,
  MeetCallKit,
} from '@scriptechn/meet-react-native-callkit';
import {
  AudioRouteSheet,
  DEFAULT_MOBILE_MEET_LABELS,
  MediaCaptureTimeoutError,
  MeetingProvider,
  MobileMeetingScreen,
  MobileVideoTile,
  Pressable,
  RNPrimitivesProvider,
  Text,
  View,
  adaptMeetClientForCallKit,
  arabicMobileMeetLabels,
  createDefaultMobilePlugins,
  createFallbackRNWebRTCMediaAdapter,
  createMobileChatPlugin,
  createMobileMeetTheme,
  createMobileParticipantsPlugin,
  createMobileRecordingPlugin,
  createNitroWebRTCMediaAdapter,
  isSafeInlineImageMimeType,
  mobileClinicalLightTheme,
  mobileMeetDarkTheme,
  mobileMeetLightTheme,
  parseSafeTextLinks,
  useMobileMeetTheme,
  useNetworkQuality,
  type DeepFilterNoiseSuppressorLike,
  type MeetFormatters,
  type MeetingPlugin,
  type MobileUploadInput,
  type NetInfoLike,
  type NetInfoStateLike,
  type NetworkQualityLevel,
  type NetworkQualitySnapshot,
  type NitroRTCVideoViewProps,
  type PluginComponentProps,
} from '../src/index.js';
import { formatDuration } from '../src/call-clock.js';
import { computeVoiceBarHeights } from '../src/components/MobileVoiceBars.js';
import {
  computeGridFrames,
  computePortraitStripFrames,
  pickSpeakerHero,
  pickVisiblePeers,
  resolveEffectiveLayoutMode,
} from '../src/components/stage-layout.js';

// ============================================================================
// Lightweight Stateful React 19 Headless Test Renderer (Zero react-dom / RN)
// ============================================================================

interface RenderedNode {
  readonly type: string;
  readonly props: Record<string, unknown>;
  readonly children: readonly RenderedValue[];
}

type RenderedValue = RenderedNode | string | number | null;

interface HookSlot {
  value: unknown;
  deps?: readonly unknown[];
  cleanup?: (() => void) | void;
  unsub?: (() => void) | null;
}

interface ComponentRecord {
  unmounted?: boolean;
  type: unknown;
  hooks: HookSlot[];
  classInstance?: Component<Record<string, unknown>, Record<string, unknown>>;
  pendingEffects: Array<{ slot: HookSlot; create: () => void | (() => void) }>;
  // React.memo bail-out bookkeeping
  dirty?: boolean;
  lastProps?: Record<string, unknown>;
  lastOutput?: ReactNode;
  lastRendered?: RenderedValue | RenderedValue[];
  contextReads?: Array<{ ctx: Context<unknown>; value: unknown }>;
}

function shallowEqualProps(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((k) => k in b && Object.is(a[k], b[k]))
  );
}

const REACT_INTERNALS = (
  React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
  }
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createTestRenderer(initialElement: ReactElement) {
  let rootElement = initialElement;
  const records = new Map<string, ComponentRecord>();
  const contextStack = new Map<Context<unknown>, unknown[]>();
  let mountedPaths = new Set<string>();
  let pendingRender = false;
  let tree: RenderedValue = null;

  const scheduleUpdate = () => {
    if (!pendingRender) {
      pendingRender = true;
      renderNow();
    }
  };

  function readContext<T>(ctx: Context<T>): T {
    const stack = contextStack.get(ctx as Context<unknown>);
    if (stack && stack.length > 0) {
      return stack[stack.length - 1] as T;
    }
    return (ctx as unknown as { _currentValue: T })._currentValue;
  }

  function cleanupRecord(record: ComponentRecord): void {
    record.unmounted = true;
    for (const slot of record.hooks) {
      if (typeof slot.cleanup === 'function') {
        try {
          slot.cleanup();
        } catch {
          // ignore
        }
        slot.cleanup = undefined;
      }
      if (typeof slot.unsub === 'function') {
        try {
          slot.unsub();
        } catch {
          // ignore
        }
        slot.unsub = null;
      }
    }
  }

  function renderNode(
    node: ReactNode,
    path: string,
    nextMounted: Set<string>,
    effectsToRun: Array<{ slot: HookSlot; create: () => void | (() => void) }>,
  ): RenderedValue | RenderedValue[] {
    if (node === null || node === undefined || typeof node === 'boolean') {
      return null;
    }
    if (typeof node === 'string' || typeof node === 'number') {
      return node;
    }
    if (Array.isArray(node)) {
      return node.flatMap((child, idx) => {
        const key =
          isValidElement(child) && child.key !== null ? `k:${String(child.key)}` : `i:${idx}`;
        const out = renderNode(child, `${path}/${key}`, nextMounted, effectsToRun);
        return Array.isArray(out) ? out : [out];
      });
    }
    if (!isValidElement(node)) {
      return null;
    }

    const el = node as ReactElement<Record<string, unknown>>;

    if (el.type === Fragment) {
      return renderNode(el.props.children as ReactNode, `${path}/frag`, nextMounted, effectsToRun);
    }

    // React 19 Context object directly rendered as `<MyContext.Provider>` OR `<MyContext>`
    const elTypeObj = el.type as unknown as {
      $$typeof?: symbol;
      _context?: Context<unknown>;
      _currentValue?: unknown;
    };
    const isContextProvider =
      typeof el.type === 'object' &&
      el.type !== null &&
      ('_context' in elTypeObj || '_currentValue' in elTypeObj);

    if (isContextProvider) {
      const ctxObj = (elTypeObj._context ?? (el.type as unknown as Context<unknown>));
      let stack = contextStack.get(ctxObj);
      if (!stack) {
        stack = [];
        contextStack.set(ctxObj, stack);
      }
      stack.push(el.props.value);
      try {
        return renderNode(
          el.props.children as ReactNode,
          `${path}/ctx`,
          nextMounted,
          effectsToRun,
        );
      } finally {
        stack.pop();
      }
    }

    // React.memo: same bail-out rule as React (shallow-equal props, no own state or context change)
    const memoInner = (el.type as unknown as { $$typeof?: symbol; type?: unknown }) ?? {};
    const isMemo =
      typeof el.type === 'object' && memoInner.$$typeof === Symbol.for('react.memo');
    const componentType = isMemo ? memoInner.type : el.type;

    if (typeof componentType === 'function') {
      const maybeClass = componentType as unknown as {
        prototype?: { isReactComponent?: unknown };
        getDerivedStateFromError?: (err: Error) => Record<string, unknown>;
        new (props: Record<string, unknown>): Component<
          Record<string, unknown>,
          Record<string, unknown>
        >;
      };

      let record = records.get(path);
      if (record && record.type !== componentType) {
        cleanupRecord(record);
        record = undefined;
      }
      if (!record) {
        record = { type: componentType, hooks: [], pendingEffects: [] };
        records.set(path, record);
      }
      nextMounted.add(path);

      if (maybeClass.prototype && maybeClass.prototype.isReactComponent) {
        let instance = record.classInstance;
        if (!instance) {
          instance = new maybeClass(el.props);
          instance.setState = ((partial: unknown) => {
            const next =
              typeof partial === 'function'
                ? (
                    partial as (
                      s: Record<string, unknown>,
                      p: Record<string, unknown>,
                    ) => Record<string, unknown>
                  )(instance!.state, instance!.props)
                : partial;
            instance!.state = { ...instance!.state, ...(next as Record<string, unknown>) };
            scheduleUpdate();
          }) as Component['setState'];
          record.classInstance = instance;
        } else {
          const prevProps = instance.props;
          (instance as { props: Record<string, unknown> }).props = el.props;
          instance.componentDidUpdate?.(prevProps, instance.state);
        }

        try {
          return renderNode(instance.render(), `${path}/cls`, nextMounted, effectsToRun);
        } catch (err) {
          if (maybeClass.getDerivedStateFromError) {
            const error = err instanceof Error ? err : new Error(String(err));
            const derived = maybeClass.getDerivedStateFromError(error);
            instance.state = { ...instance.state, ...derived };
            instance.componentDidCatch?.(error, { componentStack: `\n    at ${path}` });
            return renderNode(instance.render(), `${path}/cls-fb`, nextMounted, effectsToRun);
          }
          throw err;
        }
      }

      // Function component with full hook support
      let hookIndex = 0;
      const activeRecord = record;

      const hasPendingDescendant = (prefix: string): boolean => {
        const childPrefix = `${prefix}/`;
        for (const [recPath, rec] of records) {
          if (!recPath.startsWith(childPrefix)) continue;
          if (rec.dirty) return true;
          if (rec.contextReads?.some((read) => !Object.is(readContext(read.ctx), read.value))) {
            return true;
          }
        }
        return false;
      };

      if (
        isMemo &&
        !activeRecord.dirty &&
        activeRecord.lastProps &&
        shallowEqualProps(activeRecord.lastProps, el.props) &&
        activeRecord.contextReads?.every((read) => Object.is(readContext(read.ctx), read.value))
      ) {
        if (activeRecord.lastRendered !== undefined && !hasPendingDescendant(path)) {
          const childPrefix = `${path}/`;
          for (const recPath of records.keys()) {
            if (recPath.startsWith(childPrefix)) nextMounted.add(recPath);
          }
          return activeRecord.lastRendered;
        }
        const rendered = renderNode(activeRecord.lastOutput, `${path}/fn`, nextMounted, effectsToRun);
        activeRecord.lastRendered = rendered;
        return rendered;
      }
      activeRecord.dirty = false;
      activeRecord.contextReads = [];

      const getSlot = (init?: () => unknown): HookSlot => {
        const idx = hookIndex++;
        let slot = activeRecord.hooks[idx];
        if (!slot) {
          slot = { value: init ? init() : undefined };
          activeRecord.hooks[idx] = slot;
        }
        return slot;
      };

      const dispatcher = {
        useContext: <T,>(ctx: Context<T>): T => {
          const value = readContext(ctx);
          activeRecord.contextReads!.push({ ctx: ctx as Context<unknown>, value });
          return value;
        },
        useState: <T,>(initial: T | (() => T)) => {
          const slot = getSlot(() =>
            typeof initial === 'function' ? (initial as () => T)() : initial,
          );
          const setState = (next: T | ((prev: T) => T)) => {
            // Like React: nothing happens once the component is gone
            if (activeRecord.unmounted) return;
            const resolved =
              typeof next === 'function'
                ? (next as (prev: T) => T)(slot.value as T)
                : next;
            if (!Object.is(slot.value, resolved)) {
              slot.value = resolved;
              activeRecord.dirty = true;
              scheduleUpdate();
            }
          };
          return [slot.value as T, setState] as const;
        },
        useReducer: <S, A>(
          reducer: (s: S, a: A) => S,
          initialArg: unknown,
          init?: (arg: unknown) => S,
        ) => {
          const slot = getSlot(() => (init ? init(initialArg) : (initialArg as S)));
          const dispatch = (action: A) => {
            const next = reducer(slot.value as S, action);
            if (!Object.is(slot.value, next)) {
              slot.value = next;
              activeRecord.dirty = true;
              scheduleUpdate();
            }
          };
          return [slot.value as S, dispatch] as const;
        },
        useRef: <T,>(initial: T) => {
          const slot = getSlot(() => ({ current: initial }));
          return slot.value as { current: T };
        },
        useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
          const idx = hookIndex++;
          let slot = activeRecord.hooks[idx];
          if (!slot || depsChanged(slot.deps, deps)) {
            slot = { value: factory(), deps };
            activeRecord.hooks[idx] = slot;
          }
          return slot.value as T;
        },
        useCallback: <T extends (...args: never[]) => unknown>(
          cb: T,
          deps?: readonly unknown[],
        ) => {
          const idx = hookIndex++;
          let slot = activeRecord.hooks[idx];
          if (!slot || depsChanged(slot.deps, deps)) {
            slot = { value: cb, deps };
            activeRecord.hooks[idx] = slot;
          }
          return slot.value as T;
        },
        useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
          const idx = hookIndex++;
          let slot = activeRecord.hooks[idx];
          const shouldRun = !slot || deps === undefined || depsChanged(slot.deps, deps);
          if (!slot) {
            slot = { value: undefined, deps };
            activeRecord.hooks[idx] = slot;
          } else {
            slot.deps = deps;
          }
          if (shouldRun) {
            effectsToRun.push({ slot, create });
          }
        },
        useLayoutEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
          dispatcher.useEffect(create, deps);
        },
        useSyncExternalStore: <T,>(
          subscribe: (onStoreChange: () => void) => () => void,
          getSnapshot: () => T,
        ): T => {
          const slot = getSlot(() => ({ subscribe, snapshot: getSnapshot() }));
          const current = getSnapshot();
          const entry = slot.value as {
            subscribe: (onStoreChange: () => void) => () => void;
            snapshot: T;
          };
          entry.snapshot = current;
          if (!slot.unsub || entry.subscribe !== subscribe) {
            slot.unsub?.();
            entry.subscribe = subscribe;
            slot.unsub = subscribe(() => {
              const latest = getSnapshot();
              if (!Object.is(entry.snapshot, latest)) {
                entry.snapshot = latest;
                activeRecord.dirty = true;
                scheduleUpdate();
              }
            });
          }
          return current;
        },
      };

      const prevDispatcher = REACT_INTERNALS.H;
      REACT_INTERNALS.H = dispatcher;
      let output: ReactNode;
      try {
        output = (componentType as (p: Record<string, unknown>) => ReactNode)(el.props);
      } finally {
        REACT_INTERNALS.H = prevDispatcher;
      }
      activeRecord.lastProps = el.props;
      activeRecord.lastOutput = output;
      const rendered = renderNode(output, `${path}/fn`, nextMounted, effectsToRun);
      activeRecord.lastRendered = rendered;
      return rendered;
    }

    // Host element (e.g. 'RNView', 'RNText', 'RNPressable', custom string tags)
    const rawChildren = renderNode(
      el.props.children as ReactNode,
      `${path}/${String(el.type)}`,
      nextMounted,
      effectsToRun,
    );
    const flatChildren = Array.isArray(rawChildren)
      ? rawChildren.filter((c) => c !== null)
      : rawChildren !== null
        ? [rawChildren]
        : [];

    return {
      type: String(el.type),
      props: el.props,
      children: flatChildren,
    };
  }

  function renderNow(): void {
    pendingRender = false;
    const nextMounted = new Set<string>();
    const effectsToRun: Array<{ slot: HookSlot; create: () => void | (() => void) }> = [];

    const rendered = renderNode(rootElement, 'root', nextMounted, effectsToRun);
    tree = Array.isArray(rendered)
      ? { type: 'ROOT', props: {}, children: rendered }
      : rendered;

    // Unmount removed components and run their cleanup functions
    for (const prevPath of mountedPaths) {
      if (!nextMounted.has(prevPath)) {
        const rec = records.get(prevPath);
        if (rec) {
          cleanupRecord(rec);
          records.delete(prevPath);
        }
      }
    }
    mountedPaths = nextMounted;

    // Flush effects
    for (const eff of effectsToRun) {
      if (typeof eff.slot.cleanup === 'function') {
        try {
          eff.slot.cleanup();
        } catch {
          // ignore
        }
      }
      eff.slot.cleanup = eff.create();
    }
  }

  renderNow();

  return {
    getTree: () => tree,
    rerender: (nextEl: ReactElement) => {
      rootElement = nextEl;
      renderNow();
    },
    unmount: () => {
      for (const rec of records.values()) {
        cleanupRecord(rec);
      }
      records.clear();
      mountedPaths.clear();
      tree = null;
    },
  };
}

function findNodes(
  root: RenderedValue,
  predicate: (node: RenderedNode) => boolean,
  acc: RenderedNode[] = [],
): RenderedNode[] {
  if (!root || typeof root !== 'object') return acc;
  if (predicate(root)) {
    acc.push(root);
  }
  for (const child of root.children) {
    findNodes(child, predicate, acc);
  }
  return acc;
}

function findByTestId(root: RenderedValue, testID: string): RenderedNode | null {
  return findNodes(root, (n) => n.props.testID === testID)[0] ?? null;
}

function collectText(root: RenderedValue): string {
  if (root === null || root === undefined) return '';
  if (typeof root === 'string' || typeof root === 'number') return String(root);
  return root.children.map(collectText).join(' ');
}

// ============================================================================
// Shared Mock Helpers (Track, Stream, Transport, Device, NetInfo, CallKit)
// ============================================================================

function createFakeTrack(kind: 'audio' | 'video', id = `${kind}_track_1`): MediaTrackLike & {
  stopped: boolean;
} {
  return {
    id,
    kind,
    label: `Fake ${kind}`,
    enabled: true,
    readyState: 'live',
    stopped: false,
    stop() {
      this.stopped = true;
      (this as { readyState: string }).readyState = 'ended';
    },
  };
}

function createFakeStream(tracks: MediaTrackLike[], id = 'stream_1'): MediaStreamLike {
  const list = [...tracks];
  return {
    id,
    getTracks: () => [...list],
    getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => list.filter((t) => t.kind === 'video'),
  };
}

function createMockNetInfo() {
  const listeners = new Set<(state: NetInfoStateLike) => void>();
  let unsubCount = 0;

  const netInfo: NetInfoLike = {
    addEventListener(listener) {
      listeners.add(listener);
      // Match real @react-native-community/netinfo behavior: emit current snapshot immediately
      listener({
        type: 'wifi',
        isConnected: true,
        isInternetReachable: true,
        details: { ipAddress: '192.168.1.10' },
      });
      return () => {
        unsubCount += 1;
        listeners.delete(listener);
      };
    },
  };

  return {
    netInfo,
    emit(state: NetInfoStateLike) {
      for (const l of [...listeners]) {
        l(state);
      }
    },
    getListenerCount: () => listeners.size,
    getUnsubCount: () => unsubCount,
  };
}

class FakeTransport implements SignalingTransport {
  state: SignalingConnectionState = 'disconnected';
  readonly requests: Array<{ action: ClientAction; data: unknown }> = [];
  private readonly handlers = new Map<ClientAction, (data: unknown) => unknown>();

  onRequest(action: ClientAction, handler: (data: unknown) => unknown): void {
    this.handlers.set(action, handler);
  }

  async connect(): Promise<void> {
    this.state = 'connected';
  }

  async request<T = unknown>(action: ClientAction, data: unknown = {}): Promise<T> {
    this.requests.push({ action, data });
    const handler = this.handlers.get(action);
    if (handler) {
      return (await handler(data)) as T;
    }
    return {} as T;
  }

  onEvent(): () => void {
    return () => {};
  }

  onStateChange(): () => void {
    return () => {};
  }

  close(): void {
    this.state = 'closed';
  }
}

function createFakeDevice(capturedOptions: DeviceOptions[]) {
  const restartCalls: Array<{ transportId: string; iceParameters: unknown }> = [];

  const makeTransport = (id: string, direction: 'send' | 'recv'): MediaTransportLike => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    return {
      id,
      closed: false,
      direction,
      connectionState: 'connected',
      close() {
        (this as { closed: boolean }).closed = true;
      },
      async restartIce(params) {
        restartCalls.push({ transportId: id, iceParameters: params.iceParameters });
      },
      async produce(opts): Promise<MediaProducerLike> {
        const track = (opts?.track as MediaTrackLike | null) ?? createFakeTrack('audio');
        return {
          id: `prod_${id}`,
          kind: track.kind === 'video' ? 'video' : 'audio',
          closed: false,
          paused: false,
          track,
          appData: (opts?.appData as Record<string, unknown>) ?? {},
          pause() {
            (this as { paused: boolean }).paused = true;
          },
          resume() {
            (this as { paused: boolean }).paused = false;
          },
          close() {
            (this as { closed: boolean }).closed = true;
          },
          on() {},
        };
      },
      async consume(opts): Promise<MediaConsumerLike> {
        const kind = opts.kind === 'video' ? 'video' : 'audio';
        return {
          id: String(opts.id),
          producerId: String(opts.producerId),
          kind,
          closed: false,
          paused: false,
          track: createFakeTrack(kind, `remote_${kind}_track`),
          appData: (opts.appData as Record<string, unknown>) ?? {},
          pause() {},
          resume() {},
          close() {},
          on() {},
        };
      },
      on(event, fn) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(fn);
      },
    };
  };

  const factory = (options: DeviceOptions): MediaDeviceLike => {
    capturedOptions.push(options);
    return {
      loaded: true,
      handlerName: options.handlerName ?? 'Chrome111',
      rtpCapabilities: { codecs: [], headerExtensions: [] },
      async load() {},
      canProduce: () => true,
      createSendTransport: (opts) => makeTransport(opts.id, 'send'),
      createRecvTransport: (opts) => makeTransport(opts.id, 'recv'),
    };
  };

  return { factory, restartCalls };
}

function makeParticipant(
  role: string,
  peerId: string,
  displayName: string,
  permissions: Permission[],
): ParticipantSnapshot {
  return {
    peerId,
    participantId: `uid-${peerId}`,
    displayName,
    role,
    permissions,
    joinedAt: 1700000000000,
  };
}

function makeDoctor(peerId = 'peer-doc'): ParticipantSnapshot {
  return makeParticipant('doctor', peerId, 'Dr. Ada', [
    'media:audio',
    'media:video',
    'chat:send',
    'chat:file',
    'plugin:message',
    'recording:control',
    'room:lock',
    'room:lobby',
    'room:moderate',
    'room:close',
  ]);
}

function makePatient(peerId = 'peer-pat'): ParticipantSnapshot {
  return makeParticipant('patient', peerId, 'Sam Patient', [
    'media:audio',
    'media:video',
    'chat:send',
  ]);
}

function makeJoinSnapshot(me: ParticipantSnapshot): RoomStateSnapshot {
  return {
    roomId: 'visit-101',
    sessionId: 'sess-101',
    peerId: me.peerId,
    status: 'joined',
    locked: false,
    me,
    participants: [me],
    lobbyPeers: [],
    producers: [],
    iceServers: [],
    recording: { status: 'idle' },
  };
}

// ============================================================================
// 1. Nitro WebRTC + DeepFilterNet3 Media Adapter Tests
// ============================================================================

describe('createNitroWebRTCMediaAdapter', () => {
  test('uses handlerName Chrome111 and calls registerWebRTCGlobals exactly once', async () => {
    let registerCalls = 0;
    const capturedDeviceOptions: DeviceOptions[] = [];
    const { factory } = createFakeDevice(capturedDeviceOptions);
    const micTrack = createFakeTrack('audio', 'mic-1');

    const adapter = createNitroWebRTCMediaAdapter({
      registerWebRTCGlobals: () => {
        registerCalls += 1;
      },
      createDevice: factory,
      mediaDevices: {
        async getUserMedia() {
          return createFakeStream([micTrack]);
        },
      },
    });

    expect(adapter.engine).toBe('nitro-webrtc');
    expect(adapter.handlerName).toBe('Chrome111');
    expect(adapter.captureTimeoutMs).toBe(10_000);

    const device1 = await adapter.createDevice();
    const device2 = await adapter.createDevice();
    await adapter.getUserMedia({ audio: true });
    adapter.createMediaStream([micTrack]);

    expect(registerCalls).toBe(1);
    expect(adapter.isGlobalsRegistered()).toBe(true);
    expect(capturedDeviceOptions.length).toBe(2);
    expect(capturedDeviceOptions[0]!.handlerName).toBe('Chrome111');
    expect(capturedDeviceOptions[1]!.handlerName).toBe('Chrome111');
    expect(device1.handlerName).toBe('Chrome111');
    expect(device2.handlerName).toBe('Chrome111');
  });

  test('asks Android for the permission that matches the requested media', async () => {
    let answered = Promise.resolve();
    const requested: Array<{ camera: boolean; microphone: boolean }> = [];
    const adapter = createNitroWebRTCMediaAdapter({
      createDevice: createFakeDevice([]).factory,
      nitroWebRTC: {
        MediaDevices: {
          // Same argument order as the native module
          async requestPermissions(camera: boolean, microphone: boolean) {
            requested.push({ camera, microphone });
            await answered;
          },
        },
      },
      mediaDevices: {
        async getUserMedia() {
          return createFakeStream([createFakeTrack('audio', 'mic-1')]);
        },
      },
    });

    await adapter.getUserMedia({ video: true });
    await adapter.getUserMedia({ audio: true });
    expect(requested).toEqual([
      { camera: true, microphone: false },
      { camera: false, microphone: true },
    ]);

    // Android drops a second question asked while the first is on the screen
    requested.length = 0;
    let answer!: () => void;
    answered = new Promise((resolve) => (answer = resolve));
    void adapter.requestPermissions?.({ video: true });
    const second = adapter.requestPermissions?.({ audio: true });
    await tick();
    expect(requested).toEqual([{ camera: true, microphone: false }]);
    answer();
    await second;
    expect(requested).toHaveLength(2);
  });

  test('wires DeepFilterNet3 NoiseSuppressor attach/detach on live toggle AND deferred attach', async () => {
    const events: string[] = [];
    let currentlyAttached = false;

    const fakeSuppressor: DeepFilterNoiseSuppressorLike = {
      get isAttached() {
        return currentlyAttached;
      },
      attach(track) {
        currentlyAttached = true;
        events.push(`attach:${track.id}`);
      },
      detach() {
        currentlyAttached = false;
        events.push('detach');
      },
      setEnabled(enabled) {
        events.push(`setEnabled:${enabled}`);
      },
      dispose() {
        events.push('dispose');
      },
    };

    const audioTrack1 = createFakeTrack('audio', 'mic-track-1');
    const adapter = createNitroWebRTCMediaAdapter({
      registerWebRTCGlobals: () => {},
      noiseSuppressor: fakeSuppressor,
      mediaDevices: {
        async getUserMedia() {
          return createFakeStream([audioTrack1]);
        },
      },
    });

    // Enable DeepFilterNet3 BEFORE mic capture (Telemedicine default-on scenario!)
    await adapter.setNoiseSuppression!(true);
    expect(adapter.isNoiseSuppressionEnabled()).toBe(true);
    expect(events).toEqual([]); // deferred until audio track is captured

    // Capturing mic automatically attaches DeepFilterNet3 to the audio track
    await adapter.getUserMedia({ audio: true });
    expect(events).toEqual(['attach:mic-track-1', 'setEnabled:true']);
    expect(adapter.getActiveAudioTrack()).toBe(audioTrack1);

    // Live toggle OFF cleanly disables and detaches
    await adapter.setNoiseSuppression!(false);
    expect(adapter.isNoiseSuppressionEnabled()).toBe(false);
    expect(events).toEqual(['attach:mic-track-1', 'setEnabled:true', 'setEnabled:false', 'detach']);

    // Live toggle back ON re-attaches to the active mic track
    await adapter.setNoiseSuppression!(true);
    expect(events).toEqual([
      'attach:mic-track-1',
      'setEnabled:true',
      'setEnabled:false',
      'detach',
      'attach:mic-track-1',
      'setEnabled:true',
    ]);

    // Dispose detaches and disposes cleanly
    await adapter.dispose();
    expect(events).toEqual([
      'attach:mic-track-1',
      'setEnabled:true',
      'setEnabled:false',
      'detach',
      'attach:mic-track-1',
      'setEnabled:true',
      'detach',
      'dispose',
    ]);
  });

  test('triggers proactive ICE restart on Wi-Fi to 5G NetInfo transition without spurious initial restart', async () => {
    const mockNetInfo = createMockNetInfo();
    const capturedDeviceOptions: DeviceOptions[] = [];
    const { factory, restartCalls } = createFakeDevice(capturedDeviceOptions);

    const transport = new FakeTransport();
    const doctor = makeDoctor();
    transport.onRequest('session.join', () => makeJoinSnapshot(doctor));
    transport.onRequest('media.getRouterRtpCapabilities', () => ({
      rtpCapabilities: { codecs: [], headerExtensions: [] },
    }));
    transport.onRequest('media.createTransport', (data) => {
      const dir = (data as { direction: string }).direction;
      return {
        id: `t_${dir}`,
        iceParameters: { usernameFragment: 'u1', password: 'p1' },
        iceCandidates: [],
        dtlsParameters: { fingerprints: [] },
      };
    });
    transport.onRequest('media.restartIce', () => ({
      iceParameters: { usernameFragment: 'u_5g', password: 'p_5g' },
    }));

    const adapter = createNitroWebRTCMediaAdapter({
      registerWebRTCGlobals: () => {},
      createDevice: factory,
      netInfo: mockNetInfo.netInfo,
      networkChangeDebounceMs: 0,
    });

    const client = new MeetClient({
      transport,
      mediaAdapter: adapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'visit-101', token: 'tok' });

    // Initial NetInfo wifi snapshot MUST NOT trigger a spurious ICE restart
    expect(transport.requests.filter((r) => r.action === 'media.restartIce').length).toBe(0);
    expect(restartCalls.length).toBe(0);

    // Simulate OS handoff from Wi-Fi -> 5G cellular
    mockNetInfo.emit({
      type: 'cellular',
      isConnected: true,
      isInternetReachable: true,
      details: { cellularGeneration: '5g', ipAddress: '10.20.30.40' },
    });

    // Wait one microtask tick for async restartIce RPCs to settle
    await new Promise((r) => setTimeout(r, 10));

    const iceReqs = transport.requests.filter((r) => r.action === 'media.restartIce');
    expect(iceReqs.length).toBe(2); // send + recv transports
    expect(restartCalls.length).toBe(2);
    expect(restartCalls[0]!.iceParameters).toEqual({
      usernameFragment: 'u_5g',
      password: 'p_5g',
    });

    // Leave cleans up NetInfo subscription
    await client.leave();
    expect(mockNetInfo.getUnsubCount()).toBe(1);
    expect(mockNetInfo.getListenerCount()).toBe(0);
    await client.destroy();
  });

  test('enforces capture watchdog timeout and stops late-resolving hardware tracks', async () => {
    let resolveLateCapture!: (stream: MediaStreamLike) => void;
    const lateVideoTrack = createFakeTrack('video', 'late-cam');

    const adapter = createNitroWebRTCMediaAdapter({
      registerWebRTCGlobals: () => {},
      captureTimeoutMs: 40,
      mediaDevices: {
        getUserMedia: () =>
          new Promise<MediaStreamLike>((resolve) => {
            resolveLateCapture = resolve;
          }),
      },
    });

    await expect(adapter.getUserMedia({ video: true })).rejects.toBeInstanceOf(
      MediaCaptureTimeoutError,
    );

    // Late resolution after watchdog timeout must immediately stop leaked tracks
    resolveLateCapture(createFakeStream([lateVideoTrack]));
    await new Promise((r) => setTimeout(r, 10));
    expect(lateVideoTrack.stopped).toBe(true);
  });
});

// ============================================================================
// 2. Fallback react-native-webrtc Media Adapter Tests
// ============================================================================

describe('createFallbackRNWebRTCMediaAdapter', () => {
  test('uses handlerName ReactNative106, registers globals once, and enforces capture timeout', async () => {
    let registerCalls = 0;
    const capturedDeviceOptions: DeviceOptions[] = [];
    const { factory } = createFakeDevice(capturedDeviceOptions);
    const camTrack = createFakeTrack('video', 'rn-cam-1');

    const adapter = createFallbackRNWebRTCMediaAdapter({
      rnWebRTC: {
        registerGlobals() {
          registerCalls += 1;
        },
        mediaDevices: {
          async getUserMedia() {
            return createFakeStream([camTrack]);
          },
        },
      },
      createDevice: factory,
    });

    expect(adapter.engine).toBe('react-native-webrtc');
    expect(adapter.handlerName).toBe('ReactNative106');
    expect(adapter.captureTimeoutMs).toBe(10_000);

    const device = await adapter.createDevice();
    await adapter.getUserMedia({ video: true });
    await adapter.setNoiseSuppression!(true); // safe no-op for 1-line adapter swap

    expect(registerCalls).toBe(1);
    expect(device.handlerName).toBe('ReactNative106');
    expect(capturedDeviceOptions[0]!.handlerName).toBe('ReactNative106');

    // Also verifies timeout watchdog on fallback adapter
    const slowAdapter = createFallbackRNWebRTCMediaAdapter({
      registerGlobals: () => {},
      captureTimeoutMs: 30,
      mediaDevices: {
        getUserMedia: () => new Promise(() => {}),
      },
    });
    await expect(slowAdapter.getUserMedia({ audio: true })).rejects.toBeInstanceOf(
      MediaCaptureTimeoutError,
    );
  });
});

// ============================================================================
// 3. MobileVideoTile, Viewport Layer Selection & PluginErrorBoundary
// ============================================================================

describe('MobileVideoTile', () => {
  test('renders Nitro RTCVideoView, drives useViewportLayer on onLayout, and isolates throwing tile slots', async () => {
    const transport = new FakeTransport();
    const client = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      viewportLayerDebounceMs: 10,
    });

    const patient = makePatient();
    const videoTrack = createFakeTrack('video', 'nitro-track-42');
    const reportedErrors: Array<{ pluginId: string; message: string }> = [];

    const CustomNitroView = (props: NitroRTCVideoViewProps) => (
      <View
        testID="mock-nitro-rtc-video-view"
        accessibilityLabel={`${props.trackId}|${String(props.mirror)}|${props.objectFit}`}
      />
    );

    const plugins: MeetingPlugin[] = [
      {
        id: 'buggy-vitals-badge',
        slots: {
          'tile.badge': [
            {
              id: 'crash',
              component: () => {
                throw new Error('Vitals sensor crash');
              },
            },
          ],
        },
      },
      {
        id: 'healthy-overlay',
        slots: {
          'tile.overlay': [
            {
              id: 'ok-overlay',
              component: () => <Text testID="healthy-tile-overlay">Overlay OK</Text>,
            },
          ],
        },
      },
    ];

    const renderer = createTestRenderer(
      <MeetingProvider
        client={client}
        plugins={plugins}
        onPluginError={(pluginId, err) => {
          reportedErrors.push({ pluginId, message: err.message });
        }}
      >
        <MobileVideoTile
          peer={patient}
          videoTrack={videoTrack}
          consumerId="cons-video-1"
          isActiveSpeaker
          networkScore={8}
          videoViewComponent={CustomNitroView}
          slotErrorFallback={({ pluginId }) => (
            <Text testID={`tile-fallback-${pluginId}`}>Safe Badge Fallback</Text>
          )}
        />
      </MeetingProvider>,
    );

    // Nitro RTCVideoView rendered with correct trackId, mirror=false, objectFit=cover
    const nitroView = findByTestId(renderer.getTree(), 'mock-nitro-rtc-video-view');
    expect(nitroView).not.toBeNull();
    expect(nitroView!.props.accessibilityLabel).toBe('nitro-track-42|false|cover');

    // Network quality indicator rendered
    const qualityNode = findByTestId(renderer.getTree(), `tile-network-quality-${patient.peerId}`);
    expect(qualityNode).not.toBeNull();
    expect(qualityNode!.props.accessibilityLabel).toBe('Network quality good');

    // Buggy tile.badge isolated in PluginErrorBoundary while healthy tile.overlay still renders!
    expect(findByTestId(renderer.getTree(), 'tile-fallback-buggy-vitals-badge')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), 'healthy-tile-overlay')).not.toBeNull();
    expect(reportedErrors).toEqual([
      { pluginId: 'buggy-vitals-badge', message: 'Vitals sensor crash' },
    ]);

    // Trigger onLayout -> drives useViewportLayer -> media.setConsumerPreferredLayers
    const tileNode = findByTestId(renderer.getTree(), `mobile-video-tile-${patient.peerId}`)!;
    const onLayout = tileNode.props.onLayout as (ev: {
      nativeEvent: { layout: { x: number; y: number; width: number; height: number } };
    }) => void;

    onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 240, height: 180 } } });
    await new Promise((r) => setTimeout(r, 25));

    let layerReqs = transport.requests.filter((r) => r.action === 'media.setConsumerPreferredLayers');
    expect(layerReqs.length).toBe(1);
    expect(layerReqs[0]!.data).toEqual({ consumerId: 'cons-video-1', spatialLayer: 0 });

    // Resize tile to full width -> upgrades to spatialLayer 2 (720p)
    onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 720, height: 540 } } });
    await new Promise((r) => setTimeout(r, 25));

    layerReqs = transport.requests.filter((r) => r.action === 'media.setConsumerPreferredLayers');
    expect(layerReqs.length).toBe(2);
    expect(layerReqs[1]!.data).toEqual({ consumerId: 'cons-video-1', spatialLayer: 2 });

    renderer.unmount();
    await client.destroy();
  });
});

// ============================================================================
// 4. Built-in Mobile Plugins: Role/Permission Visibility, Consent & File Upload
// ============================================================================

describe('Built-in mobile plugins', () => {
  test('enforces permission visibility and handles interactive Recording Consent & S3 file upload/download', async () => {
    const transport = new FakeTransport();
    const openedUrls: Array<{ url: string; fileId: string }> = [];
    const uploadedPayloads: string[] = [];

    transport.onRequest('chat.requestUpload', () => ({
      fileId: 'file-lab-1',
      storageKey: 'rooms/visit-101/file-lab-1.pdf',
      uploadUrl: 'https://s3.local/presigned-put',
      method: 'PUT',
      headers: {},
      expiresAt: Date.now() + 60_000,
    }));
    transport.onRequest('chat.send', (data) => ({
      message: {
        messageId: 'msg-1',
        roomId: 'visit-101',
        senderPeerId: 'peer-doc',
        senderParticipantId: 'uid-peer-doc',
        senderDisplayName: 'Dr. Ada',
        text: (data as { text?: string }).text,
        attachments: [
          {
            fileId: 'file-lab-1',
            fileName: 'lab-report.pdf',
            mimeType: 'application/pdf',
            size: 4096,
            storageKey: 'rooms/visit-101/file-lab-1.pdf',
            uploadedBy: 'uid-peer-doc',
            uploadedAt: Date.now(),
          },
        ],
        createdAt: Date.now(),
      },
    }));
    transport.onRequest('chat.requestDownload', (data) => ({
      fileId: (data as { fileId: string }).fileId,
      downloadUrl: 'https://s3.local/presigned-get/lab-report.pdf',
      expiresAt: Date.now() + 300_000,
    }));

    const client = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      fileUploader: async ({ url, onProgress }) => {
        uploadedPayloads.push(url);
        onProgress(2048, 4096);
        onProgress(4096, 4096);
      },
    });

    const doctor = makeDoctor();
    const patient = makePatient();
    const waitingPeer = makePatient('peer-waiting');

    const pickedFile: UploadInput = {
      name: 'lab-report.pdf',
      type: 'application/pdf',
      size: 4096,
      data: new Uint8Array([1, 2, 3, 4]),
    };

    const plugins = createDefaultMobilePlugins({
      chat: {
        pickFile: async () => pickedFile,
        openUrl: (url, att: AttachmentDescriptor) => {
          openedUrls.push({ url, fileId: att.fileId });
        },
      },
    });

    // --- 4a. Doctor view: sees recording controls, lobby waiting banner, moderator controls, + File ---
    client.store.setState({
      connectionState: 'connected',
      roomId: 'visit-101',
      me: doctor,
      participants: { [doctor.peerId]: doctor, [patient.peerId]: patient },
      lobbyPeers: { [waitingPeer.peerId]: waitingPeer },
      recording: {
        status: 'consent_pending',
        recordingId: 'rec-42',
        consent: {
          recordingId: 'rec-42',
          required: true,
          requestedBy: doctor.peerId,
          requestedAt: Date.now(),
          responses: {},
        },
      },
    });

    const renderer = createTestRenderer(
      <MobileMeetingScreen client={client} plugins={plugins} title="Cardiology Visit" />,
    );

    // Top banners show BOTH recording consent banner AND lobby waiting banner for Doctor
    expect(findByTestId(renderer.getTree(), 'mobile-recording-consent-banner')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), 'mobile-lobby-waiting-banner')).not.toBeNull();

    // Press Accept on interactive Recording Consent banner -> sends recording.respondConsent RPC
    const acceptBtn = findByTestId(renderer.getTree(), 'mobile-recording-consent-accept')!;
    (acceptBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    expect(
      transport.requests.find((r) => r.action === 'recording.respondConsent')?.data,
    ).toEqual({
      recordingId: 'rec-42',
      decision: 'accepted',
    });

    // Open Overflow sheet -> Doctor sees Chat, Participants, AND Recording
    const overflowBtn = findByTestId(renderer.getTree(), 'mobile-toolbar-overflow')!;
    (overflowBtn.props.onPress as () => void)();
    expect(findByTestId(renderer.getTree(), 'mobile-overflow-item-chat-toggle')).not.toBeNull();
    expect(
      findByTestId(renderer.getTree(), 'mobile-overflow-item-participants-toggle'),
    ).not.toBeNull();
    expect(
      findByTestId(renderer.getTree(), 'mobile-overflow-item-recording-toggle'),
    ).not.toBeNull();

    // Open Participants panel via lobby banner button -> admits lobby peer & mutes patient
    const reviewLobbyBtn = findByTestId(renderer.getTree(), 'mobile-lobby-banner-review-btn')!;
    (reviewLobbyBtn.props.onPress as () => void)();
    expect(findByTestId(renderer.getTree(), 'mobile-participants-lobby-section')).not.toBeNull();
    expect(
      findByTestId(renderer.getTree(), `mobile-moderator-controls-${patient.peerId}`),
    ).not.toBeNull();

    const admitBtn = findByTestId(renderer.getTree(), `mobile-lobby-admit-${waitingPeer.peerId}`)!;
    (admitBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    expect(transport.requests.find((r) => r.action === 'lobby.admit')?.data).toEqual({
      peerId: waitingPeer.peerId,
    });

    // Open Chat panel -> Doctor sees + File button, uploads lab-report.pdf, and opens presigned download
    const overflowBtn2 = findByTestId(renderer.getTree(), 'mobile-toolbar-overflow')!;
    (overflowBtn2.props.onPress as () => void)();
    const chatItem = findByTestId(renderer.getTree(), 'mobile-overflow-item-chat-toggle')!;
    (chatItem.props.onPress as () => void)();

    const attachBtn = findByTestId(renderer.getTree(), 'mobile-chat-attach-btn')!;
    expect(attachBtn).not.toBeNull();
    (attachBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 15));

    // File is staged above the composer before sending
    expect(findByTestId(renderer.getTree(), 'mobile-chat-staged-strip')).not.toBeNull();
    const sendBtn = findByTestId(renderer.getTree(), 'mobile-chat-send-btn')!;
    (sendBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 20));

    expect(uploadedPayloads).toEqual(['https://s3.local/presigned-put']);
    expect(findByTestId(renderer.getTree(), 'mobile-chat-attachment-file-lab-1')).not.toBeNull();

    // Tap attachment -> requests presigned download URL and invokes openUrl
    const attChip = findByTestId(renderer.getTree(), 'mobile-chat-attachment-file-lab-1')!;
    (attChip.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 15));
    expect(openedUrls).toEqual([
      { url: 'https://s3.local/presigned-get/lab-report.pdf', fileId: 'file-lab-1' },
    ]);

    // --- 4b. Patient view: restricted role hides recording toggle, lobby banner, and + File ---
    client.store.setState({ me: patient });

    // Patient does NOT see lobby waiting banner, but DOES still see Recording Consent banner!
    expect(findByTestId(renderer.getTree(), 'mobile-lobby-waiting-banner')).toBeNull();
    expect(findByTestId(renderer.getTree(), 'mobile-recording-consent-banner')).not.toBeNull();

    // Patient does NOT see + File attach button (lacks chat:file permission)
    expect(findByTestId(renderer.getTree(), 'mobile-chat-attach-btn')).toBeNull();

    // Overflow sheet hides recording-toggle for Patient
    const overflowBtn3 = findByTestId(renderer.getTree(), 'mobile-toolbar-overflow')!;
    (overflowBtn3.props.onPress as () => void)();
    expect(findByTestId(renderer.getTree(), 'mobile-overflow-item-recording-toggle')).toBeNull();

    // Patient presses Decline on Recording Consent banner
    const declineBtn = findByTestId(renderer.getTree(), 'mobile-recording-consent-decline')!;
    (declineBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    const consentReqs = transport.requests.filter((r) => r.action === 'recording.respondConsent');
    expect(consentReqs[consentReqs.length - 1]!.data).toEqual({
      recordingId: 'rec-42',
      decision: 'declined',
    });

    renderer.unmount();
    await client.destroy();
  });

  test('MS-09: loads earlier messages when the chat opens, once per call', async () => {
    const transport = new FakeTransport();
    let historyCalls = 0;
    transport.onRequest('chat.getHistory', () => {
      historyCalls += 1;
      return {
        messages: [
          {
            messageId: 'm-old',
            roomId: 'visit-101',
            senderPeerId: 'peer-patient',
            senderParticipantId: 'pat-1',
            senderDisplayName: 'Sam',
            text: 'Sent before you joined',
            attachments: [],
            createdAt: 1_700_000_000_000,
          },
        ],
      };
    });
    const client = new MeetClient({ transport, heartbeatIntervalMs: 0, enableEncryption: false });
    const doctor = makeDoctor();
    client.store.setState({
      connectionState: 'connected',
      roomId: 'visit-101',
      me: doctor,
      participants: { [doctor.peerId]: doctor },
    });
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[createMobileChatPlugin({ placement: 'primary' })]}
      />,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(historyCalls).toBe(0);

    (findByTestId(renderer.getTree(), 'mobile-toolbar-plugin-chat-toggle')!.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    expect(historyCalls).toBe(1);
    expect(collectText(renderer.getTree())).toContain('Sent before you joined');

    client.store.setState({ connectionState: 'reconnecting' });
    await new Promise((r) => setTimeout(r, 10));
    client.store.setState({ connectionState: 'connected' });
    await new Promise((r) => setTimeout(r, 10));
    // The client itself fetches what was missed, so the chat doesn't ask again
    expect(historyCalls).toBe(1);
    expect(client.getSnapshot().messages).toHaveLength(1);

    renderer.unmount();
    await client.destroy();
  });

  test('displays live upload progress and cancels in-flight S3 upload from mobile chat panel', async () => {
    const transport = new FakeTransport();
    transport.onRequest('chat.requestUpload', () => ({
      fileId: 'file-xray-99',
      storageKey: 'rooms/visit-101/xray.png',
      uploadUrl: 'https://s3.local/presigned-xray',
      method: 'PUT',
      headers: {},
      expiresAt: Date.now() + 60_000,
    }));

    let abortedByCancel = false;
    const client = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      fileUploader: ({ signal, onProgress }) =>
        new Promise<void>((_resolve, reject) => {
          onProgress(512, 1024);
          signal.addEventListener('abort', () => {
            abortedByCancel = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });

    const doctor = makeDoctor();
    client.store.setState({
      connectionState: 'connected',
      roomId: 'visit-101',
      me: doctor,
      participants: { [doctor.peerId]: doctor },
    });

    const chatPlugin = createMobileChatPlugin({
      placement: 'primary',
      pickFile: async () => ({
        name: 'chest-xray.png',
        type: 'image/png',
        size: 1024,
        data: new Uint8Array(1024),
      }),
    });
    const participantsPlugin = createMobileParticipantsPlugin();
    const recordingPlugin = createMobileRecordingPlugin();

    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[chatPlugin, participantsPlugin, recordingPlugin]}
      />,
    );

    // Open Chat panel, stage image attachment, then press Send to start S3 upload
    (findByTestId(renderer.getTree(), 'mobile-toolbar-plugin-chat-toggle')!.props.onPress as () => void)();
    (findByTestId(renderer.getTree(), 'mobile-chat-attach-btn')!.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    expect(findByTestId(renderer.getTree(), 'mobile-chat-staged-strip')).not.toBeNull();
    (findByTestId(renderer.getTree(), 'mobile-chat-send-btn')!.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 15));

    const uploads = Object.values(client.getSnapshot().uploads);
    expect(uploads.length).toBe(1);
    const uploadId = uploads[0]!.uploadId;
    expect(collectText(findByTestId(renderer.getTree(), `mobile-chat-upload-${uploadId}`))).toContain(
      'Uploading 50%',
    );

    // Press Cancel button -> aborts in-flight S3 PUT
    const cancelBtn = findByTestId(renderer.getTree(), `mobile-chat-upload-cancel-${uploadId}`)!;
    (cancelBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));

    expect(abortedByCancel).toBe(true);
    expect(client.getSnapshot().uploads[uploadId]!.status).toBe('cancelled');

    renderer.unmount();
    await client.destroy();
  });
});

// ============================================================================
// 5. keepMounted Bottom Sheet Persistence & PluginErrorBoundary Isolation
// ============================================================================

describe('MobileMeetingScreen: keepMounted bottom sheet & PluginErrorBoundary', () => {
  test('keeps keepMounted bottom sheet mounted with preserved state when collapsed/switched and isolates throwing panel', async () => {
    const transport = new FakeTransport();
    const client = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    const doctor = makeDoctor();
    client.store.setState({
      connectionState: 'connected',
      roomId: 'visit-rx',
      me: doctor,
      participants: { [doctor.peerId]: doctor },
    });

    let rxMountCount = 0;
    let rxUnmountCount = 0;
    let transientMountCount = 0;
    let transientUnmountCount = 0;
    const reportedErrors: Array<{ pluginId: string; message: string }> = [];

    function EPrescriptionPanel(_props: PluginComponentProps): ReactNode {
      const [note, setNote] = useState('initial');
      useEffect(() => {
        rxMountCount += 1;
        return () => {
          rxUnmountCount += 1;
        };
      }, []);

      return (
        <View testID="rx-panel-body">
          <Text testID="rx-draft-value">{note}</Text>
          <Pressable
            testID="rx-update-draft-btn"
            onPress={() => setNote('Amoxicillin 500mg TID x7d')}
          >
            <Text>Save Draft</Text>
          </Pressable>
        </View>
      );
    }

    function TransientPanel(_props: PluginComponentProps): ReactNode {
      useEffect(() => {
        transientMountCount += 1;
        return () => {
          transientUnmountCount += 1;
        };
      }, []);
      return <Text testID="transient-panel-body">Transient Info</Text>;
    }

    function CrashingPanel(): ReactNode {
      throw new Error('EHR lab plugin crashed');
    }

    const plugins: MeetingPlugin[] = [
      {
        id: 'telemed-rx',
        panels: [
          {
            id: 'rx',
            title: 'e-Prescription',
            keepMounted: true,
            order: 1,
            component: EPrescriptionPanel,
          },
        ],
        toolbar: [
          {
            id: 'open-rx',
            label: 'Rx',
            placement: 'primary',
            order: 1,
            onPress: (ctx) => ctx.commands.togglePanel('rx'),
          },
        ],
      },
      {
        id: 'transient-info',
        panels: [
          {
            id: 'transient',
            title: 'Visit Info',
            keepMounted: false,
            order: 2,
            component: TransientPanel,
          },
        ],
        toolbar: [
          {
            id: 'open-transient',
            label: 'Info',
            placement: 'primary',
            order: 2,
            onPress: (ctx) => ctx.commands.togglePanel('transient'),
          },
        ],
      },
      {
        id: 'crashing-ehr',
        panels: [
          {
            id: 'broken',
            title: 'Broken EHR',
            keepMounted: false,
            order: 3,
            component: CrashingPanel,
          },
        ],
        toolbar: [
          {
            id: 'open-broken',
            label: 'Broken',
            placement: 'primary',
            order: 3,
            onPress: (ctx) => ctx.commands.openPanel('broken'),
          },
        ],
      },
    ];

    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={plugins}
        onPluginError={(pluginId, err) => {
          reportedErrors.push({ pluginId, message: err.message });
        }}
      />,
    );

    // 1. Open keepMounted e-Prescription panel -> mounts once and edits draft
    (findByTestId(renderer.getTree(), 'mobile-toolbar-plugin-open-rx')!.props.onPress as () => void)();
    expect(rxMountCount).toBe(1);
    expect(rxUnmountCount).toBe(0);
    expect(findByTestId(renderer.getTree(), 'mobile-panel-active-rx')).not.toBeNull();

    (findByTestId(renderer.getTree(), 'rx-update-draft-btn')!.props.onPress as () => void)();
    expect(collectText(findByTestId(renderer.getTree(), 'rx-draft-value'))).toBe(
      'Amoxicillin 500mg TID x7d',
    );

    // 2. Switch to non-keepMounted transient panel -> Rx stays mounted while hidden!
    (
      findByTestId(renderer.getTree(), 'mobile-toolbar-plugin-open-transient')!.props
        .onPress as () => void
    )();
    expect(transientMountCount).toBe(1);
    expect(rxMountCount).toBe(1);
    expect(rxUnmountCount).toBe(0);
    expect(findByTestId(renderer.getTree(), 'mobile-panel-hidden-rx')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), 'mobile-panel-active-transient')).not.toBeNull();

    // 3. Collapse sheet -> transient unmounts, Rx STILL stays mounted with draft intact!
    (findByTestId(renderer.getTree(), 'mobile-panel-close-btn')!.props.onPress as () => void)();
    expect(transientUnmountCount).toBe(1);
    expect(rxUnmountCount).toBe(0);
    expect(findByTestId(renderer.getTree(), 'mobile-panel-hidden-rx')).not.toBeNull();

    // 4. Re-open Rx -> STILL mounted only once, and draft prescription is preserved!
    (findByTestId(renderer.getTree(), 'mobile-toolbar-plugin-open-rx')!.props.onPress as () => void)();
    expect(rxMountCount).toBe(1);
    expect(rxUnmountCount).toBe(0);
    expect(collectText(findByTestId(renderer.getTree(), 'rx-draft-value'))).toBe(
      'Amoxicillin 500mg TID x7d',
    );

    // 5. Open crashing EHR plugin -> PluginErrorBoundary isolates crash, toolbar & call survive!
    (
      findByTestId(renderer.getTree(), 'mobile-toolbar-plugin-open-broken')!.props
        .onPress as () => void
    )();
    expect(findByTestId(renderer.getTree(), 'plugin-error-fallback-crashing-ehr')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), 'mobile-toolbar')).not.toBeNull();
    expect(reportedErrors).toEqual([
      { pluginId: 'crashing-ehr', message: 'EHR lab plugin crashed' },
    ]);

    renderer.unmount();
    await client.destroy();
  });
});

// ============================================================================
// 6. AudioRouteSheet & CallKit MeetClient Adapter
// ============================================================================

describe('AudioRouteSheet & CallKit binding', () => {
  test('lists CallKit audio routes, switches route, and toggles DeepFilterNet3 noise suppression', async () => {
    const routes: AudioRoute[] = [
      { id: 'earpiece', kind: 'earpiece', name: 'iPhone' },
      { id: 'speaker', kind: 'speaker', name: 'Speaker' },
      { id: 'bt-1', kind: 'bluetooth', name: 'AirPods Pro' },
      { id: 'wired-1', kind: 'wired-headset', name: 'USB-C Headset' },
    ];

    let currentSession: AudioSessionState = {
      active: true,
      callId: 'visit-55',
      currentRoute: routes[1],
      availableRoutes: routes,
      owner: 'callkit',
      revision: 1,
    };

    const requestedRoutes: Array<{ callId: string; routeId: string }> = [];
    const audioListeners = new Set<(state: AudioSessionState) => void>();

    const fakeCallKit = {
      getAudioSessionState: () => currentSession,
      onAudioSessionChanged: (listener: (state: AudioSessionState) => void) => {
        audioListeners.add(listener);
        return () => audioListeners.delete(listener);
      },
      requestAudioRoute: async (callId: string, routeId: string) => {
        requestedRoutes.push({ callId, routeId });
        const picked = routes.find((r) => r.id === routeId) ?? routes[0]!;
        currentSession = {
          ...currentSession,
          currentRoute: picked,
          revision: currentSession.revision + 1,
        };
        for (const l of audioListeners) l(currentSession);
        return currentSession;
      },
      presentAudioRoutePicker: async () => true,
    } as unknown as MeetCallKit;

    const noiseToggles: boolean[] = [];
    const transport = new FakeTransport();
    const client = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      mediaAdapter: createNitroWebRTCMediaAdapter({
        registerWebRTCGlobals: () => {},
        noiseSuppressor: {
          attach: () => {},
          detach: () => {},
          setEnabled: (enabled) => {
            noiseToggles.push(enabled);
          },
        },
      }),
    });

    let closedCount = 0;

    const renderer = createTestRenderer(
      <MeetingProvider client={client}>
        <AudioRouteSheet
          visible
          inline
          callKit={fakeCallKit}
          callId="visit-55"
          onClose={() => {
            closedCount += 1;
          }}
        />
      </MeetingProvider>,
    );

    // Renders all 4 OS audio routes
    expect(findByTestId(renderer.getTree(), 'audio-route-option-earpiece')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), 'audio-route-option-speaker')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), 'audio-route-option-bt-1')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), 'audio-route-option-wired-1')).not.toBeNull();

    // Toggle DeepFilterNet3 Noise Suppression live
    const df3Btn = findByTestId(renderer.getTree(), 'audio-sheet-noise-suppression-toggle')!;
    (df3Btn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    expect(client.getSnapshot().noiseSuppressionEnabled).toBe(true);

    // Select Bluetooth route
    const btBtn = findByTestId(renderer.getTree(), 'audio-route-option-bt-1')!;
    (btBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));

    expect(requestedRoutes).toEqual([{ callId: 'visit-55', routeId: 'bt-1' }]);
    expect(closedCount).toBe(1);

    // Also test adaptMeetClientForCallKit
    const adapted = adaptMeetClientForCallKit(client);
    client.store.setState({ connectionState: 'connected' });
    await adapted.setMicMuted(true);
    expect(client.getSnapshot().micMuted).toBe(true);
    await adapted.setHeld!(true);
    expect(client.getSnapshot().connectionState).toBe('held');
    await adapted.setHeld!(false);
    expect(client.getSnapshot().connectionState).toBe('connected');
    await adapted.leave();
    expect(client.getSnapshot().connectionState).toBe('ended');

    expect(noiseToggles).toBeDefined();

    renderer.unmount();
    await client.destroy();
  });

  test('binds MobileMeetingScreen callKit prop via bindCallKitToMeetClient for mute, hold, and hangup', async () => {
    const transport = new FakeTransport();
    const client = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    const doctor = makeDoctor();
    client.store.setState({
      connectionState: 'connected',
      roomId: 'visit-callkit',
      me: doctor,
      participants: { [doctor.peerId]: doctor },
      micMuted: false,
    });

    let seq = 1;
    let snapshot: CallSnapshot = {
      callId: 'call-99',
      direction: 'outgoing',
      mediaType: 'video',
      displayName: 'Dr. Ada',
      handle: 'visit-callkit',
      system: 'accepted',
      session: 'joined',
      isMuted: false,
      isHeld: false,
      seq,
      createdAt: Date.now(),
    };

    const callListeners = new Set<(t: CallTransition) => void>();
    const emitTransition = (
      kind: CallTransition['kind'],
      patch: Partial<CallSnapshot>,
      reason?: CallEndReason,
    ) => {
      seq += 1;
      snapshot = { ...snapshot, ...patch, seq, ...(reason ? { endReason: reason } : {}) };
      const t: CallTransition = {
        seq,
        at: Date.now(),
        callId: snapshot.callId,
        kind,
        owner: 'system',
        ...(reason ? { reason } : {}),
        snapshot,
      };
      for (const l of callListeners) l(t);
    };

    const callKitCommands: string[] = [];
    const mockCallKit = {
      getCall: (id: string) => (id === snapshot.callId ? snapshot : null),
      getAudioSessionState: (): AudioSessionState => ({
        active: true,
        callId: snapshot.callId,
        currentRoute: { id: 'speaker', kind: 'speaker', name: 'Speaker' },
        availableRoutes: [{ id: 'speaker', kind: 'speaker', name: 'Speaker' }],
        owner: 'callkit',
        revision: 1,
      }),
      onAudioSessionChanged: () => () => {},
      onCallTransition: (_callId: string, listener: (t: CallTransition) => void) => {
        callListeners.add(listener);
        return () => callListeners.delete(listener);
      },
      onResync: () => () => {},
      setSessionPhase: async (_id: string, phase: CallSnapshot['session']): Promise<CommandResult> => {
        emitTransition('session', { session: phase });
        return { snapshot, changed: true };
      },
      setMuted: async (_id: string, muted: boolean): Promise<CommandResult> => {
        callKitCommands.push(`setMuted:${muted}`);
        emitTransition('muted', { isMuted: muted });
        return { snapshot, changed: true };
      },
      setHeld: async (_id: string, held: boolean): Promise<CommandResult> => {
        callKitCommands.push(`setHeld:${held}`);
        emitTransition('held', { isHeld: held });
        return { snapshot, changed: true };
      },
      end: async (_id: string, reason: CallEndReason = 'local-ended'): Promise<CommandResult> => {
        callKitCommands.push(`end:${reason}`);
        emitTransition('system', { system: 'ended' }, reason);
        return { snapshot, changed: true };
      },
    } as unknown as MeetCallKit;

    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        callKit={{ callKit: mockCallKit, callId: 'call-99', autoJoin: false }}
      />,
    );

    // 1. Pressing toolbar Mic routes through CallKit first -> native transition mutes MeetClient!
    (findByTestId(renderer.getTree(), 'mobile-toolbar-mic')!.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 15));
    expect(callKitCommands).toContain('setMuted:true');
    expect(client.getSnapshot().micMuted).toBe(true);

    // 2. Native CallKit hold event pauses MeetClient -> shows Call On Hold overlay
    emitTransition('held', { isHeld: true });
    await new Promise((r) => setTimeout(r, 15));
    expect(client.getSnapshot().connectionState).toBe('held');
    expect(findByTestId(renderer.getTree(), 'mobile-held-overlay')).not.toBeNull();

    // 3. Pressing Resume Call routes through CallKit setHeld(false) -> resumes MeetClient
    (findByTestId(renderer.getTree(), 'mobile-resume-hold-btn')!.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 15));
    expect(callKitCommands).toContain('setHeld:false');
    expect(client.getSnapshot().connectionState).toBe('connected');

    // 4. Pressing End Call routes through CallKit end('local-ended')
    // (this doctor may also end the call for everyone, so they choose first)
    press(renderer, 'mobile-toolbar-end-call');
    press(renderer, 'mobile-leave-call-btn');
    await new Promise((r) => setTimeout(r, 15));
    expect(callKitCommands).toContain('end:local-ended');

    renderer.unmount();
    await client.destroy();
  });
});

// ============================================================================
// 7. White-Label Theme, Brand, Labels & Direction
// ============================================================================

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function press(renderer: ReturnType<typeof createTestRenderer>, testID: string): void {
  const node = findByTestId(renderer.getTree(), testID);
  if (!node) throw new Error(`Nothing to press: ${testID}`);
  (node.props.onPress as () => void)();
}

/** Resolves nested React Native style arrays, with later entries winning. */
function flattenStyle(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>(
      (acc, entry) => ({ ...acc, ...flattenStyle(entry) }),
      {},
    );
  }
  return style && typeof style === 'object' ? (style as Record<string, unknown>) : {};
}

function createCallClient(me: ParticipantSnapshot | null, peers: ParticipantSnapshot[] = []) {
  const transport = new FakeTransport();
  const client = new MeetClient({ transport, heartbeatIntervalMs: 0, enableEncryption: false });
  if (me) {
    client.store.setState({
      connectionState: 'connected',
      roomId: 'visit-101',
      me,
      participants: Object.fromEntries([me, ...peers].map((peer) => [peer.peerId, peer])),
    });
  }
  return { transport, client };
}

function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe('White-label theming', () => {
  test('ships three presets whose text stays readable', () => {
    expect(mobileMeetDarkTheme.tokens.colors.canvas).toBe('#0b0f17');
    expect(mobileClinicalLightTheme.tokens.colors.accent).toBe('#0d9488');

    for (const theme of [mobileMeetDarkTheme, mobileMeetLightTheme, mobileClinicalLightTheme]) {
      const { colors } = theme.tokens;
      expect(theme.brand?.name).toBeUndefined();
      for (const [fg, bg] of [
        [colors.text, colors.canvas],
        [colors.text, colors.surface],
        [colors.textMuted, colors.surface],
        [colors.onAccent, colors.accentStrong],
        [colors.onDanger, colors.danger],
        [colors.bubbleMineText, colors.bubbleMine],
        [colors.bubbleOtherText, colors.bubbleOther],
      ] as const) {
        expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test('createMobileMeetTheme overrides only what the host supplies', () => {
    const theme = createMobileMeetTheme({
      base: mobileMeetLightTheme,
      name: 'acme',
      tokens: {
        colors: { accent: '#7c3aed' },
        radii: { sheet: 12 },
        typography: { title: { fontSize: 22 } },
      },
      fontFamily: { '700': 'Acme-Bold' },
      brand: { name: 'Acme Care' },
      labels: { join: 'Join visit' },
      rtl: true,
    });
    const base = mobileMeetLightTheme.tokens;

    expect(theme.colorScheme).toBe('light');
    expect(theme.rtl).toBe(true);
    expect(theme.tokens.colors).toEqual({ ...base.colors, accent: '#7c3aed' });
    expect(theme.tokens.radii).toEqual({ ...base.radii, sheet: 12 });
    expect(theme.tokens.typography.title).toEqual({
      ...base.typography.title,
      fontSize: 22,
      fontFamily: 'Acme-Bold',
    });
    expect(theme.tokens.typography.body).toEqual(base.typography.body);
    // The preset itself is never mutated
    expect(mobileMeetLightTheme.tokens.colors.accent).not.toBe('#7c3aed');

    const nested = createMobileMeetTheme({ base: theme, labels: { rejoin: 'Return' } });
    expect(nested.labels).toEqual({ join: 'Join visit', rejoin: 'Return' });
    expect(nested.brand?.name).toBe('Acme Care');
  });

  test('applies theme, brand, labels and direction to the whole screen, and live theme changes', async () => {
    const { client } = createCallClient(null);
    const common = {
      client,
      joinOptions: { roomId: 'visit-101', token: 'tok' },
      brand: { name: 'Acme Care', logo: <Text testID="acme-logo">A</Text> },
    };
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        {...common}
        theme={mobileClinicalLightTheme}
        labels={{ join: 'Enter visit' }}
        rtl
      />,
    );

    const screen = () => findByTestId(renderer.getTree(), 'mobile-meeting-screen-prejoin')!;
    expect(collectText(screen())).toContain('Acme Care');
    expect(findByTestId(renderer.getTree(), 'acme-logo')).not.toBeNull();
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-prejoin-join-btn'))).toContain(
      'Enter visit',
    );
    expect(flattenStyle(screen().props.style)).toMatchObject({
      backgroundColor: mobileClinicalLightTheme.tokens.colors.canvas,
      direction: 'rtl',
    });

    renderer.rerender(<MobileMeetingScreen {...common} theme={mobileMeetDarkTheme} rtl={false} />);
    expect(flattenStyle(screen().props.style)).toMatchObject({
      backgroundColor: '#0b0f17',
      direction: 'ltr',
    });
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-prejoin-join-btn'))).toContain(
      DEFAULT_MOBILE_MEET_LABELS.join,
    );

    renderer.unmount();
    await client.destroy();
  });

  test('exposes the active theme to host plugins', async () => {
    const { client } = createCallClient(makeDoctor());
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        theme={mobileClinicalLightTheme}
        plugins={[
          {
            id: 'themed',
            slots: {
              floating: [
                {
                  id: 'swatch',
                  component: () => (
                    <Text testID="swatch">{useMobileMeetTheme().tokens.colors.accent}</Text>
                  ),
                },
              ],
            },
          },
        ]}
      />,
    );
    expect(collectText(findByTestId(renderer.getTree(), 'swatch'))).toBe('#0d9488');
    renderer.unmount();
    await client.destroy();
  });
});

// ============================================================================
// 8. Stage Layout, Tile Memoisation & Meeting Chrome
// ============================================================================

describe('Meeting stage & chrome', () => {
  test('lays out 1:1 full-bleed with tap-to-swap, then switches to a grid', async () => {
    const doctor = makeDoctor();
    const patient = makePatient();
    const { client } = createCallClient(doctor, [patient]);
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} />);
    const has = (testID: string) => findByTestId(renderer.getTree(), testID) !== null;

    expect(has(`stage-full-${patient.peerId}`)).toBe(true);
    expect(has(`stage-self-view-${doctor.peerId}`)).toBe(true);

    press(renderer, `tile-press-${doctor.peerId}`);
    expect(has(`stage-full-${doctor.peerId}`)).toBe(true);
    expect(has(`stage-self-view-${patient.peerId}`)).toBe(true);

    const nurse = makePatient('peer-nurse');
    const guardian = makePatient('peer-guardian');
    client.store.setState((prev) => ({
      ...prev,
      participants: {
        ...prev.participants,
        [nurse.peerId]: nurse,
        [guardian.peerId]: guardian,
      },
    }));
    for (const peer of [doctor, patient, nurse, guardian]) {
      expect(has(`stage-cell-${peer.peerId}`)).toBe(true);
    }

    // Everyone else leaves: the waiting card returns
    client.store.setState({ participants: { [doctor.peerId]: doctor } });
    expect(has('mobile-waiting-for-peers')).toBe(true);

    renderer.unmount();
    await client.destroy();
  });

  test('grid frames tile the stage exactly and overflow keeps the active speaker visible', () => {
    for (const landscape of [false, true]) {
      for (let count = 1; count <= 6; count += 1) {
        const frames = computeGridFrames(count, landscape);
        const area = frames.reduce(
          (sum, f) => sum + (parseFloat(f.width) * parseFloat(f.height)) / 10_000,
          0,
        );
        expect(frames).toHaveLength(count);
        expect(area).toBeCloseTo(1, 3);
      }
    }
    expect(computeGridFrames(4, false).map((f) => [f.start, f.top])).toEqual([
      ['0%', '0%'],
      ['50%', '0%'],
      ['0%', '50%'],
      ['50%', '50%'],
    ]);

    const peers = ['a', 'b', 'c', 'd'].map((peerId) => ({ peerId }));
    const { visible, hidden } = pickVisiblePeers(peers, 2, 'd');
    expect(visible.map((p) => p.peerId)).toEqual(['a', 'd']);
    expect(hidden.map((p) => p.peerId)).toEqual(['b', 'c']);
  });

  test('chat traffic never re-renders video surfaces, while a score change updates its own tile', async () => {
    const doctor = makeDoctor();
    const patient = makePatient();
    const { client } = createCallClient(doctor, [patient]);
    const track = createFakeTrack('video', 'remote-cam');
    const remoteVideo = {
      consumerId: 'cons-1',
      producerId: 'prod-1',
      peerId: patient.peerId,
      kind: 'video',
      source: 'webcam',
      track,
      stream: createFakeStream([track]),
      paused: false,
      producerPaused: false,
    };
    client.store.setState({
      remoteStreamsByPeer: { [patient.peerId]: { video: remoteVideo } },
    } as unknown as Parameters<typeof client.store.setState>[0]);

    let surfaceRenders = 0;
    const renderVideo = () => {
      surfaceRenders += 1;
      return <View testID="video-surface" />;
    };
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[createMobileChatPlugin()]}
        renderVideo={renderVideo}
      />,
    );
    expect(findByTestId(renderer.getTree(), 'video-surface')).not.toBeNull();

    const before = surfaceRenders;
    for (let i = 0; i < 5; i += 1) {
      client.store.setState((prev) => ({
        ...prev,
        messages: [
          ...prev.messages,
          {
            messageId: `m-${i}`,
            roomId: 'visit-101',
            senderPeerId: patient.peerId,
            senderParticipantId: patient.participantId,
            senderDisplayName: patient.displayName,
            text: `Message ${i}`,
            attachments: [],
            createdAt: 1700000001000 + i,
          },
        ],
      }));
    }
    expect(surfaceRenders).toBe(before);

    // Unread messages surface on the overflow button, and clear once chat has been opened
    const moreLabel = () =>
      collectText(findByTestId(renderer.getTree(), 'mobile-toolbar-overflow'));
    expect(moreLabel()).toContain('5');
    press(renderer, 'mobile-toolbar-overflow');
    press(renderer, 'mobile-overflow-item-chat-toggle');
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-panel-active-chat'))).toContain(
      'Message 4',
    );
    press(renderer, 'mobile-panel-close-btn');
    expect(moreLabel()).not.toContain('5');

    const quality = () =>
      findByTestId(renderer.getTree(), `tile-network-quality-${patient.peerId}`)?.props
        .accessibilityLabel;
    const setScore = (score: number) =>
      client.store.setState({
        consumerScores: { 'cons-1': { consumerId: 'cons-1', score, producerScore: score } },
      } as unknown as Parameters<typeof client.store.setState>[0]);
    setScore(9);
    expect(quality()).toBe(DEFAULT_MOBILE_MEET_LABELS.networkQuality('good'));
    setScore(2);
    expect(quality()).toBe(DEFAULT_MOBILE_MEET_LABELS.networkQuality('poor'));

    renderer.unmount();
    await client.destroy();
  });

  test('shows encryption, recording and reconnecting state live', async () => {
    const { client } = createCallClient(makePatient());
    // No recording plugin: people must still see that they are being recorded
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} title="Check-up" />);
    const has = (testID: string) => findByTestId(renderer.getTree(), testID) !== null;

    expect(collectText(findByTestId(renderer.getTree(), 'mobile-top-bar'))).toContain('Check-up');
    expect(has('mobile-elapsed-time')).toBe(true);
    expect(has('mobile-encryption-pill')).toBe(false);

    client.store.setState({ encryptionActive: true, recording: { status: 'recording' } });
    expect(has('mobile-encryption-pill')).toBe(true);
    expect(has('mobile-recording-fallback-pill')).toBe(true);

    renderer.rerender(<MobileMeetingScreen client={client} title="Check-up" showEncryption={false} />);
    expect(has('mobile-encryption-pill')).toBe(false);

    client.store.setState({ connectionState: 'reconnecting' });
    expect(has('mobile-reconnecting-banner')).toBe(true);

    renderer.unmount();
    await client.destroy();
  });

  test('panel tabs switch between sheets without losing a keepMounted draft', async () => {
    const { client } = createCallClient(makeDoctor());
    function Notes(): ReactNode {
      const [text, setText] = useState('empty');
      return (
        <Pressable testID="notes" onPress={() => setText('BP stable')}>
          <Text>{text}</Text>
        </Pressable>
      );
    }
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[
          {
            id: 'notes',
            panels: [{ id: 'notes', title: 'Notes', keepMounted: true, component: Notes }],
          },
          createMobileChatPlugin(),
        ]}
      />,
    );

    press(renderer, 'mobile-toolbar-overflow');
    press(renderer, 'mobile-overflow-item-chat-toggle');
    press(renderer, 'mobile-panel-tab-notes');
    press(renderer, 'notes');
    press(renderer, 'mobile-panel-tab-chat');
    expect(findByTestId(renderer.getTree(), 'mobile-panel-active-chat')).not.toBeNull();
    press(renderer, 'mobile-panel-tab-notes');
    expect(collectText(findByTestId(renderer.getTree(), 'notes'))).toBe('BP stable');

    renderer.unmount();
    await client.destroy();
  });

  test('refuses to open an attachment whose download URL is not secure', async () => {
    const { client, transport } = createCallClient(makeDoctor());
    let downloadUrl = 'javascript:alert(1)';
    const opened: string[] = [];
    transport.onRequest('chat.requestDownload', () => ({ fileId: 'f1', downloadUrl, expiresAt: 0 }));
    client.store.setState({
      messages: [
        {
          messageId: 'm-1',
          roomId: 'visit-101',
          senderPeerId: 'peer-pat',
          senderParticipantId: 'uid-peer-pat',
          senderDisplayName: 'Sam Patient',
          attachments: [
            {
              fileId: 'f1',
              fileName: 'scan.pdf',
              mimeType: 'application/pdf',
              size: 10,
              storageKey: 'k',
              uploadedBy: 'uid-peer-pat',
              uploadedAt: 1,
            },
          ],
          createdAt: 1,
        },
      ],
    });
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[
          createMobileChatPlugin({
            placement: 'primary',
            openUrl: (url) => {
              opened.push(url);
            },
          }),
        ]}
      />,
    );
    press(renderer, 'mobile-toolbar-plugin-chat-toggle');

    for (const unsafe of ['javascript:alert(1)', 'http://files.example.com/a.pdf', 'not a url']) {
      downloadUrl = unsafe;
      press(renderer, 'mobile-chat-attachment-f1');
      await tick();
    }
    expect(opened).toEqual([]);

    downloadUrl = 'https://files.example.com/a.pdf';
    press(renderer, 'mobile-chat-attachment-f1');
    await tick();
    expect(opened).toEqual(['https://files.example.com/a.pdf']);

    renderer.unmount();
    await client.destroy();
  });

  test('toggles Gallery vs Speaker layout in 1:1 and multi-party calls and locks hero when pinned', async () => {
    // Pure layout helpers sanity
    expect(resolveEffectiveLayoutMode('auto', 1, false)).toBe('speaker');
    expect(resolveEffectiveLayoutMode('auto', 2, false)).toBe('gallery');
    expect(resolveEffectiveLayoutMode('gallery', 1, false)).toBe('gallery');
    expect(resolveEffectiveLayoutMode('speaker', 3, false)).toBe('speaker');
    expect(computePortraitStripFrames(2)).toEqual([
      { start: '3%', width: '47%' },
      { start: '50%', width: '47%' },
    ]);

    const doctor = makeDoctor();
    const patient = makePatient();
    const nurse = makePatient('peer-nurse');
    const guardian = makePatient('peer-guardian');
    expect(
      pickSpeakerHero([patient, nurse], doctor, nurse.peerId, patient.peerId)?.peerId,
    ).toBe(nurse.peerId);
    expect(pickSpeakerHero([patient, nurse], doctor, null, nurse.peerId)?.peerId).toBe(
      nurse.peerId,
    );
    expect(pickSpeakerHero([patient, nurse], doctor, null, null)?.peerId).toBe(patient.peerId);

    // 1. Solo call hides layout toggle; 1:1 call shows it and toggles 50/50 Gallery vs Speaker
    const { client } = createCallClient(doctor);
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} />);
    const has = (testID: string) => findByTestId(renderer.getTree(), testID) !== null;
    expect(has('mobile-header-layout-toggle')).toBe(false);

    client.store.setState({
      participants: { [doctor.peerId]: doctor, [patient.peerId]: patient },
    });
    expect(has('mobile-header-layout-toggle')).toBe(true);
    expect(
      findByTestId(renderer.getTree(), 'mobile-header-layout-toggle')!.props.accessibilityLabel,
    ).toBe(DEFAULT_MOBILE_MEET_LABELS.switchToGallery);
    expect(has(`stage-full-${patient.peerId}`)).toBe(true);
    expect(has(`stage-self-view-${doctor.peerId}`)).toBe(true);

    // Toggle to Gallery in 1:1 -> 50/50 top/bottom in portrait
    press(renderer, 'mobile-header-layout-toggle');
    expect(has(`stage-cell-${patient.peerId}`)).toBe(true);
    expect(has(`stage-cell-${doctor.peerId}`)).toBe(true);
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `stage-cell-${patient.peerId}`)!.props.style),
    ).toMatchObject({ top: '0%', height: '50%', width: '100%' });
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `stage-cell-${doctor.peerId}`)!.props.style),
    ).toMatchObject({ top: '50%', height: '50%', width: '100%' });

    // Landscape orientation splits 1:1 Gallery 50/50 left/right
    const stageLayout = findByTestId(renderer.getTree(), 'mobile-stage')!.props.onLayout as (
      ev: { nativeEvent: { layout: { x: number; y: number; width: number; height: number } } },
    ) => void;
    stageLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 844, height: 390 } } });
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `stage-cell-${patient.peerId}`)!.props.style),
    ).toMatchObject({ start: '0%', width: '50%', height: '100%' });
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `stage-cell-${doctor.peerId}`)!.props.style),
    ).toMatchObject({ start: '50%', width: '50%', height: '100%' });

    // Return to portrait & toggle back to Speaker -> tap-to-swap still works in 1:1 Speaker mode
    stageLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 844 } } });
    press(renderer, 'mobile-header-layout-toggle');
    expect(has(`stage-full-${patient.peerId}`)).toBe(true);
    expect(has(`stage-self-view-${doctor.peerId}`)).toBe(true);
    press(renderer, `tile-press-${doctor.peerId}`);
    expect(has(`stage-full-${doctor.peerId}`)).toBe(true);
    expect(has(`stage-self-view-${patient.peerId}`)).toBe(true);

    // 2. Multi-party call: Gallery grid <-> Speaker hero + strip, and Pin locks hero tile
    client.store.setState({
      participants: {
        [doctor.peerId]: doctor,
        [patient.peerId]: patient,
        [nurse.peerId]: nurse,
        [guardian.peerId]: guardian,
      },
      activeSpeakerPeerId: nurse.peerId,
    });
    // Currently in explicit 'speaker' mode -> active speaker (nurse) is hero, others in strip
    expect(has(`stage-full-${nurse.peerId}`)).toBe(true);
    expect(has(`stage-strip-${doctor.peerId}`)).toBe(true);
    expect(has(`stage-strip-${patient.peerId}`)).toBe(true);
    expect(has(`stage-strip-${guardian.peerId}`)).toBe(true);

    // Active speaker change moves hero automatically when unpinned
    client.store.setState({ activeSpeakerPeerId: guardian.peerId });
    expect(has(`stage-full-${guardian.peerId}`)).toBe(true);
    expect(has(`stage-strip-${nurse.peerId}`)).toBe(true);

    // Toggle to Gallery -> all 4 peers share equal grid cells
    press(renderer, 'mobile-header-layout-toggle');
    for (const peer of [doctor, patient, nurse, guardian]) {
      expect(has(`stage-cell-${peer.peerId}`)).toBe(true);
    }

    // Tap Patient tile in Gallery to pin them into Speaker focus mode
    press(renderer, `tile-press-${patient.peerId}`);
    expect(has(`stage-full-${patient.peerId}`)).toBe(true);
    const pinBadge = findByTestId(renderer.getTree(), `tile-pin-${patient.peerId}`)!;
    expect(pinBadge.props.accessibilityState).toEqual({ selected: true });
    expect(collectText(pinBadge)).toContain(DEFAULT_MOBILE_MEET_LABELS.pinned);

    // Active speaker changes MUST NOT override the pinned hero
    client.store.setState({ activeSpeakerPeerId: nurse.peerId });
    expect(has(`stage-full-${patient.peerId}`)).toBe(true);
    expect(has(`stage-strip-${nurse.peerId}`)).toBe(true);

    // Unpinning releases the hero back to the active speaker
    press(renderer, `tile-pin-${patient.peerId}`);
    expect(has(`stage-full-${nurse.peerId}`)).toBe(true);

    renderer.unmount();
    await client.destroy();
  });

  test('audio level ticks cause 0 re-renders of RTCVideoView while updating MobileVoiceBars on tiles and participant rows', async () => {
    expect(computeVoiceBarHeights(0, false, 14)).toEqual([3, 3, 3]);
    expect(computeVoiceBarHeights(0.9, true, 14)).toEqual([3, 3, 3]);
    const activeHeights = computeVoiceBarHeights(0.8, false, 14);
    expect(activeHeights[1]).toBeGreaterThan(activeHeights[0]);
    expect(activeHeights[1]).toBeGreaterThan(3);

    const doctor = makeDoctor();
    const patient = makePatient();
    const { client } = createCallClient(doctor, [patient]);
    const videoTrack = createFakeTrack('video', 'remote-cam-voice-test');
    const audioTrack = createFakeTrack('audio', 'remote-mic-voice-test');
    client.store.setState({
      remoteStreamsByPeer: {
        [patient.peerId]: {
          video: {
            consumerId: 'cons-v-1',
            producerId: 'prod-v-1',
            peerId: patient.peerId,
            kind: 'video',
            source: 'webcam',
            track: videoTrack,
            stream: createFakeStream([videoTrack], 'stream-v-1'),
            paused: false,
            producerPaused: false,
          },
          audio: {
            consumerId: 'cons-a-1',
            producerId: 'prod-a-1',
            peerId: patient.peerId,
            kind: 'audio',
            source: 'mic',
            track: audioTrack,
            stream: createFakeStream([audioTrack], 'stream-a-1'),
            paused: false,
            producerPaused: false,
          },
        },
      },
    } as unknown as Parameters<typeof client.store.setState>[0]);

    let rtcVideoRenders = 0;
    const MockRTCVideoView = (props: NitroRTCVideoViewProps) => {
      rtcVideoRenders += 1;
      return <View testID={`mock-rtc-video-${props.trackId}`} />;
    };

    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        videoViewComponent={MockRTCVideoView}
        plugins={[createMobileParticipantsPlugin({ placement: 'primary' })]}
      />,
    );

    expect(findByTestId(renderer.getTree(), 'mock-rtc-video-remote-cam-voice-test')).not.toBeNull();
    expect(rtcVideoRenders).toBe(1);

    const barHeight = (testID: string) =>
      flattenStyle(findByTestId(renderer.getTree(), testID)!.props.style).height as number;
    const barColor = (testID: string) =>
      flattenStyle(findByTestId(renderer.getTree(), testID)!.props.style).backgroundColor as string;

    // Idle baseline on tile voice bars
    expect(barHeight(`mobile-voice-bars-${patient.peerId}-bar-1`)).toBe(3);

    // Fire rapid audio level ticks -> 0 re-renders on <RTCVideoView />, live updates on <MobileVoiceBars />!
    const ticks = [0.15, 0.35, 0.55, 0.75, 0.95, 0.6, 0.25, 0.9];
    for (const level of ticks) {
      client.store.setState({
        audioLevels: { [patient.peerId]: level, [doctor.peerId]: 0.7 },
      } as unknown as Parameters<typeof client.store.setState>[0]);
    }

    expect(rtcVideoRenders).toBe(1);
    expect(barHeight(`mobile-voice-bars-${patient.peerId}-bar-1`)).toBeGreaterThan(8);
    expect(barColor(`mobile-voice-bars-${patient.peerId}-bar-1`)).toBe(
      mobileMeetDarkTheme.tokens.colors.activeSpeaker,
    );
    expect(
      findByTestId(renderer.getTree(), `mobile-voice-bars-${patient.peerId}`)!.props
        .accessibilityValue,
    ).toEqual({ min: 0, max: 100, now: 90 });

    // Open Participants sheet -> voice bars render and update on participant rows too, still 0 RTCVideoView re-renders!
    press(renderer, 'mobile-toolbar-plugin-participants-toggle');
    expect(
      findByTestId(renderer.getTree(), `mobile-participant-voice-bars-${patient.peerId}`),
    ).not.toBeNull();
    expect(
      findByTestId(renderer.getTree(), `mobile-participant-voice-bars-${doctor.peerId}`),
    ).not.toBeNull();
    expect(barHeight(`mobile-participant-voice-bars-${patient.peerId}-bar-1`)).toBeGreaterThan(8);

    // Muting local mic clamps local participant voice bars to baseline even with non-zero audioLevel
    client.store.setState({ micMuted: true });
    expect(barHeight(`mobile-participant-voice-bars-${doctor.peerId}-bar-1`)).toBe(3);

    client.store.setState({
      audioLevels: { [patient.peerId]: 0.05 },
    } as unknown as Parameters<typeof client.store.setState>[0]);
    expect(barHeight(`mobile-participant-voice-bars-${patient.peerId}-bar-1`)).toBeLessThan(8);
    expect(rtcVideoRenders).toBe(1);

    renderer.unmount();
    await client.destroy();
  });

  test('renders active speaker indicator in both 1:1 immersive and Gallery grid views', async () => {
    const doctor = makeDoctor();
    const patient = makePatient();
    const { client } = createCallClient(doctor, [patient]);
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} />);
    const accent = mobileMeetDarkTheme.tokens.colors.activeSpeaker;

    // 1:1 immersive view: no speaking indicators initially
    expect(findByTestId(renderer.getTree(), `tile-speaking-${patient.peerId}`)).toBeNull();
    expect(findByTestId(renderer.getTree(), `tile-speaking-${doctor.peerId}`)).toBeNull();

    // Remote speaks in 1:1 immersive view -> glowing border + highlighted name pill border
    client.store.setState({ activeSpeakerPeerId: patient.peerId });
    const immersiveRing = findByTestId(renderer.getTree(), `tile-speaking-${patient.peerId}`);
    expect(immersiveRing).not.toBeNull();
    expect(flattenStyle(immersiveRing!.props.style)).toMatchObject({ borderColor: accent });
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `tile-name-pill-${patient.peerId}`)!.props.style),
    ).toMatchObject({ borderColor: accent });

    // Local speaks in 1:1 floating PiP -> floating PiP ring highlights
    client.store.setState({ activeSpeakerPeerId: doctor.peerId });
    expect(findByTestId(renderer.getTree(), `tile-speaking-${patient.peerId}`)).toBeNull();
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `tile-speaking-${doctor.peerId}`)!.props.style),
    ).toMatchObject({ borderColor: accent });

    // Switch to Gallery grid view -> speaking indicator highlights both ring and name pill on grid tile
    press(renderer, 'mobile-header-layout-toggle');
    expect(findByTestId(renderer.getTree(), `stage-cell-${doctor.peerId}`)).not.toBeNull();
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `tile-speaking-${doctor.peerId}`)!.props.style),
    ).toMatchObject({ borderColor: accent });
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `tile-name-pill-${doctor.peerId}`)!.props.style),
    ).toMatchObject({ borderColor: accent });

    client.store.setState({ activeSpeakerPeerId: patient.peerId });
    expect(findByTestId(renderer.getTree(), `tile-speaking-${doctor.peerId}`)).toBeNull();
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `tile-speaking-${patient.peerId}`)!.props.style),
    ).toMatchObject({ borderColor: accent });
    expect(
      flattenStyle(findByTestId(renderer.getTree(), `tile-name-pill-${patient.peerId}`)!.props.style),
    ).toMatchObject({ borderColor: accent });

    renderer.unmount();
    await client.destroy();
  });
});

// ============================================================================
// 9. Pre-Join Studio, Post-Call & CallKit Hand-off
// ============================================================================

describe('Pre-join and post-call', () => {
  test('previews the camera, applies toggles to the join, and shows why a guard blocked it', async () => {
    const { client } = createCallClient(null);
    const captured: MediaTrackLike[] = [];
    let consented = false;
    const joins: unknown[] = [];
    client.join = (async (options: unknown) => {
      joins.push(options);
    }) as unknown as typeof client.join;

    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        joinOptions={{ roomId: 'visit-101', token: 'tok', audio: true, video: true }}
        onCancelJoin={() => joins.push('cancelled')}
        previewMediaAdapter={{
          getUserMedia: async () => {
            const track = createFakeTrack('video', `preview-${captured.length}`);
            captured.push(track);
            return createFakeStream([track]);
          },
        }}
        plugins={[
          {
            id: 'consent',
            slots: {
              'prejoin.content': [
                { id: 'form', component: () => <Text testID="consent-form">Consent</Text> },
              ],
            },
            guards: {
              beforeJoin: async () =>
                consented ? { allow: true } : { allow: false, reason: 'Please accept first.' },
            },
          },
        ]}
      />,
    );
    await tick();
    expect(findByTestId(renderer.getTree(), 'mobile-prejoin-preview-tile')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), 'consent-form')).not.toBeNull();

    // Turning the camera off releases it immediately
    press(renderer, 'mobile-prejoin-cam');
    expect(captured.map((track) => track.readyState)).toEqual(['ended']);
    expect(findByTestId(renderer.getTree(), 'mobile-prejoin-preview-tile')).toBeNull();

    press(renderer, 'mobile-prejoin-join-btn');
    await tick();
    expect(joins).toEqual([]);
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-prejoin-error'))).toBe(
      'Please accept first.',
    );
    // Beside the buttons, where it shows however long the content above is
    const [scrolled] = findNodes(renderer.getTree(), (node) => node.type === 'RNScrollView');
    expect(scrolled).toBeDefined();
    expect(findByTestId(scrolled ?? null, 'mobile-prejoin-error')).toBeNull();

    press(renderer, 'mobile-prejoin-cancel-btn');
    expect(joins.splice(0)).toEqual(['cancelled']);

    consented = true;
    press(renderer, 'mobile-prejoin-join-btn');
    await tick();
    expect(joins).toEqual([{ roomId: 'visit-101', token: 'tok', audio: true, video: false }]);

    renderer.unmount();
    await client.destroy();
  });

  test('explains a failed join without leaking transport errors, but keeps server reasons', async () => {
    const { client } = createCallClient(null);
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} />);
    const text = () =>
      collectText(findByTestId(renderer.getTree(), 'mobile-meeting-screen-postcall'));

    client.store.setState({
      connectionState: 'ended',
      error: { code: 'CONNECTION_FAILED', message: 'WebSocket closed (code=1006)' },
    });
    expect(text()).toContain(DEFAULT_MOBILE_MEET_LABELS.joinFailed);
    expect(text()).not.toContain('1006');

    // The SDK's own reasons are in the app's words, the host server's reasons stay as written
    client.store.setState({ error: { code: 'ROOM_LOCKED', message: 'Room is locked' } });
    expect(text()).toContain('This call is locked.');
    expect(text()).not.toContain('Room is locked');
    client.store.setState({
      error: {
        code: 'FORBIDDEN',
        message: 'Your visit starts at 10:00',
        details: { fromHost: true },
      },
    });
    expect(text()).toContain('Your visit starts at 10:00');

    renderer.unmount();
    await client.destroy();
  });

  test('MS-10: says the call moved when another device replaced this one', async () => {
    const { client } = createCallClient(makePatient());
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} title="Cardiology" />);
    client.store.setState({ connectionState: 'ended', endedReason: 'replaced' });
    await tick();
    expect(collectText(renderer.getTree())).toContain('You joined this call from another device.');
    renderer.unmount();
    await client.destroy();
  });

  test('ends on a summary with duration, a postcall slot, Done and Rejoin', async () => {
    expect(formatDuration(65_900)).toBe('01:05');
    expect(formatDuration(3_725_000)).toBe('1:02:05');

    const { client } = createCallClient(makePatient());
    const calls: string[] = [];
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        title="Cardiology"
        onRejoin={() => {
          calls.push('rejoin');
        }}
        onPostCallDone={() => calls.push('done')}
        plugins={[
          {
            id: 'survey',
            slots: {
              postcall: [{ id: 'survey', component: () => <Text testID="survey">Rate us</Text> }],
            },
          },
        ]}
      />,
    );
    press(renderer, 'mobile-toolbar-end-call');
    await tick();

    expect(client.getSnapshot().connectionState).toBe('ended');
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-postcall-summary'))).toContain(
      'Cardiology',
    );
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-postcall-duration'))).toBe('00:00');
    expect(findByTestId(renderer.getTree(), 'survey')).not.toBeNull();

    press(renderer, 'mobile-postcall-rejoin-btn');
    await tick();
    press(renderer, 'mobile-postcall-done-btn');
    expect(calls).toEqual(['rejoin', 'done']);

    renderer.unmount();
    await client.destroy();
  });

  test('a call joined from pre-join is promoted on CallKit, and hanging up always leaves the meeting', async () => {
    const { client } = createCallClient(null);
    const listeners = new Set<(t: CallTransition) => void>();
    let snapshot: CallSnapshot = {
      callId: 'visit-7',
      direction: 'outgoing',
      mediaType: 'video',
      displayName: 'Dr. Ada',
      handle: 'visit-101',
      system: 'dialing',
      session: 'idle',
      isMuted: false,
      isHeld: false,
      seq: 1,
      createdAt: 0,
    };
    const emit = (kind: CallTransition['kind'], patch: Partial<CallSnapshot>) => {
      snapshot = { ...snapshot, ...patch, seq: snapshot.seq + 1 };
      for (const l of [...listeners]) {
        l({ seq: snapshot.seq, at: 0, callId: 'visit-7', kind, owner: 'system', snapshot });
      }
    };
    const phases: string[] = [];
    const ends: string[] = [];
    const callKit = {
      getCall: () => snapshot,
      getAudioSessionState: () => ({ active: true, availableRoutes: [], owner: 'callkit', revision: 1 }),
      onAudioSessionChanged: () => () => {},
      onCallTransition: (_id: string, listener: (t: CallTransition) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onResync: () => () => {},
      setSessionPhase: async (_id: string, session: CallSnapshot['session']) => {
        phases.push(session);
        emit('session', { session });
        return { snapshot, changed: true };
      },
      end: async (_id: string, reason: string) => {
        ends.push(reason);
        emit('system', { system: 'ended' });
        return { snapshot, changed: true };
      },
    } as unknown as MeetCallKit;

    const renderer = createTestRenderer(
      <MobileMeetingScreen client={client} callKit={{ callKit, callId: 'visit-7', autoJoin: false }} />,
    );
    expect(phases).toEqual([]);

    const me = makePatient();
    client.store.setState({
      connectionState: 'connected',
      me,
      participants: { [me.peerId]: me },
    });
    await tick();
    expect(phases).toEqual(['joined']);

    // The binding did not start this join, so it alone would keep the microphone live
    emit('system', { system: 'ended', endReason: 'local-ended' });
    await tick();
    expect(client.getSnapshot().connectionState).toBe('ended');
    expect(ends).toEqual([]);

    // The next call: here the server ends the meeting, so the system call has to follow it
    client.store.setState({ connectionState: 'connected', endedReason: null });
    emit('system', { system: 'accepted', session: 'joined' });
    await tick();
    client.store.setState({ connectionState: 'ended', endedReason: 'replaced' });
    await tick();
    expect(ends).toEqual(['remote-ended']);

    renderer.unmount();
    await client.destroy();
  });
});

// ============================================================================
// 10. Rich Mobile Chat: Inline Images, Lightbox, Staging, Reply, Typing & Links
// ============================================================================

describe('Rich mobile chat', () => {
  test('renders inline <Image> for JPEG/PNG, keeps SVG as a file card, and supports Lightbox with HTTPS safety guard', async () => {
    expect(isSafeInlineImageMimeType('image/jpeg')).toBe(true);
    expect(isSafeInlineImageMimeType('image/png')).toBe(true);
    expect(isSafeInlineImageMimeType('image/webp')).toBe(true);
    expect(isSafeInlineImageMimeType('image/gif')).toBe(true);
    expect(isSafeInlineImageMimeType('image/heic')).toBe(true);
    expect(isSafeInlineImageMimeType('image/avif')).toBe(true);
    expect(isSafeInlineImageMimeType('image/svg+xml')).toBe(false);
    expect(isSafeInlineImageMimeType('application/pdf')).toBe(false);

    const doctor = makeDoctor();
    const patient = makePatient();
    const { client, transport } = createCallClient(doctor, [patient]);

    const downloadFetches: string[] = [];
    const openedExternal: Array<{ url: string; fileId: string }> = [];
    const downloadUrlByFileId: Record<string, string> = {
      'img-jpg': 'https://cdn.example.clinic/presigned/rash.jpg',
      'img-png': 'https://cdn.example.clinic/presigned/ecg.png',
      'img-svg': 'https://cdn.example.clinic/presigned/diagram.svg',
      'img-unsafe': 'javascript:alert(1)',
    };

    transport.onRequest('chat.requestDownload', (data) => {
      const fileId = (data as { fileId: string }).fileId;
      downloadFetches.push(fileId);
      return {
        fileId,
        downloadUrl: downloadUrlByFileId[fileId] ?? 'https://cdn.example.clinic/fallback.bin',
        expiresAt: Date.now() + 300_000,
      };
    });

    client.store.setState({
      messages: [
        {
          messageId: 'msg-media',
          roomId: 'visit-101',
          senderPeerId: patient.peerId,
          senderParticipantId: patient.participantId,
          senderDisplayName: patient.displayName,
          text: 'Sharing photos and diagram',
          attachments: [
            {
              fileId: 'img-jpg',
              fileName: 'rash.jpg',
              mimeType: 'image/jpeg',
              size: 120_000,
              storageKey: 'rooms/visit-101/rash.jpg',
              uploadedBy: patient.participantId,
              uploadedAt: 1000,
            },
            {
              fileId: 'img-png',
              fileName: 'ecg.png',
              mimeType: 'image/png',
              size: 84_000,
              storageKey: 'rooms/visit-101/ecg.png',
              uploadedBy: patient.participantId,
              uploadedAt: 1001,
            },
            {
              fileId: 'img-svg',
              fileName: 'diagram.svg',
              mimeType: 'image/svg+xml',
              size: 4_200,
              storageKey: 'rooms/visit-101/diagram.svg',
              uploadedBy: patient.participantId,
              uploadedAt: 1002,
            },
            {
              fileId: 'img-unsafe',
              fileName: 'spoof.png',
              mimeType: 'image/png',
              size: 10_000,
              storageKey: 'rooms/visit-101/spoof.png',
              uploadedBy: patient.participantId,
              uploadedAt: 1003,
            },
          ],
          createdAt: 1000,
        },
      ],
    });

    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[
          createMobileChatPlugin({
            placement: 'primary',
            openUrl: (url, att) => {
              openedExternal.push({ url, fileId: att.fileId });
            },
          }),
        ]}
      />,
    );

    // Open chat panel -> lazily fetches presigned URLs for raster images only (NEVER SVG!)
    press(renderer, 'mobile-toolbar-plugin-chat-toggle');
    await tick(25);

    expect(downloadFetches).toContain('img-jpg');
    expect(downloadFetches).toContain('img-png');
    expect(downloadFetches).not.toContain('img-svg');

    // JPEG and PNG render inline <RNImage> with validated HTTPS URIs
    const jpgNode = findByTestId(renderer.getTree(), 'mobile-chat-image-img-jpg');
    const pngNode = findByTestId(renderer.getTree(), 'mobile-chat-image-img-png');
    expect(jpgNode).not.toBeNull();
    expect(jpgNode!.type).toBe('RNImage');
    expect(jpgNode!.props.source).toEqual({ uri: 'https://cdn.example.clinic/presigned/rash.jpg' });
    expect(jpgNode!.props.resizeMode).toBe('cover');
    expect(pngNode).not.toBeNull();
    expect(pngNode!.type).toBe('RNImage');
    expect(pngNode!.props.source).toEqual({ uri: 'https://cdn.example.clinic/presigned/ecg.png' });

    // SVG is NEVER rendered inline as <RNImage>; remains a file card
    expect(findByTestId(renderer.getTree(), 'mobile-chat-image-img-svg')).toBeNull();
    expect(findByTestId(renderer.getTree(), 'mobile-chat-attachment-img-svg')).not.toBeNull();

    // Unsafe javascript: image URL is blocked and NEVER rendered in <RNImage>
    expect(findByTestId(renderer.getTree(), 'mobile-chat-image-img-unsafe')).toBeNull();
    press(renderer, 'mobile-chat-attachment-img-unsafe');
    await tick(15);
    expect(openedExternal).toEqual([]);
    expect(findByTestId(renderer.getTree(), 'mobile-chat-error')).not.toBeNull();

    // Tap inline JPEG -> opens Full-Screen Image Lightbox with resizeMode="contain"
    expect(findByTestId(renderer.getTree(), 'mobile-chat-lightbox')).toBeNull();
    press(renderer, 'mobile-chat-attachment-img-jpg');
    const lightbox = findByTestId(renderer.getTree(), 'mobile-chat-lightbox');
    expect(lightbox).not.toBeNull();
    const lightboxImg = findByTestId(renderer.getTree(), 'mobile-chat-lightbox-image')!;
    expect(lightboxImg.type).toBe('RNImage');
    expect(lightboxImg.props.resizeMode).toBe('contain');
    expect(lightboxImg.props.source).toEqual({
      uri: 'https://cdn.example.clinic/presigned/rash.jpg',
    });

    // Open button in Lightbox invokes openUrl with validated HTTPS presigned URL
    press(renderer, 'mobile-chat-lightbox-open');
    await tick(15);
    expect(openedExternal).toEqual([
      { url: 'https://cdn.example.clinic/presigned/rash.jpg', fileId: 'img-jpg' },
    ]);

    // Close button dismisses Lightbox cleanly
    press(renderer, 'mobile-chat-lightbox-close');
    expect(findByTestId(renderer.getTree(), 'mobile-chat-lightbox')).toBeNull();

    renderer.unmount();
    await client.destroy();
  });

  test('stages attachments with local thumbnails & caption, supports replyTo quotes, typingPeers, and safe links', async () => {
    // Pure safe link parser checks
    expect(parseSafeTextLinks('See https://clinic.example/visit and http://localhost:3000/a.')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', text: 'https://clinic.example/visit', href: 'https://clinic.example/visit' },
      { kind: 'text', text: ' and ' },
      { kind: 'link', text: 'http://localhost:3000/a', href: 'http://localhost:3000/a' },
      { kind: 'text', text: '.' },
    ]);
    expect(parseSafeTextLinks('Ignore javascript:alert(1) and data:text/html,<b>x</b>')).toEqual([
      { kind: 'text', text: 'Ignore javascript:alert(1) and data:text/html,<b>x</b>' },
    ]);

    const doctor = makeDoctor();
    const patient = makePatient();
    const { client, transport } = createCallClient(doctor, [patient]);

    let nextFileSeq = 0;
    transport.onRequest('chat.requestUpload', (data) => {
      nextFileSeq += 1;
      const req = data as { fileName: string };
      return {
        fileId: `file-${nextFileSeq}`,
        storageKey: `rooms/visit-101/${req.fileName}`,
        uploadUrl: `https://s3.local/put/${req.fileName}`,
        method: 'PUT',
        headers: {},
        expiresAt: Date.now() + 60_000,
      };
    });
    const sentPayloads: unknown[] = [];
    transport.onRequest('chat.send', (data) => {
      sentPayloads.push(data);
      const req = data as {
        text?: string;
        attachmentIds?: string[];
        replyTo?: {
          messageId: string;
          senderDisplayName: string;
          textPreview?: string;
          attachmentCount?: number;
        };
      };
      return {
        message: {
          messageId: `msg-sent-${sentPayloads.length}`,
          roomId: 'visit-101',
          senderPeerId: doctor.peerId,
          senderParticipantId: doctor.participantId,
          senderDisplayName: doctor.displayName,
          ...(req.text ? { text: req.text } : {}),
          attachments: (req.attachmentIds ?? []).map((id) => ({
            fileId: id,
            fileName: `${id}.png`,
            mimeType: 'image/png',
            size: 2048,
            storageKey: `rooms/visit-101/${id}.png`,
            uploadedBy: doctor.participantId,
            uploadedAt: Date.now(),
          })),
          ...(req.replyTo ? { replyTo: req.replyTo } : {}),
          createdAt: Date.now(),
        },
      };
    });
    transport.onRequest('chat.requestDownload', (data) => ({
      fileId: (data as { fileId: string }).fileId,
      downloadUrl: 'https://s3.local/get/photo.png',
      expiresAt: Date.now() + 60_000,
    }));

    const typingRequests: boolean[] = [];
    transport.onRequest('chat.typing', (data) => {
      typingRequests.push(Boolean((data as { isTyping: boolean }).isTyping));
      return { ok: true };
    });
    await transport.connect();

    const uploadClient = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      fileUploader: async ({ onProgress }) => {
        onProgress(100, 100);
      },
    });
    uploadClient.store.setState({
      connectionState: 'connected',
      roomId: 'visit-101',
      me: doctor,
      participants: { [doctor.peerId]: doctor, [patient.peerId]: patient },
      messages: [
        {
          messageId: 'msg-pat-1',
          roomId: 'visit-101',
          senderPeerId: patient.peerId,
          senderParticipantId: patient.participantId,
          senderDisplayName: patient.displayName,
          text: 'Check https://med.example/guide and avoid javascript:alert(1)',
          attachments: [],
          createdAt: 1000,
        },
      ],
    });

    const pickedBatch: readonly MobileUploadInput[] = [
      {
        name: 'keep-photo.png',
        type: 'image/png',
        size: 2048,
        data: new Uint8Array([1, 2, 3]),
        previewUri: 'file:///cache/keep-photo.png',
      },
      {
        name: 'drop-doc.pdf',
        type: 'application/pdf',
        size: 4096,
        data: new Uint8Array([4, 5, 6]),
      },
    ];

    const openedLinks: string[] = [];
    const renderer = createTestRenderer(
      <RNPrimitivesProvider
        primitives={{
          Linking: {
            openURL: async (url) => {
              openedLinks.push(url);
            },
          },
        }}
      >
        <MobileMeetingScreen
          client={uploadClient}
          plugins={[
            createMobileChatPlugin({
              placement: 'primary',
              pickFile: async () => pickedBatch,
            }),
          ]}
        />
      </RNPrimitivesProvider>,
    );

    press(renderer, 'mobile-toolbar-plugin-chat-toggle');

    // Safe link is clickable via openExternalUrl; javascript: stays plain text
    const safeLinkNode = findByTestId(renderer.getTree(), 'mobile-chat-link-msg-pat-1-1');
    expect(safeLinkNode).not.toBeNull();
    expect(safeLinkNode!.props.accessibilityRole).toBe('link');
    (safeLinkNode!.props.onPress as () => void)();
    await tick();
    expect(openedLinks).toEqual(['https://med.example/guide']);

    // Typing indicator renders 1, 2, and 3+ typing peers cleanly
    uploadClient.store.setState({
      typingPeers: {
        [patient.peerId]: {
          peerId: patient.peerId,
          displayName: patient.displayName,
          updatedAt: Date.now(),
        },
      },
    });
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-chat-typing-indicator'))).toBe(
      `${patient.displayName} is typing…`,
    );

    uploadClient.store.setState({
      typingPeers: {
        p1: { peerId: 'p1', displayName: 'Alice', updatedAt: 1 },
        p2: { peerId: 'p2', displayName: 'Bob', updatedAt: 2 },
        p3: { peerId: 'p3', displayName: 'Carol', updatedAt: 3 },
      },
    });
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-chat-typing-indicator'))).toBe(
      '3 people are typing…',
    );

    // Tap Reply on patient's message -> opens quote bar above composer
    press(renderer, 'mobile-chat-reply-btn-msg-pat-1');
    const replyBar = findByTestId(renderer.getTree(), 'mobile-chat-reply-bar');
    expect(replyBar).not.toBeNull();
    expect(collectText(replyBar)).toContain(`Replying to ${patient.displayName}`);

    // Pick 2 files -> stages both with local thumbnail for PNG, then remove the PDF before sending
    press(renderer, 'mobile-chat-attach-btn');
    await tick(15);
    expect(findByTestId(renderer.getTree(), 'mobile-chat-staged-strip')).not.toBeNull();
    const thumb = findByTestId(renderer.getTree(), 'mobile-chat-staged-thumb-staged-1');
    expect(thumb).not.toBeNull();
    expect(thumb!.props.source).toEqual({ uri: 'file:///cache/keep-photo.png' });
    expect(findByTestId(renderer.getTree(), 'mobile-chat-staged-staged-2')).not.toBeNull();

    // Remove second staged file
    press(renderer, 'mobile-chat-staged-remove-staged-2');
    expect(findByTestId(renderer.getTree(), 'mobile-chat-staged-staged-2')).toBeNull();

    // Type caption -> sends typing(true), then Send -> sends typing(false) + uploads + single chat.send with caption + attachment + replyTo
    const input = findByTestId(renderer.getTree(), 'mobile-chat-input')!;
    (input.props.onChangeText as (t: string) => void)('Reviewed the photo');
    await tick();
    expect(typingRequests).toContain(true);

    press(renderer, 'mobile-chat-send-btn');
    await tick(25);
    expect(typingRequests[typingRequests.length - 1]).toBe(false);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toMatchObject({
      text: 'Reviewed the photo',
      attachmentIds: ['file-1'],
      replyTo: {
        messageId: 'msg-pat-1',
        senderDisplayName: patient.displayName,
        textPreview: 'Check https://med.example/guide and avoid javascript:alert(1)',
      },
    });

    // Reply bar and staged strip clear after send; sent bubble renders quoted preview
    expect(findByTestId(renderer.getTree(), 'mobile-chat-reply-bar')).toBeNull();
    expect(findByTestId(renderer.getTree(), 'mobile-chat-staged-strip')).toBeNull();
    const quoteNode = findByTestId(renderer.getTree(), 'mobile-chat-quote-msg-sent-1');
    expect(quoteNode).not.toBeNull();
    expect(collectText(quoteNode)).toContain(patient.displayName);

    renderer.unmount();
    await uploadClient.destroy();
    await client.destroy();
  });
});

// ============================================================================
// 11. Complete Arabic Mobile Label Pack (`arabicMobileMeetLabels`)
// ============================================================================

describe('Arabic mobile label pack', () => {
  test('has 100% key and type parity with DEFAULT_MOBILE_MEET_LABELS and every formatter executes cleanly', () => {
    const defaultKeys = Object.keys(DEFAULT_MOBILE_MEET_LABELS).sort();
    const arabicKeys = Object.keys(arabicMobileMeetLabels).sort();
    expect(arabicKeys).toEqual(defaultKeys);

    for (const key of defaultKeys) {
      const k = key as keyof typeof DEFAULT_MOBILE_MEET_LABELS;
      const enVal = DEFAULT_MOBILE_MEET_LABELS[k];
      const arVal = arabicMobileMeetLabels[k];
      expect(typeof arVal).toBe(typeof enVal);
      if (typeof arVal === 'string') {
        expect(arVal.trim().length).toBeGreaterThan(0);
      }
    }

    // Exercise EVERY formatter function across normal and edge values
    expect(arabicMobileMeetLabels.elapsedTime('05:12')).toContain('05:12');
    expect(arabicMobileMeetLabels.pinParticipant('د. سارة')).toContain('د. سارة');
    expect(arabicMobileMeetLabels.unpinParticipant('د. سارة')).toContain('د. سارة');
    expect(arabicMobileMeetLabels.moreParticipants(3)).toContain('3');
    for (const level of ['good', 'fair', 'poor', 'unknown'] as const) {
      expect(arabicMobileMeetLabels.networkQuality(level).length).toBeGreaterThan(0);
    }
    for (const kind of [
      'earpiece',
      'speaker',
      'bluetooth',
      'wired-headset',
      'streaming',
      'unknown',
    ] as const) {
      expect(arabicMobileMeetLabels.audioRouteKind(kind).length).toBeGreaterThan(0);
    }
    expect(arabicMobileMeetLabels.lobbyMessage('عيادة القلب')).toContain('عيادة القلب');
    expect(arabicMobileMeetLabels.endedReason('room_closed')).not.toBeNull();
    expect(arabicMobileMeetLabels.endedReason('user_left')).not.toBeNull();
    expect(arabicMobileMeetLabels.endedReason('kicked')).not.toBeNull();
    expect(arabicMobileMeetLabels.endedReason('lobby_rejected')).not.toBeNull();
    expect(arabicMobileMeetLabels.endedReason('replaced')).not.toBeNull();
    expect(arabicMobileMeetLabels.endedReason('unknown_reason')).toBeNull();
    expect(arabicMobileMeetLabels.chatReplyingTo('د. سارة')).toContain('د. سارة');
    expect(arabicMobileMeetLabels.chatAttachmentCount(1).length).toBeGreaterThan(0);
    expect(arabicMobileMeetLabels.chatAttachmentCount(2).length).toBeGreaterThan(0);
    expect(arabicMobileMeetLabels.chatAttachmentCount(5)).toContain('5');
    expect(arabicMobileMeetLabels.chatAttachmentCount(12)).toContain('12');
    expect(arabicMobileMeetLabels.chatTypingOne('أحمد')).toContain('أحمد');
    expect(arabicMobileMeetLabels.chatTypingTwo('أحمد', 'سارة')).toContain('سارة');
    expect(arabicMobileMeetLabels.chatTypingMany(4)).toContain('4');
    expect(arabicMobileMeetLabels.chatRemoveAttachment('scan.jpg')).toContain('scan.jpg');
    expect(arabicMobileMeetLabels.chatImagePreview('scan.jpg')).toContain('scan.jpg');
    expect(arabicMobileMeetLabels.uploadProgress(75)).toContain('75%');
    expect(arabicMobileMeetLabels.attachmentBlockedUrl('javascript:')).toContain('javascript:');
    expect(arabicMobileMeetLabels.inCall(4)).toContain('4');
    expect(arabicMobileMeetLabels.inLobby(2)).toContain('2');
    expect(arabicMobileMeetLabels.lobbyOneWaiting('خالد')).toContain('خالد');
    expect(arabicMobileMeetLabels.lobbyManyWaiting(3)).toContain('3');
    expect(arabicMobileMeetLabels.roleName('doctor')).toBe('طبيب');
    expect(arabicMobileMeetLabels.roleName('patient')).toBe('مريض');
    expect(arabicMobileMeetLabels.roleName('custom_role')).toBe('Custom role');
    expect(arabicMobileMeetLabels.recordingStatus('recording').length).toBeGreaterThan(0);
    expect(arabicMobileMeetLabels.recordingStatus('idle').length).toBeGreaterThan(0);
    expect(arabicMobileMeetLabels.consentDecision('accepted').length).toBeGreaterThan(0);
    expect(arabicMobileMeetLabels.consentDecision('declined').length).toBeGreaterThan(0);
  });

  test('renders MobileMeetingScreen cleanly with arabicMobileMeetLabels and rtl: true', async () => {
    const doctor = makeDoctor();
    const { client } = createCallClient(doctor);
    const arabicTheme = createMobileMeetTheme({
      base: mobileClinicalLightTheme,
      labels: arabicMobileMeetLabels,
      rtl: true,
    });

    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        theme={arabicTheme}
        plugins={createDefaultMobilePlugins()}
      />,
    );

    const root = findByTestId(renderer.getTree(), 'mobile-meeting-screen')!;
    expect(flattenStyle(root.props.style)).toMatchObject({ direction: 'rtl' });
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-waiting-for-peers'))).toContain(
      arabicMobileMeetLabels.waitingTitle,
    );

    press(renderer, 'mobile-toolbar-overflow');
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-overflow-low-data-toggle'))).toContain(
      arabicMobileMeetLabels.lowDataMode,
    );

    renderer.unmount();
    await client.destroy();
  });
});

// ============================================================================
// 12. Adaptive Media, Network Quality Badge, Low-Data Mode & Audio-Only Recording
// ============================================================================

describe('Adaptive media, network quality & audioOnly recording', () => {
  test('useNetworkQuality badge & Data Saver toggle update live with ZERO RTCVideoView re-renders', async () => {
    const doctor = makeDoctor();
    const patient = makePatient();
    const { client } = createCallClient(doctor, [patient]);
    const videoTrack = createFakeTrack('video', 'remote-cam-nq');
    client.store.setState({
      remoteStreamsByPeer: {
        [patient.peerId]: {
          video: {
            consumerId: 'cons-nq-1',
            producerId: 'prod-nq-1',
            peerId: patient.peerId,
            kind: 'video',
            source: 'webcam',
            track: videoTrack,
            stream: createFakeStream([videoTrack], 'stream-nq-1'),
            paused: false,
            producerPaused: false,
          },
        },
      },
    } as unknown as Parameters<typeof client.store.setState>[0]);

    let rtcVideoRenders = 0;
    const MockRTCVideoView = (props: NitroRTCVideoViewProps) => {
      rtcVideoRenders += 1;
      return <View testID={`mock-rtc-video-${props.trackId}`} />;
    };

    const lowDataCalls: boolean[] = [];
    const origSetLowDataMode = client.setLowDataMode.bind(client);
    client.setLowDataMode = async (enabled: boolean) => {
      lowDataCalls.push(enabled);
      await origSetLowDataMode(enabled);
    };

    const observed: { level: NetworkQualityLevel | null } = { level: null };
    const NetworkProbe = () => {
      const snap: NetworkQualitySnapshot = useNetworkQuality();
      observed.level = snap.level;
      return null;
    };

    const renderer = createTestRenderer(
      <MeetingProvider client={client}>
        <NetworkProbe />
        <MobileMeetingScreen videoViewComponent={MockRTCVideoView} />
      </MeetingProvider>,
    );

    expect(rtcVideoRenders).toBe(1);
    expect(observed.level).toBe('good');
    // Healthy network + Data Saver off -> badge & banner stay hidden
    expect(findByTestId(renderer.getTree(), 'mobile-network-badge')).toBeNull();
    expect(findByTestId(renderer.getTree(), 'mobile-low-data-banner')).toBeNull();

    // Constrained & poor network transitions update ONLY the isolated badge (0 RTCVideoView re-renders!)
    const setQuality = (patch: Partial<NetworkQualitySnapshot>) => {
      const prev = client.getSnapshot().networkQuality;
      client.store.setState({
        networkQuality: { ...prev, ...patch, updatedAt: Date.now() },
      });
    };

    setQuality({ level: 'constrained', rttMs: 240, packetLossPct: 3.2 });
    expect(observed.level).toBe('constrained');
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-network-badge'))).toContain(
      DEFAULT_MOBILE_MEET_LABELS.networkConstrained,
    );
    expect(rtcVideoRenders).toBe(1);

    setQuality({ level: 'poor', rttMs: 520, packetLossPct: 9.5 });
    expect(observed.level).toBe('poor');
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-network-badge'))).toContain(
      DEFAULT_MOBILE_MEET_LABELS.networkPoor,
    );
    expect(rtcVideoRenders).toBe(1);

    // Open Overflow sheet & enable Data Saver (Audio Only) -> calls setLowDataMode(true) & shows Resume video banner
    press(renderer, 'mobile-toolbar-overflow');
    press(renderer, 'mobile-overflow-low-data-toggle');
    await tick(15);
    expect(lowDataCalls).toEqual([true]);
    expect(client.getSnapshot().networkQuality.lowDataMode).toBe(true);
    expect(findByTestId(renderer.getTree(), 'mobile-low-data-banner')).not.toBeNull();
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-network-badge'))).toContain(
      DEFAULT_MOBILE_MEET_LABELS.lowDataModeShort,
    );
    expect(rtcVideoRenders).toBe(1);

    // 1-tap "Resume video" button on banner calls setLowDataMode(false) and hides banner
    press(renderer, 'mobile-low-data-resume-btn');
    await tick(15);
    expect(lowDataCalls).toEqual([true, false]);
    expect(client.getSnapshot().networkQuality.lowDataMode).toBe(false);
    expect(findByTestId(renderer.getTree(), 'mobile-low-data-banner')).toBeNull();
    expect(rtcVideoRenders).toBe(1);

    renderer.unmount();
    await client.destroy();
  });

  test('wires setPreferredVideoPeer when focused peer changes and supports audioOnly vs video+audio recording selection', async () => {
    const doctor = makeDoctor();
    const patient = makePatient();
    const nurse = makePatient('peer-nurse');
    const { client, transport } = createCallClient(doctor, [patient, nurse]);

    const preferredCalls: Array<string | null> = [];
    const origSetPreferred = client.setPreferredVideoPeer.bind(client);
    client.setPreferredVideoPeer = async (peerId: string | null) => {
      preferredCalls.push(peerId);
      await origSetPreferred(peerId);
    };

    const startRecordingPayloads: unknown[] = [];
    transport.onRequest('recording.start', (data) => {
      startRecordingPayloads.push(data);
      return { recordingId: 'rec-audio-1', status: 'recording' };
    });

    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[createMobileRecordingPlugin({ placement: 'primary', requireConsent: false })]}
      />,
    );

    // Pinning nurse boosts nurse as preferred video peer
    press(renderer, `tile-press-${nurse.peerId}`);
    await tick();
    expect(preferredCalls).toContain(nurse.peerId);

    // Open Recording panel -> host sees Video + Audio and Audio only (faster transcript) options
    press(renderer, 'mobile-toolbar-plugin-recording-toggle');
    expect(findByTestId(renderer.getTree(), 'mobile-recording-mode-video-audio')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), 'mobile-recording-mode-audio-only')).not.toBeNull();

    // Select Audio only (faster transcript) and press Start recording
    press(renderer, 'mobile-recording-mode-audio-only');
    expect(
      findByTestId(renderer.getTree(), 'mobile-recording-mode-audio-only')!.props
        .accessibilityState,
    ).toEqual({ selected: true });
    press(renderer, 'mobile-recording-action-btn');
    await tick(15);

    expect(startRecordingPayloads).toHaveLength(1);
    expect(startRecordingPayloads[0]).toMatchObject({ audioOnly: true, requireConsent: false });

    // Switching back to Video + Audio sends audioOnly: false
    press(renderer, 'mobile-recording-mode-video-audio');
    press(renderer, 'mobile-recording-action-btn');
    await tick(15);
    expect(startRecordingPayloads).toHaveLength(2);
    expect(startRecordingPayloads[1]).toMatchObject({ audioOnly: false, requireConsent: false });

    renderer.unmount();
    await client.destroy();
  });

  test('MS-07: MobileMeetingScreen transitions cleanly from lobby to connected with host audio + video flowing', async () => {
    const doctor = makeDoctor('peer-doc-lobby');
    const patient = makePatient('peer-pat-lobby');

    const eventListeners = new Set<(event: string, data: unknown) => void>();
    const requestLog: Array<{ action: ClientAction; data: unknown }> = [];
    let trSeq = 0;
    let consSeq = 0;

    const transport: SignalingTransport = {
      state: 'connected',
      async connect() {},
      async request<T = unknown>(action: ClientAction, data: unknown = {}): Promise<T> {
        requestLog.push({ action, data });
        if (action === 'session.join') {
          return {
            roomId: 'visit-rn-lobby',
            sessionId: 'sess-rn-1',
            peerId: patient.peerId,
            status: 'lobby',
            locked: false,
            me: patient,
            participants: [],
            lobbyPeers: [],
            producers: [],
            iceServers: [],
            recording: { status: 'idle' },
          } as T;
        }
        if (action === 'media.getRouterRtpCapabilities') {
          await tick(10);
          return { rtpCapabilities: { codecs: [] } } as T;
        }
        if (action === 'media.createTransport') {
          return {
            id: `tr_${(data as { direction: string }).direction}_${++trSeq}`,
            iceParameters: {},
            iceCandidates: [],
            dtlsParameters: {},
          } as T;
        }
        if (action === 'media.consume') {
          const pid = String((data as { producerId: string }).producerId);
          return {
            id: `cons_${++consSeq}`,
            producerId: pid,
            kind: pid.includes('audio') ? 'audio' : 'video',
            rtpParameters: { codecs: [] },
            type: 'simple',
            producerPaused: false,
          } as T;
        }
        return { ok: true } as T;
      },
      onEvent(handler) {
        const fn = handler as unknown as (event: string, data: unknown) => void;
        eventListeners.add(fn);
        return () => eventListeners.delete(fn);
      },
      onStateChange() {
        return () => {};
      },
      close() {},
    };

    const emitEvent = (event: string, data: unknown) => {
      for (const fn of [...eventListeners]) fn(event, data);
    };

    const { factory } = createFakeDevice([]);
    const mediaAdapter = createNitroWebRTCMediaAdapter({
      registerWebRTCGlobals: () => {},
      createDevice: factory,
      mediaDevices: {
        async getUserMedia() {
          return createFakeStream([createFakeTrack('audio'), createFakeTrack('video')]);
        },
      },
    });

    const client = new MeetClient({
      transport,
      mediaAdapter,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    await client.join({ roomId: 'visit-rn-lobby', token: 'tok-pat' });
    expect(client.getSnapshot().connectionState).toBe('lobby');

    const renderer = createTestRenderer(
      <MobileMeetingScreen client={client} title="Cardiology Visit" />,
    );
    expect(findByTestId(renderer.getTree(), 'mobile-meeting-screen-lobby')).not.toBeNull();

    const admittedSnapshot = {
      roomId: 'visit-rn-lobby',
      sessionId: 'sess-rn-1',
      peerId: patient.peerId,
      status: 'joined' as const,
      locked: false,
      me: patient,
      participants: [doctor, patient],
      lobbyPeers: [],
      producers: [
        {
          producerId: 'prod-doc-audio',
          peerId: doctor.peerId,
          kind: 'audio' as const,
          source: 'mic' as const,
          paused: false,
        },
        {
          producerId: 'prod-doc-video',
          peerId: doctor.peerId,
          kind: 'video' as const,
          source: 'webcam' as const,
          paused: false,
        },
      ],
      iceServers: [],
      recording: { status: 'idle' as const },
    };

    // Deliver BOTH lobby.peerAdmitted + room.state back-to-back on the exact same tick
    emitEvent('lobby.peerAdmitted', {
      peerId: patient.peerId,
      byPeerId: doctor.peerId,
      snapshot: admittedSnapshot,
    });
    emitEvent('room.state', admittedSnapshot);
    await tick(35);

    expect(
      requestLog.filter((r) => r.action === 'media.getRouterRtpCapabilities'),
    ).toHaveLength(1);
    expect(
      requestLog.filter((r) => r.action === 'media.createTransport'),
    ).toHaveLength(2);
    expect(client.getSnapshot().connectionState).toBe('connected');
    expect(client.getSnapshot().remoteStreamsByPeer[doctor.peerId]?.audio?.producerId).toBe(
      'prod-doc-audio',
    );
    expect(client.getSnapshot().remoteStreamsByPeer[doctor.peerId]?.video?.producerId).toBe(
      'prod-doc-video',
    );

    // UI transitioned from lobby to active stage displaying host's tile with live video + audio
    expect(findByTestId(renderer.getTree(), 'mobile-meeting-screen-lobby')).toBeNull();
    expect(findByTestId(renderer.getTree(), 'mobile-meeting-screen')).not.toBeNull();
    expect(findByTestId(renderer.getTree(), `mobile-video-tile-${doctor.peerId}`)).not.toBeNull();
    expect(findByTestId(renderer.getTree(), `tile-avatar-${doctor.peerId}`)).toBeNull();
    expect(findByTestId(renderer.getTree(), `tile-muted-${doctor.peerId}`)).toBeNull();

    renderer.unmount();
    await client.destroy();
  });
});

describe('Call audio on the phone', () => {
  function createAudioSession(log: string[]) {
    return {
      async configure() {
        log.push('configure');
      },
      async setActive(active: boolean) {
        log.push(`active:${active}`);
      },
    };
  }

  test('leaves call mode when the call ends, and enters it again for the next one', async () => {
    const log: string[] = [];
    const adapter = createNitroWebRTCMediaAdapter({
      createDevice: createFakeDevice([]).factory,
      nitroWebRTC: { AudioSession: createAudioSession(log) },
      mediaDevices: {
        async getUserMedia(constraints) {
          return createFakeStream([createFakeTrack(constraints.audio ? 'audio' : 'video')]);
        },
      },
    });

    // The camera preview before a call must not interrupt other apps' sound
    await adapter.getUserMedia({ video: true });
    await adapter.releaseAudioSession!();
    expect(log).toEqual([]);

    await adapter.getUserMedia({ audio: true });
    await adapter.getUserMedia({ audio: true });
    expect(log).toEqual(['configure', 'active:true']);

    await adapter.releaseAudioSession!();
    await adapter.releaseAudioSession!();
    expect(log).toEqual(['configure', 'active:true', 'active:false']);

    // Ending one call and starting the next at once keeps the order
    log.length = 0;
    await adapter.getUserMedia({ audio: true });
    void adapter.releaseAudioSession!();
    await adapter.getUserMedia({ audio: true });
    expect(log).toEqual([
      'configure', 'active:true', 'active:false', 'configure', 'active:true',
    ]);
    await adapter.dispose();
    expect(log.at(-1)).toBe('active:false');
  });

  test('a session that refuses to change never fails the capture', async () => {
    const adapter = createNitroWebRTCMediaAdapter({
      createDevice: createFakeDevice([]).factory,
      nitroWebRTC: {
        AudioSession: {
          async setActive() {
            throw new Error('CallKit owns the audio session');
          },
        },
      },
      mediaDevices: {
        async getUserMedia() {
          return createFakeStream([createFakeTrack('audio')]);
        },
      },
    });
    expect((await adapter.getUserMedia({ audio: true })).getAudioTracks()).toHaveLength(1);
    await adapter.releaseAudioSession!();
  });
});

describe('MS-08: End for everyone', () => {
  test('asks first, then closes the room; leaving alone stays one tap further', async () => {
    const { client, transport } = createCallClient(makeDoctor(), [makePatient()]);
    let left = 0;
    const renderer = createTestRenderer(
      <MobileMeetingScreen client={client} onLeave={() => { left += 1; }} />,
    );
    const has = (testID: string) => findByTestId(renderer.getTree(), testID) !== null;
    const closed = () => transport.requests.filter((r) => r.action === 'moderator.closeRoom').length;

    press(renderer, 'mobile-toolbar-end-call');
    await tick();
    press(renderer, 'mobile-end-for-all-btn');
    expect(collectText(renderer.getTree())).toContain(DEFAULT_MOBILE_MEET_LABELS.endForAllMessage);
    expect(closed()).toBe(0);

    press(renderer, 'mobile-end-for-all-cancel-btn');
    expect(has('mobile-leave-call-btn')).toBe(true);
    expect(closed()).toBe(0);

    press(renderer, 'mobile-end-for-all-btn');
    press(renderer, 'mobile-end-for-all-confirm-btn');
    await tick(20);
    expect(closed()).toBe(1);
    expect(client.getSnapshot().connectionState).toBe('ended');
    expect(left).toBe(1);

    renderer.unmount();
    await client.destroy();
  });

  test('a server that refuses keeps the call and says so in our words', async () => {
    const { client, transport } = createCallClient(makeDoctor(), [makePatient()]);
    transport.onRequest('moderator.closeRoom', () => {
      throw new MeetProtocolError('FORBIDDEN', 'Missing permission room:close');
    });
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} />);
    press(renderer, 'mobile-toolbar-end-call');
    await tick();
    press(renderer, 'mobile-end-for-all-btn');
    press(renderer, 'mobile-end-for-all-confirm-btn');
    await tick(20);
    expect(client.getSnapshot().connectionState).toBe('connected');
    expect(collectText(findByTestId(renderer.getTree(), 'mobile-action-error'))).toBe(
      DEFAULT_MOBILE_MEET_LABELS.actionFailed,
    );
    renderer.unmount();
    await client.destroy();
  });

  test('someone without room:close never sees it, and leaves with one tap', async () => {
    const { client, transport } = createCallClient(makePatient(), [makeDoctor()]);
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} />);
    press(renderer, 'mobile-toolbar-end-call');
    await tick(20);
    expect(findByTestId(renderer.getTree(), 'mobile-end-for-all-btn')).toBeNull();
    expect(client.getSnapshot().connectionState).toBe('ended');
    expect(transport.requests.some((r) => r.action === 'moderator.closeRoom')).toBe(false);
    renderer.unmount();
    await client.destroy();
  });
});

describe('MS-04: audio only on a weak network', () => {
  test('says why there is no video, and one tap brings it back', async () => {
    const { client } = createCallClient(makePatient(), [makeDoctor()]);
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} />);
    const text = () => collectText(renderer.getTree());
    expect(text()).not.toContain(DEFAULT_MOBILE_MEET_LABELS.audioOnlyBanner);

    client.store.setState({ audioOnly: { active: true, reason: 'network' } });
    expect(text()).toContain(DEFAULT_MOBILE_MEET_LABELS.audioOnlyBanner);

    const chosen: boolean[] = [];
    const original = client.setAudioOnly.bind(client);
    client.setAudioOnly = async (enabled) => {
      chosen.push(enabled);
      await original(enabled);
    };
    const button = findNodes(
      renderer.getTree(),
      (node) =>
        typeof node.props.onPress === 'function' &&
        collectText(node).includes(DEFAULT_MOBILE_MEET_LABELS.resumeVideo),
    )[0]!;
    (button.props.onPress as () => void)();
    await tick(20);
    expect(chosen).toEqual([false]);
    expect(client.getSnapshot().audioOnly.active).toBe(false);
    expect(text()).not.toContain(DEFAULT_MOBILE_MEET_LABELS.audioOnlyBanner);
    renderer.unmount();
    await client.destroy();
  });
});

describe('MS-11, MS-12 and MS-13: the host app decides the words', () => {
  function openChat(uploader: () => Promise<void>, formatters?: MeetFormatters) {
    const transport = new FakeTransport();
    transport.onRequest('chat.requestUpload', () => ({
      fileId: 'f-1',
      storageKey: 'rooms/visit-101/scan.png',
      uploadUrl: 'https://clinic.example/upload',
      method: 'PUT',
      headers: {},
      expiresAt: Date.now() + 60_000,
    }));
    transport.onRequest('chat.getHistory', () => ({
      messages: [
        {
          messageId: 'm-1',
          roomId: 'visit-101',
          senderPeerId: 'peer-pat',
          senderParticipantId: 'pat-1',
          senderDisplayName: 'Sam',
          text: 'My results',
          attachments: [
            {
              fileId: 'f-0',
              fileName: 'lab.pdf',
              mimeType: 'application/pdf',
              size: 2048,
              storageKey: 'k',
              uploadedBy: 'pat-1',
              uploadedAt: 1_700_000_000_000,
            },
          ],
          createdAt: 1_700_000_000_000,
        },
      ],
    }));
    const client = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      fileUploader: uploader,
    });
    const doctor = makeDoctor();
    client.store.setState({
      connectionState: 'connected',
      roomId: 'visit-101',
      me: doctor,
      participants: { [doctor.peerId]: doctor },
    });
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        formatters={formatters}
        plugins={[
          createMobileChatPlugin({
            placement: 'primary',
            pickFile: async () => ({
              name: 'scan.png',
              type: 'image/png',
              size: 1024,
              data: new Uint8Array(1024),
            }),
          }),
        ]}
      />,
    );
    press(renderer, 'mobile-toolbar-plugin-chat-toggle');
    return { client, renderer, text: () => collectText(renderer.getTree()) };
  }

  async function sendFile(renderer: ReturnType<typeof createTestRenderer>) {
    press(renderer, 'mobile-chat-attach-btn');
    await tick();
    press(renderer, 'mobile-chat-send-btn');
    await tick(20);
  }

  const refuse = async () => {
    throw new UploadRejectedError(415, '{"error":{"code":"file_type_not_allowed"}}');
  };

  test('writes times, sizes and a refused file the way the host does', async () => {
    const seen: UploadRejectedError[] = [];
    const { client, renderer, text } = openChat(refuse, {
      time: (at) => `at ${at}`,
      fileSize: (bytes) => `${bytes} octets`,
      uploadError: (error) => {
        seen.push(error);
        const data = error.data as { error: { code: string } };
        return data.error.code === 'file_type_not_allowed' ? 'Send a photo or a PDF.' : undefined;
      },
    });
    await tick();
    expect(text()).toContain('at 1700000000000');
    expect(text()).toContain('2048 octets');

    await sendFile(renderer);
    expect(seen[0]!.status).toBe(415);
    expect(text()).toContain('Send a photo or a PDF.');
    expect(text()).not.toContain('file_type_not_allowed');
    expect(text()).not.toContain('HTTP');
    renderer.unmount();
    await client.destroy();
  });

  test('without a callback a refused file shows the upload label, never the answer', async () => {
    const { client, renderer, text } = openChat(refuse);
    await tick();
    await sendFile(renderer);
    expect(text()).toContain(DEFAULT_MOBILE_MEET_LABELS.uploadFailed);
    expect(text()).not.toContain('file_type_not_allowed');
    expect(text()).not.toContain('HTTP');
    renderer.unmount();
    await client.destroy();
  });

  test('someone reconnecting in the waiting room is shown as away and cannot be admitted', async () => {
    const { client } = createCallClient(makeDoctor());
    const waiting = makePatient('peer-waiting');
    client.store.setState({ lobbyPeers: { [waiting.peerId]: { ...waiting, away: true } } });
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[createMobileParticipantsPlugin({ placement: 'primary' })]}
      />,
    );
    press(renderer, 'mobile-toolbar-plugin-participants-toggle');
    const row = () => findByTestId(renderer.getTree(), `mobile-lobby-peer-${waiting.peerId}`)!;
    const admit = () =>
      findNodes(
        row(),
        (node) => node.props.accessibilityLabel === `${DEFAULT_MOBILE_MEET_LABELS.admit}, ${waiting.displayName}`,
      )[0]!;
    expect(collectText(row())).toContain(DEFAULT_MOBILE_MEET_LABELS.reconnecting);
    expect(admit().props.disabled).toBe(true);

    client.store.setState({ lobbyPeers: { [waiting.peerId]: waiting } });
    expect(collectText(row())).not.toContain(DEFAULT_MOBILE_MEET_LABELS.reconnecting);
    expect(admit().props.disabled).toBeFalsy();
    renderer.unmount();
    await client.destroy();
  });
});

describe('MS-03: automatic recording', () => {
  test('has nothing to press while the server records', async () => {
    const { client } = createCallClient(makeDoctor(), [makePatient()]);
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[createMobileRecordingPlugin({ placement: 'primary' })]}
      />,
    );
    const button = () => findByTestId(renderer.getTree(), 'mobile-recording-action-btn');
    press(renderer, 'mobile-toolbar-plugin-recording-toggle');
    client.store.setState({ recording: { status: 'recording', recordingId: 'r', automatic: true } });
    expect(button()).toBeNull();
    client.store.setState({ recording: { status: 'recording', recordingId: 'r' } });
    expect(button()).not.toBeNull();
    renderer.unmount();
    await client.destroy();
  });
});

describe('MS-16: the waiting room', () => {
  const joinOptions = { roomId: 'visit-101', token: 'tok', audio: true, video: true };

  function openLobby() {
    const { client } = createCallClient(null);
    const started: string[] = [];
    client.enableMic = async () => void started.push('mic');
    client.enableCam = async () => void started.push('cam');
    const captured: MediaTrackLike[] = [];
    const asked: unknown[] = [];
    const seen: Array<{ micOn: boolean; camOn: boolean }> = [];
    const Reader = ({ extra }: { extra?: unknown }) => {
      const { micOn, camOn } = extra as { micOn: boolean; camOn: boolean };
      seen.push({ micOn, camOn });
      return <Text testID="host-content">{`${micOn} ${camOn}`}</Text>;
    };
    const slot = [{ id: 'reader', component: Reader }];
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        joinOptions={joinOptions}
        previewMediaAdapter={{
          getUserMedia: async () => {
            const track = createFakeTrack('video', `own-${captured.length}`);
            captured.push(track);
            return createFakeStream([track]);
          },
          requestPermissions: async (devices) => void asked.push(devices),
        }}
        plugins={[{ id: 'host', slots: { 'prejoin.content': slot, 'lobby.content': slot } }]}
      />,
    );
    const has = (id: string) => findByTestId(renderer.getTree(), id) !== null;
    return { client, started, captured, asked, renderer, has };
  }

  test('asks for the microphone while they wait, and only if it is on', async () => {
    const { client, asked, renderer } = openLobby();
    await tick();
    press(renderer, 'mobile-prejoin-mic');
    client.store.setState({ connectionState: 'joining' });
    client.store.setState({ connectionState: 'lobby' });
    await tick();
    expect(asked).toEqual([]);
    press(renderer, 'mobile-lobby-mic');
    await tick();
    expect(asked).toEqual([{ audio: true }]);
    renderer.unmount();
  });

  test('has the switches, starting as they were left, and the call starts with what they are', async () => {
    const { client, started, captured, renderer, has } = openLobby();
    await tick();
    const hostContent = () => collectText(findByTestId(renderer.getTree(), 'host-content'));
    expect(hostContent()).toBe('true true');
    press(renderer, 'mobile-prejoin-mic');
    expect(hostContent()).toBe('false true');

    client.store.setState({ connectionState: 'joining' });
    client.store.setState({ connectionState: 'lobby' });
    await tick();
    expect(has('mobile-lobby-preview-tile')).toBe(true);
    expect(has('mobile-lobby-audio-route')).toBe(true);
    expect(hostContent()).toBe('false true');
    expect(started).toEqual([]);

    // The line drops before they are let in: they keep the waiting room
    client.store.setState({ connectionState: 'reconnecting' });
    expect(has('mobile-meeting-screen-lobby')).toBe(true);
    expect(has('mobile-lobby-reconnecting')).toBe(true);
    client.store.setState({ connectionState: 'lobby' });
    expect(has('mobile-lobby-reconnecting')).toBe(false);

    press(renderer, 'mobile-lobby-mic');
    press(renderer, 'mobile-lobby-cam');
    expect(has('mobile-lobby-preview-tile')).toBe(false);
    expect(captured.every((track) => track.readyState === 'ended')).toBe(true);
    expect(started).toEqual([]);

    client.store.setState({ connectionState: 'connected' });
    await tick();
    expect(started).toEqual(['mic']);

    // A drop during the call shows the call, and starts nothing again
    client.store.setState({ connectionState: 'reconnecting' });
    expect(has('mobile-meeting-screen-lobby')).toBe(false);
    client.store.setState({ connectionState: 'connected' });
    await tick();
    expect(started).toEqual(['mic']);
    renderer.unmount();
    await client.destroy();
  });

  test('let in while the line was down, the camera is released and then started for the call', async () => {
    const { client, started, captured, renderer } = openLobby();
    client.store.setState({ connectionState: 'lobby' });
    await tick();
    client.enableCam = async () => {
      started.push(captured.every((track) => track.readyState === 'ended') ? 'cam' : 'busy');
    };
    client.store.setState({ connectionState: 'reconnecting' });
    client.store.setState({ connectionState: 'connected' });
    await tick();
    expect(started).toEqual(['mic', 'cam']);
    renderer.unmount();
    await client.destroy();
  });

  test('the own picture is never sharp, and the preview leaves room on a short phone', async () => {
    const { client, renderer } = openLobby();
    await tick();
    const height = () => {
      const { style } = findByTestId(renderer.getTree(), 'mobile-prejoin-preview')!.props;
      return flattenStyle(style).height as number;
    };
    const scroll = findNodes(renderer.getTree(), (node) => Boolean(node.props.contentContainerStyle && node.props.onLayout))[0]!;
    const layout = (h: number) =>
      (scroll.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 360, height: h, x: 0, y: 0 } } });
    layout(560);
    expect(height()).toBeLessThan(270);
    layout(900);
    expect(height()).toBe(340);

    client.store.setState({ connectionState: 'lobby' });
    await tick();
    const tile = () => findByTestId(renderer.getTree(), 'mobile-lobby-preview-tile')!;
    const video = () => findNodes(tile(), (node) => String(node.props.testID ?? '').startsWith('video-track-placeholder'));
    expect(video()).toHaveLength(0);
    (tile().props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 140, height: 140, x: 0, y: 0 } } });
    expect(video()).toHaveLength(1);
    const small = findNodes(tile(), (node) => 'transform' in flattenStyle(node.props.style))[0]!;
    expect(small.props.style).toMatchObject({ width: 10, height: 10, transform: [{ scale: 14 }] });
    renderer.unmount();
    await client.destroy();
  });
});

describe('MS-16 and MS-23: who is paused or away', () => {
  test('shows their initials and says why, instead of a black or still picture', async () => {
    const patient = makePatient();
    const { client } = createCallClient(makeDoctor(), [patient]);
    const renderer = createTestRenderer(<MobileMeetingScreen client={client} />);
    const track = createFakeTrack('video', 'remote');
    const show = (paused: boolean, away?: boolean) => {
      const peer = { ...patient, ...(away ? { away } : {}) };
      client.store.setState((prev) => ({
        ...prev,
        participants: { ...prev.participants, [peer.peerId]: peer },
        remoteStreamsByPeer: {
          [peer.peerId]: {
            video: {
              consumerId: 'c1', producerId: 'p1', peerId: peer.peerId, kind: 'video', source: 'webcam',
              track, stream: createFakeStream([track]), paused, producerPaused: false,
            },
          },
        } as never,
      }));
      return collectText(findByTestId(renderer.getTree(), `tile-avatar-${peer.peerId}`));
    };
    expect(show(false)).toBe('');
    expect(show(true)).toContain(DEFAULT_MOBILE_MEET_LABELS.videoPaused);
    expect(show(false, true)).toContain(DEFAULT_MOBILE_MEET_LABELS.participantAway);
    expect(findByTestId(renderer.getTree(), `tile-muted-${patient.peerId}`)).toBeNull();
    expect(show(false)).toBe('');
    renderer.unmount();
    await client.destroy();
  });

  test('the host can leave the title more room', async () => {
    const { client } = createCallClient(makeDoctor(), [makePatient()]);
    client.store.setState({ recording: { status: 'recording' } });
    for (const hidden of [false, true]) {
      const renderer = createTestRenderer(
        <MobileMeetingScreen
          client={client}
          plugins={[createMobileRecordingPlugin()]}
          {...(hidden ? { showRecordingChip: false, showLayoutToggle: false } : {})}
        />,
      );
      const has = (id: string) => findByTestId(renderer.getTree(), id) !== null;
      expect(has('mobile-recording-header-badge')).toBe(!hidden);
      expect(has('mobile-recording-fallback-pill')).toBe(false);
      expect(has('mobile-header-layout-toggle')).toBe(!hidden);
      renderer.unmount();
    }
    await client.destroy();
  });
});

describe('MS-19: the chat on the phone', () => {
  test('one cancelled file leaves the others, a retry clears failed cards, and the badge is spoken', async () => {
    const transport = new FakeTransport();
    let asked = 0;
    transport.onRequest('chat.requestUpload', () => ({
      fileId: `f-${++asked}`, storageKey: 'k', uploadUrl: 'https://clinic.example/upload', method: 'PUT',
      headers: {}, expiresAt: Date.now() + 60_000,
    }));
    transport.onRequest('chat.getHistory', () => ({ messages: [] }));
    const sent: Array<Record<string, unknown>> = [];
    transport.onRequest('chat.send', (data) => {
      sent.push(data as Record<string, unknown>);
      return {};
    });
    let mode: 'hang' | 'fail' | 'ok' = 'hang';
    const client = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      fileUploader: ({ signal }) =>
        mode === 'ok'
          ? Promise.resolve()
          : mode === 'fail'
            ? Promise.reject(new Error('refused'))
            : new Promise((_, reject) =>
                signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' }))),
              ),
    });
    const doctor = makeDoctor();
    const patient = makePatient();
    client.store.setState({
      connectionState: 'connected', roomId: 'visit-101', me: doctor,
      participants: { [doctor.peerId]: doctor, [patient.peerId]: patient },
    });
    const opened: unknown[] = [];
    const renderer = createTestRenderer(
      <MobileMeetingScreen
        client={client}
        plugins={[
          createMobileChatPlugin({
            placement: 'primary',
            openUrl: (_url, attachment, context) => void opened.push([attachment.fileName, context.source]),
            pickFile: async () =>
              ['a.pdf', 'b.pdf'].map((name) => ({
                name, type: 'application/pdf', size: 4, data: new Uint8Array(4),
              })),
          }),
        ]}
      />,
    );
    const tree = () => renderer.getTree();
    const toggle = () => findByTestId(tree(), 'mobile-toolbar-plugin-chat-toggle')!;
    transport.onRequest('chat.requestDownload', () => ({ downloadUrl: 'https://clinic.example/d', expiresAt: 0 }));
    client.store.setState({
      messages: [
        {
          messageId: 'm1', roomId: 'visit-101', senderPeerId: patient.peerId, senderParticipantId: 'p',
          senderDisplayName: 'Sam', createdAt: Date.now(),
          attachments: [
            { fileId: 'f0', fileName: 'Evening routine.pdf', mimeType: 'application/pdf', size: 9, storageKey: 'k', uploadedBy: 'p', uploadedAt: 1 },
          ],
        },
        {
          messageId: 'm2', roomId: 'visit-101', senderPeerId: patient.peerId, senderParticipantId: 'p',
          senderDisplayName: 'Sam', createdAt: Date.now() + 1, text: 'this one', attachments: [],
          replyTo: { messageId: 'm1', senderDisplayName: 'Sam', attachmentCount: 1, attachmentName: 'Evening routine.pdf' },
        },
      ],
    });
    expect(toggle().props.accessibilityLabel).toBe('Chat, 2');
    press(renderer, 'mobile-toolbar-plugin-chat-toggle');
    await tick();
    expect(collectText(findByTestId(tree(), 'mobile-chat-quote-m2'))).toContain('Evening routine.pdf');
    press(renderer, 'mobile-chat-attachment-f0');
    await tick();
    expect(opened).toEqual([['Evening routine.pdf', 'file']]);

    const staged = () =>
      findNodes(tree(), (node) => /^mobile-chat-staged-remove-/.test(String(node.props.testID ?? ''))).map(
        (node) => node.props.accessibilityLabel,
      );
    const cards = () => Object.values(client.getSnapshot().uploads).map((u) => `${u.fileName} ${u.status}`);

    press(renderer, 'mobile-chat-attach-btn');
    await tick();
    press(renderer, 'mobile-chat-send-btn');
    await tick();
    Object.values(client.getSnapshot().uploads)[0]!.cancel();
    await tick();
    expect(staged()).toEqual(['Remove b.pdf']);
    expect(findByTestId(tree(), 'mobile-chat-upload-tray')).toBeNull();

    mode = 'fail';
    press(renderer, 'mobile-chat-send-btn');
    await tick();
    expect(staged()).toEqual(['Remove b.pdf']);
    expect(cards()).toContain('b.pdf failed');
    mode = 'ok';
    press(renderer, 'mobile-chat-send-btn');
    await tick(20);
    expect(sent).toHaveLength(1);
    expect(staged()).toEqual([]);
    expect(cards().filter((card) => card.endsWith('failed'))).toEqual([]);
    expect(findByTestId(tree(), 'mobile-chat-upload-tray')).toBeNull();
    renderer.unmount();
    await client.destroy();
  });
});
