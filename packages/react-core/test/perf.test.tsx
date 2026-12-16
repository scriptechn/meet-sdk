import { describe, expect, test } from 'bun:test';
import * as React from 'react';
import {
  Fragment,
  isValidElement,
  type Context,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  MeetClient,
  syncPeerRemoteStreams,
  type RemoteTrackStream,
  type SignalingConnectionState,
  type SignalingTransport,
} from '@scriptechn/meet-client-core';
import type { ClientAction, ParticipantSnapshot } from '@scriptechn/meet-protocol';
import {
  MeetingInternalContext,
  MeetingProvider,
  PluginComponentRenderer,
  PluginSlot,
  shallowEqual,
  useActiveSpeaker,
  useAudioLevel,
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
  type ChatTypingPeer,
  type MeetingCommands,
  type MeetingInternalContextValue,
  type MeetingPlugin,
  type PluginComponentProps,
} from '../src/index.js';

// --- Headless React 19 Fiber/Hook Harness (Zero DOM / Zero RN) ---

type HookRecord =
  | { kind: 'ref'; ref: { current: unknown } }
  | { kind: 'memo'; value: unknown; deps: readonly unknown[] | undefined }
  | { kind: 'callback'; fn: unknown; deps: readonly unknown[] | undefined }
  | { kind: 'state'; value: unknown }
  | { kind: 'reducer'; value: unknown; reducer: (s: any, a: any) => any }
  | {
      kind: 'effect';
      create: () => void | (() => void);
      deps: readonly unknown[] | undefined;
      cleanup?: () => void;
      dirty: boolean;
    }
  | {
      kind: 'syncExternalStore';
      subscribe: (onStoreChange: () => void) => () => void;
      getSnapshot: () => unknown;
      snapshot: unknown;
      unsubscribe?: () => void;
    };

interface FiberNode {
  type: unknown;
  props: Record<string, unknown>;
  hooks: HookRecord[];
  contextSubscriptions: Set<Context<any>>;
  providerContext?: Context<any>;
  providerValue?: unknown;
  children: FiberNode[];
  parent: FiberNode | null;
  unmounted: boolean;
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function isContextProviderElement(type: unknown): Context<any> | null {
  if (!type || typeof type !== 'object') return null;
  const obj = type as Record<string, unknown>;
  if ('_context' in obj && obj._context && typeof obj._context === 'object') {
    return obj._context as Context<any>;
  }
  if ('Provider' in obj && 'Consumer' in obj && '_currentValue' in obj) {
    return type as Context<any>;
  }
  return null;
}

class HeadlessReactRoot {
  private rootFiber: FiberNode | null = null;
  private activeFiber: FiberNode | null = null;
  private hookIndex = 0;
  private readonly contextStacks = new Map<Context<any>, unknown[]>();
  private readonly pendingEffects: Array<{ fiber: FiberNode; hook: Extract<HookRecord, { kind: 'effect' }> }> = [];

  private getReactInternals(): { H: unknown } {
    const internals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    if (!internals) {
      throw new Error('React 19 client internals unavailable for headless hook harness');
    }
    return internals;
  }

  private createDispatcher() {
    const self = this;
    const requireFiber = (): FiberNode => {
      if (!self.activeFiber) {
        throw new Error('Hook invoked outside headless render');
      }
      return self.activeFiber;
    };

    const nextHook = <T extends HookRecord>(init: () => T): T => {
      const fiber = requireFiber();
      const idx = self.hookIndex++;
      if (idx >= fiber.hooks.length) {
        const created = init();
        fiber.hooks.push(created);
        return created;
      }
      return fiber.hooks[idx] as T;
    };

    return {
      readContext<T>(ctx: Context<T>): T {
        const fiber = requireFiber();
        fiber.contextSubscriptions.add(ctx);
        const stack = self.contextStacks.get(ctx);
        if (stack && stack.length > 0) {
          return stack[stack.length - 1] as T;
        }
        return (ctx as unknown as { _currentValue: T })._currentValue;
      },
      useContext<T>(ctx: Context<T>): T {
        return this.readContext(ctx);
      },
      useRef<T>(initialValue: T): { current: T } {
        const hook = nextHook(() => ({ kind: 'ref', ref: { current: initialValue } }));
        return hook.ref as { current: T };
      },
      useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
        const fiber = requireFiber();
        const idx = self.hookIndex++;
        if (idx >= fiber.hooks.length) {
          const value = factory();
          fiber.hooks.push({ kind: 'memo', value, deps });
          return value;
        }
        const hook = fiber.hooks[idx] as Extract<HookRecord, { kind: 'memo' }>;
        if (depsChanged(hook.deps, deps)) {
          hook.value = factory();
          hook.deps = deps;
        }
        return hook.value as T;
      },
      useCallback<T extends (...args: any[]) => any>(fn: T, deps?: readonly unknown[]): T {
        const fiber = requireFiber();
        const idx = self.hookIndex++;
        if (idx >= fiber.hooks.length) {
          fiber.hooks.push({ kind: 'callback', fn, deps });
          return fn;
        }
        const hook = fiber.hooks[idx] as Extract<HookRecord, { kind: 'callback' }>;
        if (depsChanged(hook.deps, deps)) {
          hook.fn = fn;
          hook.deps = deps;
        }
        return hook.fn as T;
      },
      useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
        const fiber = requireFiber();
        const hook = nextHook(() => ({
          kind: 'state',
          value: typeof initial === 'function' ? (initial as () => T)() : initial,
        }));
        const setState = (action: T | ((prev: T) => T)) => {
          if (fiber.unmounted) return;
          const next =
            typeof action === 'function'
              ? (action as (prev: T) => T)(hook.value as T)
              : action;
          if (!Object.is(hook.value, next)) {
            hook.value = next;
            self.rerenderFiber(fiber);
          }
        };
        return [hook.value as T, setState];
      },
      useReducer<S, A>(
        reducer: (state: S, action: A) => S,
        initialArg: S,
        init?: (arg: S) => S,
      ): [S, (action: A) => void] {
        const fiber = requireFiber();
        const hook = nextHook(() => ({
          kind: 'reducer',
          value: init ? init(initialArg) : initialArg,
          reducer,
        }));
        hook.reducer = reducer;
        const dispatch = (action: A) => {
          if (fiber.unmounted) return;
          const next = hook.reducer(hook.value, action);
          if (!Object.is(hook.value, next)) {
            hook.value = next;
            self.rerenderFiber(fiber);
          }
        };
        return [hook.value as S, dispatch];
      },
      useEffect(create: () => void | (() => void), deps?: readonly unknown[]): void {
        const fiber = requireFiber();
        const idx = self.hookIndex++;
        if (idx >= fiber.hooks.length) {
          const hook: Extract<HookRecord, { kind: 'effect' }> = {
            kind: 'effect',
            create,
            deps,
            dirty: true,
          };
          fiber.hooks.push(hook);
          self.pendingEffects.push({ fiber, hook });
          return;
        }
        const hook = fiber.hooks[idx] as Extract<HookRecord, { kind: 'effect' }>;
        if (depsChanged(hook.deps, deps)) {
          hook.create = create;
          hook.deps = deps;
          hook.dirty = true;
          self.pendingEffects.push({ fiber, hook });
        }
      },
      useSyncExternalStore<T>(
        subscribe: (onStoreChange: () => void) => () => void,
        getSnapshot: () => T,
      ): T {
        const fiber = requireFiber();
        const idx = self.hookIndex++;
        const currentSnapshot = getSnapshot();

        if (idx >= fiber.hooks.length) {
          const hook: Extract<HookRecord, { kind: 'syncExternalStore' }> = {
            kind: 'syncExternalStore',
            subscribe,
            getSnapshot,
            snapshot: currentSnapshot,
          };
          fiber.hooks.push(hook);
          const onStoreChange = () => {
            if (fiber.unmounted) return;
            const nextSnap = hook.getSnapshot();
            // Exact React useSyncExternalStore bailout: skip re-render when Object.is matches!
            if (!Object.is(hook.snapshot, nextSnap)) {
              hook.snapshot = nextSnap;
              self.rerenderFiber(fiber);
            }
          };
          hook.unsubscribe = subscribe(onStoreChange);
          return currentSnapshot;
        }

        const hook = fiber.hooks[idx] as Extract<HookRecord, { kind: 'syncExternalStore' }>;
        hook.getSnapshot = getSnapshot;
        hook.snapshot = currentSnapshot;
        if (hook.subscribe !== subscribe) {
          hook.unsubscribe?.();
          hook.subscribe = subscribe;
          const onStoreChange = () => {
            if (fiber.unmounted) return;
            const nextSnap = hook.getSnapshot();
            if (!Object.is(hook.snapshot, nextSnap)) {
              hook.snapshot = nextSnap;
              self.rerenderFiber(fiber);
            }
          };
          hook.unsubscribe = subscribe(onStoreChange);
        }
        return currentSnapshot;
      },
    };
  }

  private withDispatcher<T>(fn: () => T): T {
    const internals = this.getReactInternals();
    const prev = internals.H;
    internals.H = this.createDispatcher();
    try {
      return fn();
    } finally {
      internals.H = prev;
    }
  }

  private pushContext(ctx: Context<any>, value: unknown): void {
    let stack = this.contextStacks.get(ctx);
    if (!stack) {
      stack = [];
      this.contextStacks.set(ctx, stack);
    }
    stack.push(value);
  }

  private popContext(ctx: Context<any>): void {
    this.contextStacks.get(ctx)?.pop();
  }

  private withAncestorContexts<T>(fiber: FiberNode, fn: () => T): T {
    const ancestors: Array<{ ctx: Context<any>; value: unknown }> = [];
    let cur = fiber.parent;
    while (cur) {
      if (cur.providerContext) {
        ancestors.push({ ctx: cur.providerContext, value: cur.providerValue });
      }
      cur = cur.parent;
    }
    ancestors.reverse();
    for (const a of ancestors) this.pushContext(a.ctx, a.value);
    try {
      return fn();
    } finally {
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        this.popContext(ancestors[i]!.ctx);
      }
    }
  }

  private flushEffects(): void {
    while (this.pendingEffects.length > 0) {
      const item = this.pendingEffects.shift()!;
      if (item.fiber.unmounted || !item.hook.dirty) continue;
      item.hook.dirty = false;
      item.hook.cleanup?.();
      const cleanup = item.hook.create();
      item.hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
  }

  private normalizeChildren(node: ReactNode): ReactElement[] {
    const out: ReactElement[] = [];
    const visit = (n: ReactNode) => {
      if (n === null || n === undefined || typeof n === 'boolean' || typeof n === 'string' || typeof n === 'number') {
        return;
      }
      if (Array.isArray(n)) {
        for (const item of n) visit(item);
        return;
      }
      if (isValidElement(n)) {
        if (n.type === Fragment) {
          visit((n.props as { children?: ReactNode }).children);
        } else {
          out.push(n);
        }
      }
    };
    visit(node);
    return out;
  }

  private mountOrUpdateElement(
    element: ReactElement,
    existing: FiberNode | undefined,
    parent: FiberNode | null,
    changedContexts: Set<Context<any>>,
  ): FiberNode {
    const props = (element.props ?? {}) as Record<string, unknown>;
    const canReuse = existing && existing.type === element.type;
    const fiber: FiberNode = canReuse
      ? existing
      : {
          type: element.type,
          props,
          hooks: [],
          contextSubscriptions: new Set(),
          children: [],
          parent,
          unmounted: false,
        };

    if (existing && !canReuse) {
      this.unmountFiber(existing);
    }

    const prevProps = fiber.props;
    fiber.props = props;
    fiber.parent = parent;

    const providerCtx = isContextProviderElement(element.type);
    if (providerCtx) {
      const nextValue = props.value;
      const valueChanged = canReuse && !Object.is(fiber.providerValue, nextValue);
      fiber.providerContext = providerCtx;
      fiber.providerValue = nextValue;

      const nextChanged = new Set(changedContexts);
      if (valueChanged) {
        nextChanged.add(providerCtx);
      }

      this.pushContext(providerCtx, nextValue);
      try {
        const childElements = this.normalizeChildren(props.children as ReactNode);
        this.reconcileChildren(fiber, childElements, nextChanged);
      } finally {
        this.popContext(providerCtx);
      }
      return fiber;
    }

    if (typeof element.type === 'function') {
      const subscribedChanged = Array.from(fiber.contextSubscriptions).some((ctx) =>
        changedContexts.has(ctx),
      );
      const propsChanged = !canReuse || !shallowEqual(prevProps, props);

      // Bail out if props are unchanged and no subscribed context changed (like React.memo / stable Provider children)
      if (canReuse && !propsChanged && !subscribedChanged) {
        return fiber;
      }

      this.renderFunctionFiber(fiber, changedContexts);
      return fiber;
    }

    // Host element
    const childElements = this.normalizeChildren(props.children as ReactNode);
    this.reconcileChildren(fiber, childElements, changedContexts);
    return fiber;
  }

  private renderFunctionFiber(fiber: FiberNode, changedContexts: Set<Context<any>>): void {
    const maybeClass = fiber.type as unknown as {
      prototype?: { isReactComponent?: unknown };
      new (props: Record<string, unknown>): { render(): ReactNode };
    };

    if (maybeClass.prototype && maybeClass.prototype.isReactComponent) {
      const instance = new maybeClass(fiber.props);
      const rendered = instance.render();
      const childElements = this.normalizeChildren(rendered);
      this.reconcileChildren(fiber, childElements, changedContexts);
      return;
    }

    const fn = fiber.type as (props: Record<string, unknown>) => ReactNode;
    const prevActive = this.activeFiber;
    const prevHookIndex = this.hookIndex;
    this.activeFiber = fiber;
    this.hookIndex = 0;
    fiber.contextSubscriptions.clear();

    let rendered: ReactNode;
    try {
      rendered = fn(fiber.props);
    } finally {
      this.activeFiber = prevActive;
      this.hookIndex = prevHookIndex;
    }

    const childElements = this.normalizeChildren(rendered);
    this.reconcileChildren(fiber, childElements, changedContexts);
  }

  private reconcileChildren(
    parent: FiberNode,
    nextElements: ReactElement[],
    changedContexts: Set<Context<any>>,
  ): void {
    const prevChildren = parent.children;
    const nextChildren: FiberNode[] = [];
    for (let i = 0; i < nextElements.length; i += 1) {
      const childFiber = this.mountOrUpdateElement(
        nextElements[i]!,
        prevChildren[i],
        parent,
        changedContexts,
      );
      nextChildren.push(childFiber);
    }
    for (let i = nextElements.length; i < prevChildren.length; i += 1) {
      this.unmountFiber(prevChildren[i]!);
    }
    parent.children = nextChildren;
  }

  private rerenderFiber(fiber: FiberNode): void {
    if (fiber.unmounted) return;
    this.withDispatcher(() => {
      this.withAncestorContexts(fiber, () => {
        this.renderFunctionFiber(fiber, new Set());
      });
    });
    this.flushEffects();
  }

  private unmountFiber(fiber: FiberNode): void {
    fiber.unmounted = true;
    for (const child of fiber.children) {
      this.unmountFiber(child);
    }
    for (const hook of fiber.hooks) {
      if (hook.kind === 'syncExternalStore') {
        hook.unsubscribe?.();
      } else if (hook.kind === 'effect') {
        hook.cleanup?.();
      }
    }
    fiber.children = [];
  }

  render(element: ReactElement): void {
    this.withDispatcher(() => {
      this.rootFiber = this.mountOrUpdateElement(
        element,
        this.rootFiber ?? undefined,
        null,
        new Set(),
      );
    });
    this.flushEffects();
  }

  unmount(): void {
    if (this.rootFiber) {
      this.unmountFiber(this.rootFiber);
      this.rootFiber = null;
    }
  }
}

// --- Test Fixtures ---

class StubTransport implements SignalingTransport {
  state: SignalingConnectionState = 'connected';
  async connect(): Promise<void> {}
  async request<T = unknown>(_action: ClientAction, _data?: unknown): Promise<T> {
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

function makePeer(peerId: string, displayName: string, role = 'patient'): ParticipantSnapshot {
  return {
    peerId,
    participantId: `user-${peerId}`,
    displayName,
    role,
    permissions: ['media:audio', 'media:video', 'chat:send'],
    joinedAt: 1700000000000,
  };
}

function makeRemoteStream(consumerId: string, peerId: string): RemoteTrackStream {
  return {
    consumerId,
    producerId: `prod-${consumerId}`,
    peerId,
    kind: 'video',
    source: 'webcam',
    track: { id: `track-${consumerId}`, kind: 'video', enabled: true, stop() {} },
    stream: {
      id: `stream-${consumerId}`,
      getTracks: () => [],
      getAudioTracks: () => [],
      getVideoTracks: () => [],
    },
    paused: false,
    producerPaused: false,
  };
}

// --- Performance & Render-Isolation Tests ---

describe('shallowEqual', () => {
  test('compares primitives, NaN, arrays, and plain objects accurately', () => {
    expect(shallowEqual(1, 1)).toBe(true);
    expect(shallowEqual(NaN, NaN)).toBe(true);
    expect(shallowEqual(+0, -0)).toBe(false);
    expect(shallowEqual({ a: 1, b: 'x' }, { a: 1, b: 'x' })).toBe(true);
    expect(shallowEqual({ a: 1, b: 'x' }, { a: 1, b: 'y' })).toBe(false);
    expect(shallowEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(shallowEqual([1, 2, 3], [1, 2, 3])).toBe(true);
    expect(shallowEqual([1, 2], [1, 2, 3])).toBe(false);
    expect(shallowEqual(null, {})).toBe(false);
  });
});

describe('react-core zero-waste selector-based subscriptions', () => {
  test('50 consumerScores ticks + 20 activeSpeaker updates cause ZERO re-renders in useChat, useRecording, useLocalMedia, useMeeting, and unrelated tiles', async () => {
    const client = new MeetClient({
      transport: new StubTransport(),
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    const peerA = makePeer('peer-a', 'Dr. Ada', 'doctor');
    const peerB = makePeer('peer-b', 'Patient Sam', 'patient');
    const streamA = makeRemoteStream('cons-a', 'peer-a');
    const streamB = makeRemoteStream('cons-b', 'peer-b');
    const initialRemoteStreams = { 'cons-a': streamA, 'cons-b': streamB };

    client.store.setState({
      roomId: 'room-perf',
      sessionId: 'sess-perf',
      connectionState: 'connected',
      me: peerA,
      participants: { 'peer-a': peerA, 'peer-b': peerB },
      remoteStreams: initialRemoteStreams,
      remoteStreamsByPeer: syncPeerRemoteStreams({}, initialRemoteStreams),
      consumerScores: {
        'cons-a': { consumerId: 'cons-a', peerId: 'peer-a', score: 10 },
        'cons-b': { consumerId: 'cons-b', peerId: 'peer-b', score: 10 },
      },
    });

    const counts = {
      chat: 0,
      recording: 0,
      localMedia: 0,
      meeting: 0,
      participants: 0,
      activeSpeaker: 0,
      scoreA: 0,
      scoreB: 0,
      peerTileA: 0,
      peerTileB: 0,
      registry: 0,
      recordingSlot: 0,
    };

    const observedContextRefs = new Set<MeetingInternalContextValue>();
    const observed: {
      scoreA: number | undefined;
      scoreB: number | undefined;
      speaker: string | null;
      peerAName: string | undefined;
      peerBStreams: ReturnType<typeof usePeerRemoteStreams>;
      chatCount: number;
      recordingStatus: string;
    } = {
      scoreA: undefined,
      scoreB: undefined,
      speaker: null,
      peerAName: undefined,
      peerBStreams: undefined,
      chatCount: 0,
      recordingStatus: 'idle',
    };

    const plugins: readonly MeetingPlugin[] = [
      {
        id: 'perf-plugin',
        toolbar: [
          {
            id: 'chat-btn',
            label: 'Chat',
            placement: 'primary',
            order: 1,
            badge: (ctx) => ctx.state.messages.length,
            onPress: () => {},
          },
        ],
        slots: {
          'header.end': [
            {
              id: 'rec-pill',
              order: 1,
              visible: (ctx) => ctx.state.recording.status === 'recording',
              component: () => {
                counts.recordingSlot += 1;
                return null;
              },
            },
          ],
        },
      },
    ];

    function ChatConsumer(): ReactNode {
      counts.chat += 1;
      const ctx = React.useContext(MeetingInternalContext)!;
      observedContextRefs.add(ctx);
      const chat = useChat();
      observed.chatCount = chat.messages.length;
      return null;
    }

    function RecordingConsumer(): ReactNode {
      counts.recording += 1;
      const { recording } = useRecording();
      observed.recordingStatus = recording.status;
      return null;
    }

    function LocalMediaConsumer(): ReactNode {
      counts.localMedia += 1;
      useLocalMedia();
      return null;
    }

    function MeetingConsumer(): ReactNode {
      counts.meeting += 1;
      useMeeting();
      return null;
    }

    function ParticipantsConsumer(): ReactNode {
      counts.participants += 1;
      useParticipants();
      return null;
    }

    function ActiveSpeakerConsumer(): ReactNode {
      counts.activeSpeaker += 1;
      observed.speaker = useActiveSpeaker();
      return null;
    }

    function ScoreConsumerA(): ReactNode {
      counts.scoreA += 1;
      observed.scoreA = useConsumerScore('cons-a');
      return null;
    }

    function ScoreConsumerB(): ReactNode {
      counts.scoreB += 1;
      observed.scoreB = useConsumerScore('cons-b');
      return null;
    }

    function PeerTileA(): ReactNode {
      counts.peerTileA += 1;
      const peer = useParticipant('peer-a');
      usePeerRemoteStreams('peer-a');
      observed.peerAName = peer?.displayName;
      return null;
    }

    function PeerTileB(): ReactNode {
      counts.peerTileB += 1;
      useParticipant('peer-b');
      observed.peerBStreams = usePeerRemoteStreams('peer-b');
      return null;
    }

    function RegistryConsumer(): ReactNode {
      counts.registry += 1;
      usePluginRegistry();
      return null;
    }

    const root = new HeadlessReactRoot();
    root.render(
      <MeetingProvider client={client} plugins={plugins}>
        <ChatConsumer />
        <RecordingConsumer />
        <LocalMediaConsumer />
        <MeetingConsumer />
        <ParticipantsConsumer />
        <ActiveSpeakerConsumer />
        <ScoreConsumerA />
        <ScoreConsumerB />
        <PeerTileA />
        <PeerTileB />
        <RegistryConsumer />
        <PluginSlot slotId="header.end" />
      </MeetingProvider>,
    );

    // Baseline: every component rendered exactly once on mount (recording slot hidden)
    expect(counts).toEqual({
      chat: 1,
      recording: 1,
      localMedia: 1,
      meeting: 1,
      participants: 1,
      activeSpeaker: 1,
      scoreA: 1,
      scoreB: 1,
      peerTileA: 1,
      peerTileB: 1,
      registry: 1,
      recordingSlot: 0,
    });
    expect(observedContextRefs.size).toBe(1);

    const startMs = performance.now();

    // Fire 50 rapid consumerScores updates (25 changing cons-a, 25 changing cons-b)
    for (let i = 1; i <= 50; i += 1) {
      const target = i % 2 === 1 ? 'cons-a' : 'cons-b';
      const nextScore = (i % 10) + 1;
      client.store.setState((prev) => ({
        ...prev,
        consumerScores: {
          ...prev.consumerScores,
          [target]: {
            consumerId: target,
            peerId: target === 'cons-a' ? 'peer-a' : 'peer-b',
            score: nextScore,
          },
        },
      }));
    }

    // ZERO re-renders in useParticipants during 50 consumerScores updates!
    expect(counts.participants).toBe(1);

    // Fire 20 activeSpeakerPeerId toggles
    for (let i = 0; i < 20; i += 1) {
      client.store.setState({
        activeSpeakerPeerId: i % 2 === 0 ? 'peer-a' : 'peer-b',
      });
    }

    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(100);

    // PROVE ZERO RE-RENDERS for unaffected slices!
    expect(counts.chat).toBe(1);
    expect(counts.recording).toBe(1);
    expect(counts.localMedia).toBe(1);
    expect(counts.meeting).toBe(1);
    expect(counts.peerTileA).toBe(1);
    expect(counts.peerTileB).toBe(1);
    expect(counts.registry).toBe(1);
    expect(counts.recordingSlot).toBe(0);

    // Provider context value stayed 100% referentially identical across all 70 updates
    expect(observedContextRefs.size).toBe(1);

    // Targeted hooks DID update accurately and ONLY for their own slice
    expect(counts.activeSpeaker).toBe(21); // 1 mount + 20 speaker changes
    expect(observed.speaker).toBe('peer-b');
    expect(counts.scoreA).toBe(26); // 1 mount + 25 cons-a score changes (0 on cons-b!)
    expect(counts.scoreB).toBe(26); // 1 mount + 25 cons-b score changes (0 on cons-a!)
    expect(observed.scoreA).toBe(10);
    expect(observed.scoreB).toBe(1);

    // Same-value score tick causes 0 re-renders even in ScoreConsumerA
    client.store.setState((prev) => ({
      ...prev,
      consumerScores: {
        ...prev.consumerScores,
        'cons-a': { consumerId: 'cons-a', peerId: 'peer-a', score: observed.scoreA! },
      },
    }));
    expect(counts.scoreA).toBe(26);

    // Now fire targeted slice updates and verify surgical isolation
    client.store.setState((prev) => ({
      ...prev,
      messages: [
        ...prev.messages,
        {
          messageId: 'm1',
          roomId: 'room-perf',
          senderPeerId: 'peer-a',
          senderParticipantId: 'user-peer-a',
          senderDisplayName: 'Dr. Ada',
          text: 'Hello',
          attachments: [],
          createdAt: Date.now(),
        },
      ],
    }));
    expect(counts.chat).toBe(2);
    expect(observed.chatCount).toBe(1);
    expect(counts.registry).toBe(2); // toolbar badge changed 0 -> 1
    expect(counts.recording).toBe(1);
    expect(counts.localMedia).toBe(1);
    expect(counts.meeting).toBe(1);

    // Toggle micMuted -> ONLY LocalMediaConsumer re-renders
    client.store.setState({ micMuted: false });
    expect(counts.localMedia).toBe(2);
    expect(counts.chat).toBe(2);
    expect(counts.recording).toBe(1);
    expect(counts.meeting).toBe(1);

    // Recording status -> RecordingConsumer & header.end PluginSlot update; Chat & LocalMedia untouched
    client.store.setState({ recording: { status: 'recording', recordingId: 'rec-1' } });
    expect(counts.recording).toBe(2);
    expect(observed.recordingStatus).toBe('recording');
    expect(counts.recordingSlot).toBe(1);
    expect(counts.chat).toBe(2);
    expect(counts.localMedia).toBe(2);

    // Update ONLY peer-a's displayName -> PeerTileA updates, PeerTileB has ZERO re-renders!
    const updatedPeerA: ParticipantSnapshot = { ...peerA, displayName: 'Dr. Ada Lovelace' };
    client.store.setState((prev) => ({
      ...prev,
      participants: { ...prev.participants, 'peer-a': updatedPeerA },
    }));
    expect(counts.peerTileA).toBe(2);
    expect(observed.peerAName).toBe('Dr. Ada Lovelace');
    expect(counts.peerTileB).toBe(1);

    // Update ONLY peer-b's remote stream -> PeerTileB updates, PeerTileA has ZERO re-renders!
    const updatedStreamB: RemoteTrackStream = { ...streamB, paused: true };
    client.store.setState((prev) => {
      const remoteStreams = { ...prev.remoteStreams, 'cons-b': updatedStreamB };
      return {
        ...prev,
        remoteStreams,
        remoteStreamsByPeer: syncPeerRemoteStreams(prev.remoteStreamsByPeer, remoteStreams),
      };
    });
    expect(counts.peerTileB).toBe(2);
    expect(observed.peerBStreams?.video?.paused).toBe(true);
    expect(counts.peerTileA).toBe(2);

    root.unmount();
    await client.destroy();
  });

  test('useMeetSelector reacts immediately when selector parameter (e.g. peerId prop) changes without a store tick', async () => {
    const client = new MeetClient({
      transport: new StubTransport(),
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });
    const peerA = makePeer('peer-a', 'Dr. Ada', 'doctor');
    const peerB = makePeer('peer-b', 'Patient Sam', 'patient');
    client.store.setState({
      participants: { 'peer-a': peerA, 'peer-b': peerB },
    });

    let seenName: string | undefined;
    let customSlice: { roomId: string | null; locked: boolean } | undefined;

    function DynamicPeerCard({ peerId }: { readonly peerId: string }): ReactNode {
      const peer = useParticipant(peerId);
      seenName = peer?.displayName;
      customSlice = useMeetSelector(
        (s) => ({ roomId: s.roomId, locked: s.locked }),
        shallowEqual,
      );
      return null;
    }

    const root = new HeadlessReactRoot();
    root.render(
      <MeetingProvider client={client}>
        <DynamicPeerCard peerId="peer-a" />
      </MeetingProvider>,
    );
    expect(seenName).toBe('Dr. Ada');
    expect(customSlice).toEqual({ roomId: null, locked: false });

    // Re-render with different peerId prop while store state is unchanged
    root.render(
      <MeetingProvider client={client}>
        <DynamicPeerCard peerId="peer-b" />
      </MeetingProvider>,
    );
    expect(seenName).toBe('Patient Sam');

    root.unmount();
    await client.destroy();
  });

  test('PluginSlot and PluginComponentRenderer keep third-party plugins reading ctx.state reactive ONLY to accessed keys (0 wasted re-renders on consumerScores)', async () => {
    const client = new MeetClient({
      transport: new StubTransport(),
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    const peerA = makePeer('peer-a', 'Dr. Ada', 'doctor');
    client.store.setState({
      roomId: 'room-plugin-proxy',
      connectionState: 'connected',
      me: peerA,
      participants: { 'peer-a': peerA },
      consumerScores: {
        'cons-a': { consumerId: 'cons-a', peerId: 'peer-a', score: 10 },
      },
    });

    let msgPluginRenders = 0;
    let observedMsgCount = -1;
    let hookOnlyPluginRenders = 0;

    function ThirdPartyChatCounter({ ctx }: PluginComponentProps): ReactNode {
      msgPluginRenders += 1;
      // Third-party plugin reads `ctx.state.messages` directly during render (without hooks)
      observedMsgCount = ctx.state.messages.length;
      return null;
    }

    function HookOnlyPanel({ ctx: _ctx }: PluginComponentProps): ReactNode {
      hookOnlyPluginRenders += 1;
      // Never reads `ctx.state`; uses fine-grained hook instead
      useRecording();
      return null;
    }

    const plugins: readonly MeetingPlugin[] = [
      {
        id: 'third-party-chat-badge',
        slots: {
          'header.end': [
            {
              id: 'chat-count',
              order: 1,
              component: ThirdPartyChatCounter,
            },
          ],
        },
      },
    ];

    const root = new HeadlessReactRoot();
    root.render(
      <MeetingProvider client={client} plugins={plugins}>
        <PluginSlot slotId="header.end" />
        <PluginComponentRenderer component={HookOnlyPanel} pluginId="hook-only" panelId="p1" />
      </MeetingProvider>,
    );

    expect(msgPluginRenders).toBe(1);
    expect(observedMsgCount).toBe(0);
    expect(hookOnlyPluginRenders).toBe(1);

    // 50 consumerScores ticks + 20 activeSpeaker toggles -> ZERO re-renders for BOTH plugins!
    for (let i = 1; i <= 50; i += 1) {
      client.store.setState((prev) => ({
        ...prev,
        consumerScores: {
          'cons-a': { consumerId: 'cons-a', peerId: 'peer-a', score: (i % 10) + 1 },
        },
      }));
    }
    for (let i = 0; i < 20; i += 1) {
      client.store.setState({ activeSpeakerPeerId: i % 2 === 0 ? 'peer-a' : null });
    }
    expect(msgPluginRenders).toBe(1);
    expect(hookOnlyPluginRenders).toBe(1);

    // New chat message arrives -> ThirdPartyChatCounter updates immediately; HookOnlyPanel stays at 1!
    client.store.setState((prev) => ({
      ...prev,
      messages: [
        ...prev.messages,
        {
          messageId: 'msg-1',
          roomId: 'room-plugin-proxy',
          senderPeerId: 'peer-a',
          senderParticipantId: 'user-peer-a',
          senderDisplayName: 'Dr. Ada',
          text: 'Hello from tracked Proxy!',
          attachments: [],
          createdAt: Date.now(),
        },
      ],
    }));
    expect(msgPluginRenders).toBe(2);
    expect(observedMsgCount).toBe(1);
    expect(hookOnlyPluginRenders).toBe(1);

    // Recording changes -> ONLY HookOnlyPanel updates; ThirdPartyChatCounter stays at 2!
    client.store.setState({ recording: { status: 'recording', recordingId: 'rec-99' } });
    expect(hookOnlyPluginRenders).toBe(2);
    expect(msgPluginRenders).toBe(2);

    root.unmount();
    await client.destroy();
  });

  test('50 rapid audioLevels ticks update ONLY useAudioLevel("peer-a") while causing 0 re-renders in useParticipants, useChat, useMeeting, useParticipant, and useAudioLevel("peer-b")', async () => {
    const client = new MeetClient({
      transport: new StubTransport(),
      heartbeatIntervalMs: 0,
      enableEncryption: false,
    });

    const peerA = makePeer('peer-a', 'Dr. Ada', 'doctor');
    const peerB = makePeer('peer-b', 'Patient Sam', 'patient');
    const streamA = makeRemoteStream('cons-a', 'peer-a');
    const streamB = makeRemoteStream('cons-b', 'peer-b');
    const initialRemoteStreams = { 'cons-a': streamA, 'cons-b': streamB };

    client.store.setState({
      roomId: 'room-audio-perf',
      sessionId: 'sess-audio-perf',
      connectionState: 'connected',
      me: peerA,
      participants: { 'peer-a': peerA, 'peer-b': peerB },
      remoteStreams: initialRemoteStreams,
      remoteStreamsByPeer: syncPeerRemoteStreams({}, initialRemoteStreams),
      activeSpeakerPeerId: 'peer-a',
      audioLevels: {},
    });

    const counts = {
      participants: 0,
      chat: 0,
      meeting: 0,
      participantA: 0,
      participantB: 0,
      activeSpeaker: 0,
      audioLevelA: 0,
      audioLevelB: 0,
    };

    const observed = {
      levelA: -1,
      levelB: -1,
    };

    function ParticipantsGrid(): ReactNode {
      counts.participants += 1;
      useParticipants();
      return null;
    }

    function ChatView(): ReactNode {
      counts.chat += 1;
      useChat();
      return null;
    }

    function MeetingHeader(): ReactNode {
      counts.meeting += 1;
      useMeeting();
      return null;
    }

    function ParticipantCardA(): ReactNode {
      counts.participantA += 1;
      useParticipant('peer-a');
      return null;
    }

    function ParticipantCardB(): ReactNode {
      counts.participantB += 1;
      useParticipant('peer-b');
      return null;
    }

    function ActiveSpeakerBadge(): ReactNode {
      counts.activeSpeaker += 1;
      useActiveSpeaker();
      return null;
    }

    function VoiceBarA(): ReactNode {
      counts.audioLevelA += 1;
      observed.levelA = useAudioLevel('peer-a');
      return null;
    }

    function VoiceBarB(): ReactNode {
      counts.audioLevelB += 1;
      observed.levelB = useAudioLevel('peer-b');
      return null;
    }

    const root = new HeadlessReactRoot();
    root.render(
      <MeetingProvider client={client}>
        <ParticipantsGrid />
        <ChatView />
        <MeetingHeader />
        <ParticipantCardA />
        <ParticipantCardB />
        <ActiveSpeakerBadge />
        <VoiceBarA />
        <VoiceBarB />
      </MeetingProvider>,
    );

    expect(counts).toEqual({
      participants: 1,
      chat: 1,
      meeting: 1,
      participantA: 1,
      participantB: 1,
      activeSpeaker: 1,
      audioLevelA: 1,
      audioLevelB: 1,
    });
    expect(observed).toEqual({ levelA: 0, levelB: 0 });

    // Fire 50 rapid audioLevels ticks updating ONLY peer-a
    for (let i = 1; i <= 50; i += 1) {
      const nextLevel = Number((i / 50).toFixed(2));
      client.store.setState((prev) => ({
        ...prev,
        audioLevels: { 'peer-a': nextLevel },
      }));
    }

    // ONLY VoiceBarA re-rendered (1 mount + 50 updates); EVERY other hook had ZERO re-renders!
    expect(counts.audioLevelA).toBe(51);
    expect(observed.levelA).toBe(1);
    expect(counts.audioLevelB).toBe(1);
    expect(observed.levelB).toBe(0);
    expect(counts.participants).toBe(1);
    expect(counts.chat).toBe(1);
    expect(counts.meeting).toBe(1);
    expect(counts.participantA).toBe(1);
    expect(counts.participantB).toBe(1);
    expect(counts.activeSpeaker).toBe(1);

    // Repeated same-value audioLevels tick causes 0 re-renders even in VoiceBarA
    client.store.setState((prev) => ({
      ...prev,
      audioLevels: { 'peer-a': 1 },
    }));
    expect(counts.audioLevelA).toBe(51);

    // Silence clears peer-a back to 0 without affecting any other hook
    client.store.setState((prev) => ({
      ...prev,
      audioLevels: {},
    }));
    expect(counts.audioLevelA).toBe(52);
    expect(observed.levelA).toBe(0);
    expect(counts.audioLevelB).toBe(1);
    expect(counts.participants).toBe(1);

    root.unmount();
    await client.destroy();
  });

  test('typingPeers & networkQuality updates are strictly selector-isolated (ZERO re-renders on useParticipants, video tiles, and unrelated hooks) and commands expose setLowDataMode/setPreferredVideoPeer/sendTyping', async () => {
    const sentRequests: Array<{ action: ClientAction; data: unknown }> = [];
    class RecordingTransport implements SignalingTransport {
      state: SignalingConnectionState = 'connected';
      async connect(): Promise<void> {}
      async request<T = unknown>(action: ClientAction, data: unknown = {}): Promise<T> {
        sentRequests.push({ action, data });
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

    const client = new MeetClient({
      transport: new RecordingTransport(),
      heartbeatIntervalMs: 0,
      networkAdaptationPollIntervalMs: 0,
      enableEncryption: false,
    });

    const peerA = makePeer('peer-a', 'Dr. Ada', 'doctor');
    const peerB = makePeer('peer-b', 'Patient Sam', 'patient');
    const streamA = makeRemoteStream('cons-a', 'peer-a');
    const initialRemoteStreams = { 'cons-a': streamA };

    client.store.setState({
      roomId: 'room-iso',
      sessionId: 'sess-iso',
      connectionState: 'connected',
      me: peerA,
      participants: { 'peer-a': peerA, 'peer-b': peerB },
      remoteStreams: initialRemoteStreams,
      remoteStreamsByPeer: syncPeerRemoteStreams({}, initialRemoteStreams),
    });

    const counts = {
      participants: 0,
      tileA: 0,
      chat: 0,
      networkQuality: 0,
      meeting: 0,
      localMedia: 0,
      recording: 0,
      activeSpeaker: 0,
    };

    const captured: {
      typingPeers: readonly ChatTypingPeer[];
      networkLevel: string;
      lowData: boolean;
      sendTyping: ((isTyping: boolean) => Promise<void>) | null;
      commands: MeetingCommands | null;
    } = {
      typingPeers: [],
      networkLevel: 'good',
      lowData: false,
      sendTyping: null,
      commands: null,
    };

    function ParticipantsView(): ReactNode {
      counts.participants += 1;
      useParticipants();
      return null;
    }

    function TileA(): ReactNode {
      counts.tileA += 1;
      useParticipant('peer-a');
      usePeerRemoteStreams('peer-a');
      return null;
    }

    function ChatPanel(): ReactNode {
      counts.chat += 1;
      const chat = useChat();
      captured.typingPeers = chat.typingPeers;
      captured.sendTyping = chat.sendTyping;
      return null;
    }

    function NetworkBadge(): ReactNode {
      counts.networkQuality += 1;
      const nq = useNetworkQuality();
      captured.networkLevel = nq.level;
      captured.lowData = nq.lowDataMode;
      return null;
    }

    function Header(): ReactNode {
      counts.meeting += 1;
      useMeeting();
      const pluginCtx = usePluginContext();
      captured.commands = pluginCtx.commands;
      return null;
    }

    function Controls(): ReactNode {
      counts.localMedia += 1;
      useLocalMedia();
      return null;
    }

    function RecBadge(): ReactNode {
      counts.recording += 1;
      useRecording();
      return null;
    }

    function SpeakerBadge(): ReactNode {
      counts.activeSpeaker += 1;
      useActiveSpeaker();
      return null;
    }

    const root = new HeadlessReactRoot();
    root.render(
      <MeetingProvider client={client}>
        <ParticipantsView />
        <TileA />
        <ChatPanel />
        <NetworkBadge />
        <Header />
        <Controls />
        <RecBadge />
        <SpeakerBadge />
      </MeetingProvider>,
    );

    expect(counts).toEqual({
      participants: 1,
      tileA: 1,
      chat: 1,
      networkQuality: 1,
      meeting: 1,
      localMedia: 1,
      recording: 1,
      activeSpeaker: 1,
    });
    expect(captured.typingPeers).toEqual([]);
    expect(captured.networkLevel).toBe('good');
    expect(captured.lowData).toBe(false);

    // 1. Rapid typingPeers updates -> ONLY useChat re-renders (0 re-renders on useParticipants, TileA, NetworkBadge, etc.!)
    for (let i = 1; i <= 15; i += 1) {
      client.store.setState({
        typingPeers: {
          'peer-b': { peerId: 'peer-b', displayName: 'Patient Sam', updatedAt: 1700000000000 + i },
        },
      });
    }
    expect(counts.chat).toBe(16);
    expect(captured.typingPeers).toEqual([{ peerId: 'peer-b', displayName: 'Patient Sam' }]);
    expect(counts.participants).toBe(1);
    expect(counts.tileA).toBe(1);
    expect(counts.networkQuality).toBe(1);
    expect(counts.meeting).toBe(1);
    expect(counts.localMedia).toBe(1);
    expect(counts.recording).toBe(1);
    expect(counts.activeSpeaker).toBe(1);

    // Clear typingPeers -> ONLY useChat re-renders
    client.store.setState({ typingPeers: {} });
    expect(counts.chat).toBe(17);
    expect(captured.typingPeers).toEqual([]);
    expect(counts.participants).toBe(1);
    expect(counts.tileA).toBe(1);
    expect(counts.networkQuality).toBe(1);

    // 2. Rapid networkQuality updates -> ONLY useNetworkQuality re-renders (0 re-renders on useParticipants, useChat, TileA, etc.!)
    for (let i = 1; i <= 20; i += 1) {
      client.store.setState({
        networkQuality: {
          level: i % 2 === 0 ? 'poor' : 'constrained',
          uplinkScore: i % 2 === 0 ? 2 : 5,
          downlinkScore: 6,
          rttMs: 250 + i * 20,
          packetLossPct: i % 2 === 0 ? 12 : 5,
          availableOutgoingBitrateKbps: i % 2 === 0 ? 180 : 480,
          activeSimulcastLayers: i % 2 === 0 ? 1 : 2,
          lowDataMode: false,
          updatedAt: Date.now() + i,
        },
      });
    }
    expect(counts.networkQuality).toBe(21);
    expect(captured.networkLevel).toBe('poor');
    expect(counts.participants).toBe(1);
    expect(counts.tileA).toBe(1);
    expect(counts.chat).toBe(17);
    expect(counts.meeting).toBe(1);
    expect(counts.localMedia).toBe(1);
    expect(counts.recording).toBe(1);
    expect(counts.activeSpeaker).toBe(1);

    // 3. Commands expose setLowDataMode, setPreferredVideoPeer, and sendTyping
    expect(captured.commands).not.toBeNull();
    expect(typeof captured.commands!.setLowDataMode).toBe('function');
    expect(typeof captured.commands!.setPreferredVideoPeer).toBe('function');
    expect(typeof captured.commands!.sendTyping).toBe('function');
    expect(captured.sendTyping).toBe(captured.commands!.sendTyping);

    await captured.commands!.setLowDataMode(true);
    expect(captured.lowData).toBe(true);
    expect(counts.networkQuality).toBe(22);
    expect(counts.participants).toBe(1);

    await captured.commands!.setPreferredVideoPeer('peer-b');
    await captured.sendTyping!(true);
    expect(sentRequests.some((r) => r.action === 'chat.typing')).toBe(true);

    root.unmount();
    await client.destroy();
  });
});
