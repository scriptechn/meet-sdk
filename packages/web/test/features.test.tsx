import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as React from 'react';
import { Fragment, isValidElement, type Context, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MeetClient,
  type MediaStreamLike,
  type MediaTrackLike,
  type MeetClientState,
  type SignalingConnectionState,
  type SignalingTransport,
} from '@scriptechn/meet-client-core';
import { ALL_PERMISSIONS, type ClientAction, type ParticipantSnapshot } from '@scriptechn/meet-protocol';
import {
  MeetingProvider,
  MeetingScreen,
  RNNOISE_WORKLET_PROCESSOR_NAME,
  VideoTile,
  VoiceLevelBars,
  createParticipantsPlugin,
  createRnnoiseAudioProcessor,
  createWebMediaAdapter,
  defaultMeetLabels,
  resolveSpotlightKey,
  resolveStageLayout,
  type WebAudioProcessorHandle,
  type WebNavigatorLike,
} from '../src/index.js';
import { DeviceMenu } from '../src/components/DeviceMenu.js';
import { PreJoinScreen } from '../src/components/PreJoinScreen.js';

// --- Test Helpers ---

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

function makePeer(peerId: string, displayName: string): ParticipantSnapshot {
  return {
    peerId,
    displayName,
    participantId: `user-${peerId}`,
    permissions: [...ALL_PERMISSIONS],
    joinedAt: 1700000000000,
  };
}

function makeTrack(
  id: string,
  kind: 'audio' | 'video',
  opts?: {
    onApplyConstraints?: (c?: MediaTrackConstraints) => void | Promise<void>;
    onStop?: () => void;
    deviceId?: string;
  },
): MediaTrackLike & {
  applyConstraints?: (c?: MediaTrackConstraints) => Promise<void>;
  getSettings?: () => MediaTrackSettings;
  addEventListener?: (type: string, fn: () => void) => void;
  removeEventListener?: (type: string, fn: () => void) => void;
  stopped: boolean;
} {
  const listeners = new Map<string, Set<() => void>>();
  const track = {
    id,
    kind,
    enabled: true,
    stopped: false,
    stop() {
      track.stopped = true;
      opts?.onStop?.();
    },
    ...(opts?.onApplyConstraints
      ? {
          async applyConstraints(constraints?: MediaTrackConstraints) {
            await opts.onApplyConstraints!(constraints);
          },
        }
      : {}),
    getSettings() {
      return opts?.deviceId ? ({ deviceId: opts.deviceId } as MediaTrackSettings) : ({} as MediaTrackSettings);
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
  };
  return track;
}

function makeStream(id: string, tracks: MediaTrackLike[]): MediaStreamLike {
  return {
    id,
    getTracks: () => [...tracks],
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
  };
}

function createClient(patch: Partial<MeetClientState> & Record<string, unknown> = {}): MeetClient {
  const client = new MeetClient({
    transport: new StubTransport(),
    heartbeatIntervalMs: 0,
    enableEncryption: false,
  });
  client.store.setState((prev) => ({ ...prev, ...patch }) as MeetClientState);
  return client;
}

// --- Minimal Headless React 19 Hook Harness (for true re-render isolation testing) ---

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
  lastElement?: ReactNode;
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

function unwrapMemo(type: unknown): ((props: Record<string, unknown>) => ReactNode) | null {
  if (typeof type === 'function') return type as (props: Record<string, unknown>) => ReactNode;
  if (type && typeof type === 'object' && 'type' in type && typeof (type as { type: unknown }).type === 'function') {
    return (type as { type: (props: Record<string, unknown>) => ReactNode }).type;
  }
  return null;
}

class HeadlessReactRoot {
  private rootFiber: FiberNode | null = null;
  private activeFiber: FiberNode | null = null;
  private hookIndex = 0;
  private readonly contextStacks = new Map<Context<any>, unknown[]>();
  private readonly pendingEffects: Array<{
    fiber: FiberNode;
    hook: Extract<HookRecord, { kind: 'effect' }>;
  }> = [];

  private getInternals(): { H: unknown } {
    const internals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    if (!internals) throw new Error('React 19 internals unavailable');
    return internals;
  }

  private createDispatcher() {
    const self = this;
    const requireFiber = (): FiberNode => {
      if (!self.activeFiber) throw new Error('Hook invoked outside headless render');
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
        if (stack && stack.length > 0) return stack[stack.length - 1] as T;
        return (ctx as unknown as { _currentValue: T })._currentValue;
      },
      useContext<T>(ctx: Context<T>): T {
        return this.readContext(ctx);
      },
      useRef<T>(initialValue: T): { current: T } {
        return nextHook(() => ({ kind: 'ref', ref: { current: initialValue } })).ref as { current: T };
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
            typeof action === 'function' ? (action as (prev: T) => T)(hook.value as T) : action;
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
        return [
          hook.value as S,
          (action: A) => {
            if (fiber.unmounted) return;
            const next = hook.reducer(hook.value, action);
            if (!Object.is(hook.value, next)) {
              hook.value = next;
              self.rerenderFiber(fiber);
            }
          },
        ];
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
          hook.unsubscribe = subscribe(() => {
            if (fiber.unmounted) return;
            const nextSnap = hook.getSnapshot();
            if (!Object.is(hook.snapshot, nextSnap)) {
              hook.snapshot = nextSnap;
              self.rerenderFiber(fiber);
            }
          });
          return currentSnapshot;
        }
        const hook = fiber.hooks[idx] as Extract<HookRecord, { kind: 'syncExternalStore' }>;
        hook.getSnapshot = getSnapshot;
        hook.snapshot = currentSnapshot;
        return currentSnapshot;
      },
    };
  }

  private pushContext(ctx: Context<any>, value: unknown) {
    let stack = this.contextStacks.get(ctx);
    if (!stack) {
      stack = [];
      this.contextStacks.set(ctx, stack);
    }
    stack.push(value);
  }

  private popContext(ctx: Context<any>) {
    this.contextStacks.get(ctx)?.pop();
  }

  private mountNode(node: ReactNode, parent: FiberNode | null): FiberNode | null {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return null;
    if (Array.isArray(node)) {
      const container: FiberNode = {
        type: Fragment,
        props: {},
        hooks: [],
        contextSubscriptions: new Set(),
        children: [],
        parent,
        unmounted: false,
      };
      for (const child of node) {
        const mounted = this.mountNode(child, container);
        if (mounted) container.children.push(mounted);
      }
      return container;
    }
    if (!isValidElement(node)) return null;

    const el = node as ReactElement<Record<string, unknown>>;
    const fiber: FiberNode = {
      type: el.type,
      props: el.props,
      hooks: [],
      contextSubscriptions: new Set(),
      children: [],
      parent,
      unmounted: false,
    };

    const providerCtx = isContextProviderElement(el.type);
    if (providerCtx) {
      fiber.providerContext = providerCtx;
      fiber.providerValue = el.props.value;
      this.pushContext(providerCtx, el.props.value);
      try {
        const child = this.mountNode(el.props.children as ReactNode, fiber);
        if (child) fiber.children.push(child);
      } finally {
        this.popContext(providerCtx);
      }
      return fiber;
    }

    if (el.type === Fragment || typeof el.type === 'string') {
      const child = this.mountNode(el.props.children as ReactNode, fiber);
      if (child) fiber.children.push(child);
      return fiber;
    }

    const renderFn = unwrapMemo(el.type);
    if (renderFn) {
      const rendered = this.invokeComponent(fiber, renderFn);
      fiber.lastElement = rendered;
      const child = this.mountNode(rendered, fiber);
      if (child) fiber.children.push(child);
      return fiber;
    }

    return fiber;
  }

  private invokeComponent(
    fiber: FiberNode,
    fn: (props: Record<string, unknown>) => ReactNode,
  ): ReactNode {
    const internals = this.getInternals();
    const prevDispatcher = internals.H;
    const prevFiber = this.activeFiber;
    const prevHookIndex = this.hookIndex;

    internals.H = this.createDispatcher();
    this.activeFiber = fiber;
    this.hookIndex = 0;

    try {
      return fn(fiber.props);
    } finally {
      internals.H = prevDispatcher;
      this.activeFiber = prevFiber;
      this.hookIndex = prevHookIndex;
    }
  }

  private rerenderFiber(fiber: FiberNode): void {
    const ancestors: FiberNode[] = [];
    let cursor = fiber.parent;
    while (cursor) {
      ancestors.push(cursor);
      cursor = cursor.parent;
    }
    ancestors.reverse();
    for (const anc of ancestors) {
      if (anc.providerContext) this.pushContext(anc.providerContext, anc.providerValue);
    }
    try {
      const renderFn = unwrapMemo(fiber.type);
      if (renderFn) {
        fiber.lastElement = this.invokeComponent(fiber, renderFn);
      }
    } finally {
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const anc = ancestors[i]!;
        if (anc.providerContext) this.popContext(anc.providerContext);
      }
    }
    this.flushEffects();
  }

  private flushEffects() {
    while (this.pendingEffects.length > 0) {
      const { fiber, hook } = this.pendingEffects.shift()!;
      if (fiber.unmounted || !hook.dirty) continue;
      hook.dirty = false;
      hook.cleanup?.();
      hook.cleanup = hook.create() ?? undefined;
    }
  }

  render(element: ReactElement): void {
    if (this.rootFiber) this.unmount();
    this.rootFiber = this.mountNode(element, null);
    this.flushEffects();
  }

  unmount(): void {
    const walk = (fiber: FiberNode | null) => {
      if (!fiber) return;
      for (const child of fiber.children) walk(child);
      fiber.unmounted = true;
      for (const hook of fiber.hooks) {
        if (hook.kind === 'syncExternalStore') hook.unsubscribe?.();
        if (hook.kind === 'effect') hook.cleanup?.();
      }
    };
    walk(this.rootFiber);
    this.rootFiber = null;
  }
}

// --- 1. Stage Layout Modes & Pinning ---

describe('Stage layout modes & tile pinning', () => {
  const tile = (
    key: string,
    isLocal: boolean,
    opts?: { isScreenShare?: boolean; isActiveSpeaker?: boolean },
  ) => ({
    key,
    isLocal,
    isScreenShare: opts?.isScreenShare ?? false,
    isActiveSpeaker: opts?.isActiveSpeaker ?? false,
  });

  test('resolveStageLayout handles auto, gallery (1:1 forces grid), and speaker modes', () => {
    const solo = [tile('p0:local', true)];
    const duo = [tile('p0:local', true), tile('p1:video', false)];
    const trio = [tile('p0:local', true), tile('p1:video', false), tile('p2:video', false)];
    const withScreen = [tile('p0:local', true), tile('p1:screen', false, { isScreenShare: true })];

    // 'auto' mode (default)
    expect(resolveStageLayout([], 'auto')).toBe('empty');
    expect(resolveStageLayout(solo, 'auto')).toBe('solo');
    expect(resolveStageLayout(duo, 'auto')).toBe('duo');
    expect(resolveStageLayout(trio, 'auto')).toBe('grid');
    expect(resolveStageLayout(withScreen, 'auto')).toBe('spotlight');
    // Pinning in 'auto' mode promotes to spotlight
    expect(resolveStageLayout(duo, { mode: 'auto', pinnedKey: 'p1:video' })).toBe('spotlight');
    expect(resolveStageLayout(trio, { mode: 'auto', pinnedKey: 'p2:video' })).toBe('spotlight');
    // Stale pinnedKey (peer left) cleanly falls back to auto arrangement
    expect(resolveStageLayout(duo, { mode: 'auto', pinnedKey: 'gone:video' })).toBe('duo');

    // 'gallery' mode forces equal-sized grid tiles even for 1:1 calls
    expect(resolveStageLayout([], 'gallery')).toBe('empty');
    expect(resolveStageLayout(solo, 'gallery')).toBe('grid');
    expect(resolveStageLayout(duo, 'gallery')).toBe('grid');
    expect(resolveStageLayout(trio, 'gallery')).toBe('grid');
    expect(resolveStageLayout(withScreen, 'gallery')).toBe('grid');

    // 'speaker' mode uses spotlight for 2+ tiles, solo for 1 tile
    expect(resolveStageLayout([], 'speaker')).toBe('empty');
    expect(resolveStageLayout(solo, 'speaker')).toBe('solo');
    expect(resolveStageLayout(duo, 'speaker')).toBe('spotlight');
    expect(resolveStageLayout(trio, 'speaker')).toBe('spotlight');
  });

  test('resolveSpotlightKey prioritizes pinned tile > screen share > active speaker > remembered speaker > first remote', () => {
    const tiles = [
      tile('p0:local', true),
      tile('p1:video', false, { isActiveSpeaker: true }),
      tile('p2:video', false),
      tile('p2:screen', false, { isScreenShare: true }),
    ];

    // 1. Pinned always wins
    expect(resolveSpotlightKey(tiles, 'p2:video')).toBe('p2:video');
    // 2. Screen share wins when nothing pinned
    expect(resolveSpotlightKey(tiles, null)).toBe('p2:screen');
    // 3. Active speaker wins when no pin and no screen share
    const noScreen = tiles.filter((t) => !t.isScreenShare);
    expect(resolveSpotlightKey(noScreen, null)).toBe('p1:video');
    // 4. Remembered speaker holds hero steady during brief silence
    const quiet = noScreen.map((t) => ({ ...t, isActiveSpeaker: false }));
    expect(resolveSpotlightKey(quiet, null, 'p2:video')).toBe('p2:video');
    // 5. Falls back to first remote participant when nobody is speaking
    expect(resolveSpotlightKey(quiet, null, null)).toBe('p1:video');
  });

  test('MeetingScreen renders layout switcher, pin controls, gallery/speaker modes, and keeps duo speaking ring visible in CSS', async () => {
    const p0 = makePeer('p0', 'Alice');
    const p1 = makePeer('p1', 'Bob');
    const client = createClient({
      connectionState: 'connected',
      me: p0,
      participants: { p0, p1 },
      activeSpeakerPeerId: 'p1',
    });

    const galleryHtml = renderToStaticMarkup(
      <MeetingScreen client={client} title="Sync" initialLayoutMode="gallery" />,
    );
    expect(galleryHtml).toContain('data-stage-layout="grid"');
    expect(galleryHtml).toContain('data-stage-layout-mode="gallery"');
    expect(galleryHtml).toContain('data-layout-switcher="true"');
    expect(galleryHtml).toContain('data-layout-mode="auto"');
    expect(galleryHtml).toContain('data-layout-mode="gallery"');
    expect(galleryHtml).toContain('data-layout-mode="speaker"');
    expect(galleryHtml).toContain('data-control="pin-tile"');

    const speakerHtml = renderToStaticMarkup(
      <MeetingScreen client={client} title="Sync" initialLayoutMode="speaker" />,
    );
    expect(speakerHtml).toContain('data-stage-layout="spotlight"');
    expect(speakerHtml).toContain('meet-tile--spotlight');
    expect(speakerHtml).toContain('meet-tile--speaking');

    // Duo (1:1) speaking ring must NOT be hidden on full-bleed tiles in styles.css
    const css = readFileSync(join(import.meta.dir, '../src/styles.css'), 'utf8');
    expect(css).not.toMatch(/\.meet-tile--bleed::after\s*\{\s*display:\s*none;/);

    await client.destroy();
  });
});

// --- 2. Web AI Noise Suppression & WebMediaAdapter ---

describe('Web AI Noise Suppression & createWebMediaAdapter', () => {
  test('falls back cleanly to track.applyConstraints when AudioWorklet is unavailable and toggles noise suppression without crashing', async () => {
    const appliedConstraints: Array<MediaTrackConstraints | undefined> = [];
    const audioTrack = makeTrack('mic-raw-1', 'audio', {
      onApplyConstraints: (c) => {
        appliedConstraints.push(c);
      },
    });
    const rawStream = makeStream('raw-mic-stream', [audioTrack]);

    const fakeNav: WebNavigatorLike = {
      mediaDevices: {
        async getUserMedia() {
          return rawStream as unknown as MediaStream;
        },
      },
    };

    // Default initialNoiseSuppression is true
    const adapter = createWebMediaAdapter({ navigator: fakeNav });
    const stream = await adapter.getUserMedia({ audio: true });
    expect(stream).toBe(rawStream);
    expect(appliedConstraints).toEqual([{ noiseSuppression: true }]);

    // Toggle OFF and ON cleanly
    await adapter.setNoiseSuppression!(false);
    await adapter.setNoiseSuppression!(true);
    expect(appliedConstraints).toEqual([
      { noiseSuppression: true },
      { noiseSuppression: false },
      { noiseSuppression: true },
    ]);

    // Also ensure createRnnoiseAudioProcessor degrades safely when track has no applyConstraints
    const minimalTrack = makeTrack('mic-minimal', 'audio');
    const minimalStream = makeStream('minimal-stream', [minimalTrack]);
    const handle = await createRnnoiseAudioProcessor(minimalStream, { enabled: true });
    expect(handle.workletActive).toBe(false);
    expect(handle.stream).toBe(minimalStream);
    await handle.setEnabled(false);
    await handle.destroy();
  });

  test('supports custom audioProcessor hook on WebMediaAdapterOptions, merges video tracks, and destroys stale processor on re-capture', async () => {
    const events: string[] = [];
    let processorCount = 0;

    const audio1 = makeTrack('raw-a1', 'audio');
    const video1 = makeTrack('raw-v1', 'video');
    const audio2 = makeTrack('raw-a2', 'audio');

    let captureIdx = 0;
    const fakeNav: WebNavigatorLike = {
      mediaDevices: {
        async getUserMedia() {
          captureIdx += 1;
          return (
            captureIdx === 1
              ? makeStream('raw-1', [audio1, video1])
              : makeStream('raw-2', [audio2])
          ) as unknown as MediaStream;
        },
      },
    };

    const adapter = createWebMediaAdapter({
      navigator: fakeNav,
      initialNoiseSuppression: false,
      audioProcessor: (_rawStream, { enabled }): WebAudioProcessorHandle => {
        const id = ++processorCount;
        events.push(`create:${id}:${enabled}`);
        const processedAudio = makeTrack(`proc-a${id}`, 'audio');
        return {
          stream: makeStream(`proc-stream-${id}`, [processedAudio]),
          workletActive: true,
          setEnabled(next) {
            events.push(`toggle:${id}:${next}`);
          },
          destroy() {
            events.push(`destroy:${id}`);
          },
        };
      },
    });

    const first = await adapter.getUserMedia({ audio: true, video: true });
    expect(first.getAudioTracks().map((t) => t.id)).toEqual(['proc-a1']);
    expect(first.getVideoTracks().map((t) => t.id)).toEqual(['raw-v1']);

    await adapter.setNoiseSuppression!(true);
    // Second audio capture tears down first processor cleanly
    const second = await adapter.getUserMedia({ audio: true });
    expect(second.getAudioTracks().map((t) => t.id)).toEqual(['proc-a2']);

    expect(events).toEqual([
      'create:1:false',
      'toggle:1:true',
      'destroy:1',
      'create:2:true',
    ]);
  });

  test('runs full AudioWorklet RNNoise pipeline when WebAudio globals exist, posts instant bypass toggle, and cleans up on track.stop()', async () => {
    const g = globalThis as Record<string, unknown>;
    const origAudioContext = g.AudioContext;
    const origAudioWorkletNode = g.AudioWorkletNode;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    const postedMessages: unknown[] = [];
    const appliedConstraints: Array<MediaTrackConstraints | undefined> = [];
    const addedModules: string[] = [];
    let revokedUrls: string[] = [];
    let closedContext = false;

    const processedTrack = makeTrack('processed-mic', 'audio');
    const rawTrack = makeTrack('physical-mic', 'audio', {
      deviceId: 'usb-mic-42',
      onApplyConstraints: (c) => {
        appliedConstraints.push(c);
      },
    });

    class FakeAudioWorkletNode {
      readonly port = {
        postMessage: (msg: unknown) => {
          postedMessages.push(msg);
        },
      };
      readonly processorName: string;
      readonly options: unknown;
      connectedTo: unknown = null;
      disconnected = false;
      constructor(_ctx: unknown, name: string, options: unknown) {
        this.processorName = name;
        this.options = options;
      }
      connect(dest: unknown) {
        this.connectedTo = dest;
      }
      disconnect() {
        this.disconnected = true;
      }
    }

    class FakeAudioContext {
      state = 'running';
      readonly sampleRate: number;
      readonly audioWorklet = {
        addModule: async (url: string) => {
          addedModules.push(url);
        },
      };
      constructor(opts?: AudioContextOptions) {
        this.sampleRate = opts?.sampleRate ?? 48000;
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createMediaStreamDestination() {
        return { stream: makeStream('dest-stream', [processedTrack]) };
      }
      async resume() {}
      async close() {
        closedContext = true;
        this.state = 'closed';
      }
    }

    g.AudioContext = FakeAudioContext;
    g.AudioWorkletNode = FakeAudioWorkletNode;
    URL.createObjectURL = () => 'blob:rnnoise-worklet-test';
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    try {
      const rawStream = makeStream('raw-stream', [rawTrack]);
      const fakeWasm = new Uint8Array([0, 97, 115, 109]);
      const handle = await createRnnoiseAudioProcessor(rawStream, {
        enabled: true,
        loadWasmBytes: async () => fakeWasm,
      });

      expect(handle.workletActive).toBe(true);
      expect(addedModules).toEqual(['blob:rnnoise-worklet-test']);
      expect(revokedUrls).toEqual(['blob:rnnoise-worklet-test']);
      expect(postedMessages[0]).toMatchObject({ type: 'init' });
      // When AI NS is ON, browser noiseSuppression is turned OFF so Chrome DSP doesn't double-process speech
      expect(appliedConstraints[0]).toEqual({
        echoCancellation: true,
        autoGainControl: true,
        noiseSuppression: false,
      });

      // Physical deviceId is preserved on the processed track
      expect(
        (handle.stream.getAudioTracks()[0] as unknown as MediaStreamTrack).getSettings().deviceId,
      ).toBe('usb-mic-42');

      // Instant bypass toggle OFF -> posts set-enabled:false & restores browser noiseSuppression:true
      await handle.setEnabled(false);
      expect(postedMessages[1]).toEqual({ type: 'set-enabled', enabled: false });
      expect(appliedConstraints[1]).toEqual({
        echoCancellation: true,
        autoGainControl: true,
        noiseSuppression: true,
      });

      // Stopping the processed output track cleanly stops the raw mic track & closes AudioContext
      handle.stream.getAudioTracks()[0]!.stop();
      expect(rawTrack.stopped).toBe(true);
      expect(closedContext).toBe(true);
      expect(postedMessages[postedMessages.length - 1]).toEqual({ type: 'destroy' });
      expect(RNNOISE_WORKLET_PROCESSOR_NAME).toBe('meet-rnnoise-processor');
    } finally {
      g.AudioContext = origAudioContext;
      g.AudioWorkletNode = origAudioWorkletNode;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  test('PreJoinScreen and DeviceMenu render white-labelled noise suppression controls', async () => {
    const client = createClient({ connectionState: 'prejoin' });

    const prejoinHtml = renderToStaticMarkup(
      <MeetingProvider client={client}>
        <PreJoinScreen
          title="Daily Standup"
          choices={{
            audio: true,
            video: true,
            noiseSuppression: true,
            microphoneId: '',
            cameraId: '',
            speakerId: '',
          }}
          onChoicesChange={() => {}}
          previewEnabled={false}
          shortcutsEnabled={false}
          joining={false}
          errors={[]}
          onJoin={() => {}}
        />
      </MeetingProvider>,
    );
    expect(prejoinHtml).toContain('data-control="prejoin-noise-suppression"');
    expect(prejoinHtml).toContain(defaultMeetLabels.noiseSuppression);
    expect(prejoinHtml).toContain('class="meet-meter"');

    const deviceMenuHtml = renderToStaticMarkup(
      <DeviceMenu
        kind="audio"
        selected={{ microphone: '', camera: '', speaker: '' }}
        onSelect={() => {}}
        noiseSuppressionEnabled={true}
        onToggleNoiseSuppression={() => {}}
      />,
    );
    expect(deviceMenuHtml).toContain('data-control="noise-suppression"');
    expect(deviceMenuHtml).toContain('aria-checked="true"');
    expect(deviceMenuHtml).toContain(defaultMeetLabels.noiseSuppressionHint);

    await client.destroy();
  });
});

// --- 3. VoiceLevelBars Rendering & Zero Re-Render Isolation ---

describe('VoiceLevelBars & VideoTile re-render isolation', () => {
  test('renders 3-bar volume equalizer inside VideoTile and participants-plugin and omits when muted', async () => {
    const p0 = makePeer('peer-a', 'Alice');
    const p1 = makePeer('peer-b', 'Bob');
    const client = createClient({
      connectionState: 'connected',
      me: p0,
      participants: { [p0.peerId]: p0, [p1.peerId]: p1 },
      micMuted: false,
      activeSpeakerPeerId: 'peer-a',
      audioLevels: { 'peer-a': 0.75, 'peer-b': 0 },
    });

    const activeHtml = renderToStaticMarkup(
      <MeetingProvider client={client}>
        <VideoTile peerId="peer-a" displayName="Alice" micMuted={false} isActiveSpeaker />
      </MeetingProvider>,
    );
    expect(activeHtml).toContain('data-voice-bars="peer-a"');
    expect(activeHtml).toContain('data-voice-active="true"');
    expect(activeHtml).toContain('data-voice-level="0.75"');
    expect(activeHtml).toContain('meet-voice-bars--active');

    const mutedHtml = renderToStaticMarkup(
      <MeetingProvider client={client}>
        <VideoTile peerId="peer-a" displayName="Alice" micMuted={true} />
      </MeetingProvider>,
    );
    expect(mutedHtml).not.toContain('data-voice-bars="peer-a"');

    // Participants panel also renders VoiceLevelBars next to unmuted participants
    const participantsPlugin = createParticipantsPlugin();
    const Panel = participantsPlugin.panels![0]!.component;
    const panelHtml = renderToStaticMarkup(
      <MeetingProvider client={client} plugins={[participantsPlugin]}>
        <Panel
          ctx={{
            state: client.getSnapshot(),
            metadata: {},
            commands: {} as any,
            events: { on: client.on.bind(client) },
            messages: {
              send: client.sendPluginMessage.bind(client),
              on: client.onPluginMessage.bind(client),
            },
          }}
          pluginId={participantsPlugin.id}
          panelId="participants"
        />
      </MeetingProvider>,
    );
    expect(panelHtml).toContain('data-voice-bars="peer-a"');
    expect(panelHtml).toContain('data-voice-active="true"');

    await client.destroy();
  });

  test('30 rapid audioLevels ticks re-render ONLY VoiceLevelBars for that peer with ZERO VideoTile or sibling re-renders', async () => {
    const p0 = makePeer('peer-a', 'Alice');
    const p1 = makePeer('peer-b', 'Bob');
    const client = createClient({
      connectionState: 'connected',
      me: p0,
      participants: { [p0.peerId]: p0, [p1.peerId]: p1 },
      audioLevels: { 'peer-a': 0, 'peer-b': 0 },
    });

    let tileRenderCount = 0;
    let videoElementRenderCount = 0;
    let barsARenderCount = 0;
    let barsBRenderCount = 0;

    function TrackedVideoTile(): ReactNode {
      tileRenderCount += 1;
      videoElementRenderCount += 1;
      return (
        <div>
          <video />
          <TrackedVoiceBars peerId="peer-a" onRender={() => { barsARenderCount += 1; }} />
          <TrackedVoiceBars peerId="peer-b" onRender={() => { barsBRenderCount += 1; }} />
        </div>
      );
    }

    function TrackedVoiceBars({
      peerId,
      onRender,
    }: {
      readonly peerId: string;
      readonly onRender: () => void;
    }): ReactNode {
      onRender();
      return <VoiceLevelBars peerId={peerId} muted={false} />;
    }

    // Also mount an actual VideoTile directly to verify VideoTile itself never subscribes to audioLevels
    let realTileWrapperRenders = 0;
    const OriginalTileSpy = React.memo(function TileHost() {
      realTileWrapperRenders += 1;
      return <VideoTile peerId="peer-a" displayName="Alice" micMuted={false} />;
    });

    const root = new HeadlessReactRoot();
    root.render(
      <MeetingProvider client={client}>
        <TrackedVideoTile />
        <OriginalTileSpy />
      </MeetingProvider>,
    );

    expect(tileRenderCount).toBe(1);
    expect(videoElementRenderCount).toBe(1);
    expect(realTileWrapperRenders).toBe(1);
    expect(barsARenderCount).toBe(1);
    expect(barsBRenderCount).toBe(1);

    // Fire 30 rapid volume ticks for peer-a ONLY
    for (let i = 1; i <= 30; i += 1) {
      const nextLevel = Number((i / 30).toFixed(2));
      client.store.setState(
        (prev) =>
          ({
            ...prev,
            audioLevels: { 'peer-a': nextLevel, 'peer-b': 0 },
          }) as MeetClientState,
      );
    }

    // VideoTile, <video>, and peer-b's VoiceLevelBars had ZERO re-renders!
    expect(tileRenderCount).toBe(1);
    expect(videoElementRenderCount).toBe(1);
    expect(realTileWrapperRenders).toBe(1);
    expect(barsBRenderCount).toBe(1);

    // TrackedVoiceBars doesn't subscribe itself — VoiceLevelBars leaf inside it did!
    // Verify directly with a leaf observer reading usePeerAudioLevel via VoiceLevelBars
    expect(barsARenderCount).toBe(1);

    root.unmount();

    // Now prove VoiceLevelBars itself updates on peer-a ticks while keeping parent VideoTile at 1 render
    let parentTileRenders = 0;
    const VoiceBarsInner = (VoiceLevelBars as unknown as { type: (p: any) => ReactNode }).type;
    let voiceBarsACalls = 0;
    let voiceBarsBCalls = 0;

    function InstrumentedBarsA(): ReactNode {
      voiceBarsACalls += 1;
      return VoiceBarsInner({ peerId: 'peer-a', muted: false });
    }
    function InstrumentedBarsB(): ReactNode {
      voiceBarsBCalls += 1;
      return VoiceBarsInner({ peerId: 'peer-b', muted: false });
    }
    function ParentTile(): ReactNode {
      parentTileRenders += 1;
      return (
        <div>
          <InstrumentedBarsA />
          <InstrumentedBarsB />
        </div>
      );
    }

    const root2 = new HeadlessReactRoot();
    root2.render(
      <MeetingProvider client={client}>
        <ParentTile />
      </MeetingProvider>,
    );

    expect(parentTileRenders).toBe(1);
    expect(voiceBarsACalls).toBe(1);
    expect(voiceBarsBCalls).toBe(1);

    for (let i = 1; i <= 30; i += 1) {
      const nextLevel = Number((i / 30).toFixed(3));
      client.store.setState(
        (prev) =>
          ({
            ...prev,
            audioLevels: { 'peer-a': nextLevel, 'peer-b': 0 },
          }) as MeetClientState,
      );
    }

    expect(voiceBarsACalls).toBe(31);
    expect(voiceBarsBCalls).toBe(1);
    expect(parentTileRenders).toBe(1);

    root2.unmount();
    await client.destroy();
  });
});
