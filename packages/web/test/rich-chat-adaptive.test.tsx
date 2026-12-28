import { describe, expect, test } from 'bun:test';
import * as React from 'react';
import { Fragment, isValidElement, type Context, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MeetClient,
  UploadRejectedError,
  createInitialNetworkQuality,
  type MeetClientState,
  type NetworkQualitySnapshot,
  type SignalingConnectionState,
  type SignalingTransport,
} from '@scriptechn/meet-client-core';
import {
  ALL_PERMISSIONS,
  MeetProtocolError,
  type ChatMessage,
  type ClientAction,
  type ParticipantSnapshot,
} from '@scriptechn/meet-protocol';
import {
  createMeetingCommands,
  type MeetFormatters,
  type MeetingPlugin,
  type MeetingPluginContext,
} from '@scriptechn/meet-react-core';
import {
  LowDataModeBanner,
  MeetThemeProvider,
  MeetingProvider,
  MeetingScreen,
  NetworkQualityBadge,
  VideoTile,
  arabicMeetLabels,
  createChatPlugin,
  createParticipantsPlugin,
  createRecordingPlugin,
  defaultMeetLabels,
  formatMeetLabel,
  useNetworkQuality,
  type MeetLabels,
} from '../src/index.js';
import { DeviceMenu } from '../src/components/DeviceMenu.js';
import {
  AttachmentUrlCache,
  isSafeInlineAudioMime,
  isSafeInlineImageMime,
  isSafeInlineVideoMime,
  parseSafeMessageSegments,
} from '../src/plugins/chat-plugin.js';

// --- Shared Test Helpers ---

class RecordingTransport implements SignalingTransport {
  state: SignalingConnectionState = 'connected';
  readonly requests: Array<{ action: ClientAction; data: unknown }> = [];
  handler?: (action: ClientAction, data: unknown) => unknown | Promise<unknown>;

  async connect(): Promise<void> {
    this.state = 'connected';
  }
  async request<T = unknown>(action: ClientAction, data: unknown = {}): Promise<T> {
    this.requests.push({ action, data });
    if (this.handler) {
      return (await this.handler(action, data)) as T;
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

function makePeer(
  peerId: string,
  displayName: string,
  permissions: ParticipantSnapshot['permissions'] = [...ALL_PERMISSIONS],
): ParticipantSnapshot {
  return {
    peerId,
    displayName,
    participantId: `user-${peerId}`,
    permissions,
    joinedAt: 1700000000000,
  };
}

function createClient(
  patch: Partial<MeetClientState> = {},
  transport = new RecordingTransport(),
  uploadError?: Error,
): { client: MeetClient; transport: RecordingTransport } {
  const client = new MeetClient({
    transport,
    heartbeatIntervalMs: 0,
    networkAdaptationPollIntervalMs: 0,
    enableEncryption: false,
    fileUploader: async ({ onProgress }) => {
      if (uploadError) throw uploadError;
      onProgress(100, 100);
    },
  });
  client.store.setState((prev) => ({ ...prev, ...patch }));
  return { client, transport };
}

function makePluginCtx(
  client: MeetClient,
  activePanelId: string | null = 'chat',
): MeetingPluginContext {
  const commands = createMeetingCommands({
    client,
    activePanelId,
    openPanel: () => {},
    closePanel: () => {},
    togglePanel: () => {},
    evaluateBeforeJoin: async () => ({ allow: true }),
    evaluateBeforeRecordingStart: async () => ({ allow: true }),
  });
  return {
    get state() {
      return client.getSnapshot();
    },
    metadata: {},
    commands,
    events: { on: client.on.bind(client) },
    messages: {
      send: client.sendPluginMessage.bind(client),
      on: client.onPluginMessage.bind(client),
    },
  };
}

// --- Interactive Headless React 19 Harness (supports hooks, effects, context & subtree updates) ---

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
  key: string | number | null;
  props: Record<string, unknown>;
  hooks: HookRecord[];
  contextSubscriptions: Set<Context<any>>;
  providerContext?: Context<any>;
  providerValue?: unknown;
  children: FiberNode[];
  text?: string;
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

function unwrapComponent(type: unknown): ((props: Record<string, unknown>) => ReactNode) | null {
  if (typeof type === 'function') return type as (props: Record<string, unknown>) => ReactNode;
  if (
    type &&
    typeof type === 'object' &&
    'type' in type &&
    typeof (type as { type: unknown }).type === 'function'
  ) {
    return (type as { type: (props: Record<string, unknown>) => ReactNode }).type;
  }
  return null;
}

class InteractiveReactHarness {
  rootFiber: FiberNode | null = null;
  private activeFiber: FiberNode | null = null;
  private hookIndex = 0;
  private nextId = 0;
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
      if (!self.activeFiber) throw new Error('Hook invoked outside render');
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
        return nextHook(() => ({ kind: 'ref', ref: { current: initialValue } })).ref as {
          current: T;
        };
      },
      useId(): string {
        return nextHook(() => ({ kind: 'ref', ref: { current: `id-${++self.nextId}` } })).ref
          .current as string;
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

  private flattenNodes(node: ReactNode): ReactNode[] {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (Array.isArray(node)) {
      const out: ReactNode[] = [];
      for (const item of node) {
        out.push(...this.flattenNodes(item));
      }
      return out;
    }
    return [node];
  }

  private unmountFiber(fiber: FiberNode): void {
    for (const child of fiber.children) {
      this.unmountFiber(child);
    }
    fiber.unmounted = true;
    for (const hook of fiber.hooks) {
      if (hook.kind === 'syncExternalStore') hook.unsubscribe?.();
      if (hook.kind === 'effect') hook.cleanup?.();
    }
  }

  private reconcileChildren(parent: FiberNode, nextNode: ReactNode): FiberNode[] {
    const nextList = this.flattenNodes(nextNode);
    const prevChildren = parent.children;
    const usedPrev = new Set<number>();
    const nextFibers: FiberNode[] = [];

    for (let i = 0; i < nextList.length; i += 1) {
      const item = nextList[i];
      if (typeof item === 'string' || typeof item === 'number') {
        nextFibers.push({
          type: '#text',
          key: null,
          props: {},
          hooks: [],
          contextSubscriptions: new Set(),
          children: [],
          text: String(item),
          parent,
          unmounted: false,
        });
        continue;
      }
      if (!isValidElement(item)) continue;
      const el = item as ReactElement<Record<string, unknown>>;
      const key = el.key ?? null;

      let matchIdx = -1;
      if (key !== null) {
        matchIdx = prevChildren.findIndex(
          (f, idx) => !usedPrev.has(idx) && f.type === el.type && f.key === key,
        );
      } else if (
        i < prevChildren.length &&
        !usedPrev.has(i) &&
        prevChildren[i]!.type === el.type &&
        prevChildren[i]!.key === null
      ) {
        matchIdx = i;
      }

      if (matchIdx >= 0) {
        usedPrev.add(matchIdx);
        const existing = prevChildren[matchIdx]!;
        existing.props = el.props;
        this.updateFiber(existing);
        nextFibers.push(existing);
      } else {
        const mounted = this.mountElement(el, parent);
        nextFibers.push(mounted);
      }
    }

    for (let i = 0; i < prevChildren.length; i += 1) {
      if (!usedPrev.has(i)) {
        this.unmountFiber(prevChildren[i]!);
      }
    }

    return nextFibers;
  }

  private mountElement(el: ReactElement<Record<string, unknown>>, parent: FiberNode | null): FiberNode {
    const fiber: FiberNode = {
      type: el.type,
      key: el.key ?? null,
      props: el.props,
      hooks: [],
      contextSubscriptions: new Set(),
      children: [],
      parent,
      unmounted: false,
    };
    this.updateFiber(fiber);
    return fiber;
  }

  private updateFiber(fiber: FiberNode): void {
    const providerCtx = isContextProviderElement(fiber.type);
    if (providerCtx) {
      fiber.providerContext = providerCtx;
      fiber.providerValue = fiber.props.value;
      this.pushContext(providerCtx, fiber.props.value);
      try {
        fiber.children = this.reconcileChildren(fiber, fiber.props.children as ReactNode);
      } finally {
        this.popContext(providerCtx);
      }
      return;
    }

    if (fiber.type === Fragment || typeof fiber.type === 'string') {
      fiber.children = this.reconcileChildren(fiber, fiber.props.children as ReactNode);
      return;
    }

    if (
      typeof fiber.type === 'function' &&
      (fiber.type as { prototype?: { isReactComponent?: unknown } }).prototype?.isReactComponent
    ) {
      const ClassCtor = fiber.type as new (props: Record<string, unknown>) => {
        render(): ReactNode;
      };
      const instance = new ClassCtor(fiber.props);
      fiber.children = this.reconcileChildren(fiber, instance.render());
      return;
    }

    const renderFn = unwrapComponent(fiber.type);
    if (renderFn) {
      const rendered = this.invokeComponent(fiber, renderFn);
      fiber.children = this.reconcileChildren(fiber, rendered);
    }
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
      this.updateFiber(fiber);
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
    this.rootFiber = this.mountElement(element as ReactElement<Record<string, unknown>>, null);
    this.flushEffects();
  }

  unmount(): void {
    if (this.rootFiber) {
      this.unmountFiber(this.rootFiber);
      this.rootFiber = null;
    }
  }

  findAll(predicate: (fiber: FiberNode) => boolean): FiberNode[] {
    const results: FiberNode[] = [];
    const walk = (fiber: FiberNode | null) => {
      if (!fiber) return;
      if (predicate(fiber)) results.push(fiber);
      for (const child of fiber.children) walk(child);
    };
    walk(this.rootFiber);
    return results;
  }

  find(predicate: (fiber: FiberNode) => boolean): FiberNode | undefined {
    return this.findAll(predicate)[0];
  }

  textContent(fiber: FiberNode | null = this.rootFiber): string {
    if (!fiber) return '';
    if (fiber.type === '#text') return fiber.text ?? '';
    return fiber.children.map((c) => this.textContent(c)).join('');
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

// ===========================================================================
// 1. Rich Chat: Safe Inline Raster Images vs Download-Only SVG + Lightbox
// ===========================================================================

describe('Rich Chat: inline media, XSS safety, and full-screen lightbox', () => {
  test('MIME allowlists allow safe raster images/audio/video and strictly exclude SVG', () => {
    for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'IMAGE/PNG; charset=utf-8']) {
      expect(isSafeInlineImageMime(mime)).toBe(true);
    }
    expect(isSafeInlineImageMime('image/svg+xml')).toBe(false);
    expect(isSafeInlineImageMime('image/svg+xml; charset=utf-8')).toBe(false);
    expect(isSafeInlineImageMime('application/pdf')).toBe(false);

    for (const mime of ['audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm', 'audio/wav', 'audio/aac', 'audio/m4a']) {
      expect(isSafeInlineAudioMime(mime)).toBe(true);
    }
    expect(isSafeInlineAudioMime('video/mp4')).toBe(false);

    expect(isSafeInlineVideoMime('video/mp4')).toBe(true);
    expect(isSafeInlineVideoMime('video/webm')).toBe(true);
    expect(isSafeInlineVideoMime('image/png')).toBe(false);
  });

  test('AttachmentUrlCache deduplicates concurrent fetches, caches resolved URLs, and rejects unsafe schemes', async () => {
    const cache = new AttachmentUrlCache();
    let calls = 0;
    const fetcher = async (fileId: string) => {
      calls += 1;
      return {
        fileId,
        downloadUrl: `https://cdn.example.test/${fileId}?sig=${calls}`,
        expiresAt: Date.now() + 60_000,
      };
    };

    const [a, b] = await Promise.all([cache.load('f-1', fetcher), cache.load('f-1', fetcher)]);
    expect(calls).toBe(1);
    expect(a).toBe('https://cdn.example.test/f-1?sig=1');
    expect(b).toBe(a);

    // Cached hit makes zero extra calls
    const c = await cache.load('f-1', fetcher);
    expect(calls).toBe(1);
    expect(c).toBe(a);

    // Invalidation forces fresh fetch (used by 1-time onError retry)
    cache.invalidate('f-1');
    const refreshed = await cache.load('f-1', fetcher);
    expect(calls).toBe(2);
    expect(refreshed).toBe('https://cdn.example.test/f-1?sig=2');

    // Rejects dangerous schemes
    await expect(
      cache.load('bad', async () => ({
        fileId: 'bad',
        downloadUrl: 'javascript:alert(1)',
        expiresAt: Date.now() + 1000,
      })),
    ).rejects.toThrow();
  });

  test('renders image/png inline with 1-time error retry, keeps image/svg+xml download-only, and opens/closes Lightbox on Escape', async () => {
    const g = globalThis as Record<string, unknown>;
    const origWindow = g.window;
    const winListeners = new Map<string, Set<(ev: any) => void>>();
    g.window = {
      addEventListener(type: string, fn: (ev: any) => void) {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (ev: any) => void) {
        winListeners.get(type)?.delete(fn);
      },
    };

    try {
      let pngFetches = 0;
      let svgFetches = 0;
      const transport = new RecordingTransport();
      transport.handler = (action, data) => {
        if (action === 'chat.requestDownload') {
          const { fileId } = data as { fileId: string };
          if (fileId === 'file-png') {
            pngFetches += 1;
            return {
              fileId,
              downloadUrl: `https://files.example.test/scan-${pngFetches}.png`,
              expiresAt: Date.now() + 60_000,
            };
          }
          if (fileId === 'file-svg') {
            svgFetches += 1;
            return {
              fileId,
              downloadUrl: 'https://files.example.test/vector.svg',
              expiresAt: Date.now() + 60_000,
            };
          }
          if (fileId === 'file-audio') {
            return {
              fileId,
              downloadUrl: 'https://files.example.test/voice-note.mp3',
              expiresAt: Date.now() + 60_000,
            };
          }
          if (fileId === 'file-video') {
            return {
              fileId,
              downloadUrl: 'https://files.example.test/clip.mp4',
              expiresAt: Date.now() + 60_000,
            };
          }
        }
        return {};
      };

      const me = makePeer('p0', 'Alice');
      const messages: ChatMessage[] = [
        {
          messageId: 'm-media',
          roomId: 'room-1',
          senderPeerId: 'p1',
          senderParticipantId: 'u-p1',
          senderDisplayName: 'Bob',
          text: 'Check these attachments',
          attachments: [
            {
              fileId: 'file-png',
              fileName: 'scan.png',
              mimeType: 'image/png',
              size: 120_000,
              storageKey: 'k/scan.png',
              uploadedBy: 'u-p1',
              uploadedAt: 1700000000000,
            },
            {
              fileId: 'file-svg',
              fileName: 'diagram.svg',
              mimeType: 'image/svg+xml',
              size: 8_400,
              storageKey: 'k/diagram.svg',
              uploadedBy: 'u-p1',
              uploadedAt: 1700000000000,
            },
            {
              fileId: 'file-audio',
              fileName: 'voice-note.mp3',
              mimeType: 'audio/mpeg',
              size: 48_000,
              storageKey: 'k/voice-note.mp3',
              uploadedBy: 'u-p1',
              uploadedAt: 1700000000000,
            },
            {
              fileId: 'file-video',
              fileName: 'clip.mp4',
              mimeType: 'video/mp4',
              size: 2_400_000,
              storageKey: 'k/clip.mp4',
              uploadedBy: 'u-p1',
              uploadedAt: 1700000000000,
            },
          ],
          createdAt: 1700000000000,
        },
      ];

      const { client } = createClient(
        {
          connectionState: 'connected',
          roomId: 'room-1',
          me,
          participants: { p0: me },
          messages,
        },
        transport,
      );

      const chatPlugin = createChatPlugin({ autoLoadHistory: false });
      const ChatPanel = chatPlugin.panels![0]!.component;
      const ctx = makePluginCtx(client, 'chat');

      const harness = new InteractiveReactHarness();
      harness.render(
        <MeetingProvider client={client} plugins={[chatPlugin]}>
          <ChatPanel ctx={ctx} pluginId={chatPlugin.id} panelId="chat" />
        </MeetingProvider>,
      );
      await flushMicrotasks();

      // 1. PNG renders inline <img> inside [data-attachment-kind="image"]
      const pngImg = harness.find(
        (f) => f.type === 'img' && f.props.className === 'meet-chat-media__img',
      );
      expect(pngImg).toBeDefined();
      expect(pngImg!.props.src).toBe('https://files.example.test/scan-1.png');
      expect(pngFetches).toBe(1);

      // 2. SVG NEVER renders inline <img> and NEVER auto-fetches presigned URL — strictly download-only card
      const svgCard = harness.find(
        (f) => f.props['data-file-id'] === 'file-svg' && f.props['data-attachment-kind'] === 'file',
      );
      expect(svgCard).toBeDefined();
      expect(svgCard!.type).toBe('button');
      expect(svgFetches).toBe(0);
      const allImgs = harness.findAll((f) => f.type === 'img');
      expect(allImgs.every((img) => !String(img.props.src ?? '').includes('vector.svg'))).toBe(true);

      // 3. Inline audio auto-loads <audio controls>
      const audioEl = harness.find((f) => f.type === 'audio');
      expect(audioEl).toBeDefined();
      expect(audioEl!.props.controls).toBe(true);
      expect(audioEl!.props.src).toBe('https://files.example.test/voice-note.mp3');

      // 4. Video starts as poster button and loads <video controls playsInline> on click
      expect(harness.find((f) => f.type === 'video')).toBeUndefined();
      const loadVideoBtn = harness.find((f) => f.props['data-action'] === 'load-video');
      expect(loadVideoBtn).toBeDefined();
      (loadVideoBtn!.props.onClick as () => void)();
      await flushMicrotasks();
      const videoEl = harness.find((f) => f.type === 'video');
      expect(videoEl).toBeDefined();
      expect(videoEl!.props.controls).toBe(true);
      expect(videoEl!.props.playsInline).toBe(true);
      expect(videoEl!.props.src).toBe('https://files.example.test/clip.mp4');

      // 5. Image onError retries ONCE with a fresh presigned URL
      (pngImg!.props.onError as () => void)();
      await flushMicrotasks();
      const retriedImg = harness.find(
        (f) => f.type === 'img' && f.props.className === 'meet-chat-media__img',
      );
      expect(pngFetches).toBe(2);
      expect(retriedImg!.props.src).toBe('https://files.example.test/scan-2.png');

      // 6. Click opens full-screen Lightbox -> toggle 1x/2x zoom -> Escape closes it
      const openBtn = harness.find((f) => f.props['data-action'] === 'open-lightbox');
      expect(openBtn).toBeDefined();
      (openBtn!.props.onClick as () => void)();

      let lightbox = harness.find((f) => f.props['data-lightbox'] === 'true');
      expect(lightbox).toBeDefined();
      expect(lightbox!.props['data-lightbox-zoom']).toBe('1x');

      const zoomBtn = harness.find((f) => f.props['data-lightbox-action'] === 'zoom');
      expect(zoomBtn).toBeDefined();
      (zoomBtn!.props.onClick as () => void)();
      lightbox = harness.find((f) => f.props['data-lightbox'] === 'true');
      expect(lightbox!.props['data-lightbox-zoom']).toBe('2x');

      // Dispatch Escape on window -> lightbox closes!
      const keydownHandlers = Array.from(winListeners.get('keydown') ?? []);
      expect(keydownHandlers.length).toBeGreaterThan(0);
      for (const fn of keydownHandlers) {
        fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
      }
      expect(harness.find((f) => f.props['data-lightbox'] === 'true')).toBeUndefined();

      harness.unmount();
      await client.destroy();
    } finally {
      g.window = origWindow;
    }
  });
});

// ===========================================================================
// 2. Rich Chat: Staging Strip, Ctrl+V Paste, Caption, Reply, Typing, URLs, dir=auto, Pill
// ===========================================================================

describe('Rich Chat: staging, Ctrl+V paste, combined send, reply, typing, links, and smart scroll', () => {
  test('Ctrl+V image paste stages thumbnail, revokes object URLs, and submits caption + attachments + replyTo in ONE call', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let urlCounter = 0;

    URL.createObjectURL = () => {
      const url = `blob:staged-${++urlCounter}`;
      createdUrls.push(url);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    try {
      const transport = new RecordingTransport();
      let uploadSeq = 0;
      transport.handler = (action, data) => {
        if (action === 'chat.requestUpload') {
          const req = data as { fileName: string; mimeType: string; size: number };
          const id = `file-up-${++uploadSeq}`;
          return {
            fileId: id,
            storageKey: `meet/room-1/${id}/${req.fileName}`,
            uploadUrl: `https://s3.example.test/${id}`,
            method: 'PUT',
            headers: {},
            expiresAt: Date.now() + 60_000,
          };
        }
        if (action === 'chat.send') {
          const payload = data as {
            text?: string;
            attachmentIds?: string[];
            replyTo?: ChatMessage['replyTo'];
          };
          return {
            message: {
              messageId: 'm-sent-1',
              roomId: 'room-1',
              senderPeerId: 'p0',
              senderParticipantId: 'user-p0',
              senderDisplayName: 'Alice',
              text: payload.text,
              attachments: [],
              replyTo: payload.replyTo,
              createdAt: 1700000005000,
            },
          };
        }
        return {};
      };

      const me = makePeer('p0', 'Alice');
      const existingMsg: ChatMessage = {
        messageId: 'm-orig',
        roomId: 'room-1',
        senderPeerId: 'p1',
        senderParticipantId: 'user-p1',
        senderDisplayName: 'Samira',
        text: 'Please share the screenshot',
        attachments: [],
        createdAt: 1700000001000,
      };

      const { client } = createClient(
        {
          connectionState: 'connected',
          roomId: 'room-1',
          me,
          participants: { p0: me },
          messages: [existingMsg],
        },
        transport,
      );

      const chatPlugin = createChatPlugin({ autoLoadHistory: false });
      const ChatPanel = chatPlugin.panels![0]!.component;
      const harness = new InteractiveReactHarness();
      harness.render(
        <MeetingProvider client={client} plugins={[chatPlugin]}>
          <ChatPanel ctx={makePluginCtx(client, 'chat')} pluginId={chatPlugin.id} panelId="chat" />
        </MeetingProvider>,
      );

      // 1. Click Reply on m-orig
      const replyBtn = harness.find((f) => f.props['data-action'] === 'reply-message');
      expect(replyBtn).toBeDefined();
      (replyBtn!.props.onClick as () => void)();
      const replyBar = harness.find((f) => f.props['data-reply-composer'] === 'true');
      expect(replyBar).toBeDefined();
      expect(harness.textContent(replyBar)).toContain('Replying to Samira');
      expect(harness.textContent(replyBar)).toContain('Please share the screenshot');

      // 2. Paste screenshot via Ctrl+V on composer textarea
      const textarea = harness.find((f) => f.type === 'textarea')!;
      let pastePrevented = false;
      const screenshotFile = new File([new Uint8Array([1, 2, 3])], 'screenshot.png', {
        type: 'image/png',
      });
      const removableFile = new File([new Uint8Array([4, 5])], 'discard.png', {
        type: 'image/png',
      });
      (textarea.props.onPaste as (ev: any) => void)({
        preventDefault() {
          pastePrevented = true;
        },
        clipboardData: {
          files: [screenshotFile, removableFile],
          items: [],
        },
      });
      expect(pastePrevented).toBe(true);
      expect(createdUrls).toEqual(['blob:staged-1', 'blob:staged-2']);
      expect(harness.find((f) => f.props['data-staged-attachments'] === 'true')).toBeDefined();

      // Remove second staged file -> immediately revokes its object URL
      const removeBtns = harness.findAll((f) => f.props['data-action'] === 'remove-staged');
      expect(removeBtns.length).toBe(2);
      (removeBtns[1]!.props.onClick as () => void)();
      expect(revokedUrls).toEqual(['blob:staged-2']);

      // 3. Type caption -> triggers sendTyping(true)
      const activeTextarea = harness.find((f) => f.type === 'textarea')!;
      (activeTextarea.props.onChange as (ev: any) => void)({
        target: { value: 'Here is the scan' },
      });
      await flushMicrotasks();
      expect(transport.requests).toContainEqual({
        action: 'chat.typing',
        data: { isTyping: true },
      });

      // 4. Submit combined message -> uploads staged file + sends ONE chat.send with text + attachmentIds + replyTo
      const form = harness.find((f) => f.type === 'form')!;
      (form.props.onSubmit as (ev: any) => void)({ preventDefault() {} });
      await flushMicrotasks(20);

      const chatSends = transport.requests.filter((r) => r.action === 'chat.send');
      expect(chatSends.length).toBe(1);
      expect(chatSends[0]!.data).toMatchObject({
        text: 'Here is the scan',
        attachmentIds: ['file-up-1'],
        replyTo: {
          messageId: 'm-orig',
          senderDisplayName: 'Samira',
          textPreview: 'Please share the screenshot',
        },
      });
      // Typing stopped + remaining object URL revoked + staged strip & reply bar cleared
      expect(transport.requests).toContainEqual({
        action: 'chat.typing',
        data: { isTyping: false },
      });
      expect(revokedUrls).toEqual(['blob:staged-2', 'blob:staged-1']);
      expect(harness.find((f) => f.props['data-staged-attachments'] === 'true')).toBeUndefined();
      expect(harness.find((f) => f.props['data-reply-composer'] === 'true')).toBeUndefined();

      harness.unmount();
      await client.destroy();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  test('renders reply-to quote blocks, typing indicator (singular & plural), safe URL links, and dir="auto"', async () => {
    // Pure URL parser unit check
    expect(
      parseSafeMessageSegments(
        'Visit https://example.com/info_(test). Also ignore javascript:alert(1) and data:text/html,hi',
      ),
    ).toEqual([
      { type: 'text', value: 'Visit ' },
      {
        type: 'link',
        href: 'https://example.com/info_(test)',
        label: 'https://example.com/info_(test)',
      },
      {
        type: 'text',
        value: '. Also ignore javascript:alert(1) and data:text/html,hi',
      },
    ]);

    const me = makePeer('p0', 'Alice');
    const msgWithReplyAndLinks: ChatMessage = {
      messageId: 'm-2',
      roomId: 'room-1',
      senderPeerId: 'p1',
      senderParticipantId: 'user-p1',
      senderDisplayName: 'Tariq',
      text: 'مرحباً https://example.org/docs و javascript:alert(1)',
      attachments: [],
      replyTo: {
        messageId: 'm-1',
        senderDisplayName: 'Alice',
        textPreview: 'كيف حالك؟',
      },
      createdAt: 1700000002000,
    };

    const { client } = createClient({
      connectionState: 'connected',
      roomId: 'room-1',
      me,
      participants: { p0: me },
      messages: [msgWithReplyAndLinks],
      typingPeers: {
        p1: { peerId: 'p1', displayName: 'Tariq', updatedAt: 1000 },
      },
    });

    const chatPlugin = createChatPlugin({ autoLoadHistory: false });
    const ChatPanel = chatPlugin.panels![0]!.component;

    const singleTypingHtml = renderToStaticMarkup(
      <MeetingProvider client={client} plugins={[chatPlugin]}>
        <ChatPanel ctx={makePluginCtx(client, 'chat')} pluginId={chatPlugin.id} panelId="chat" />
      </MeetingProvider>,
    );

    expect(singleTypingHtml).toContain('data-message-id="m-2"');
    expect(singleTypingHtml).toContain('data-reply-to="m-1"');
    expect(singleTypingHtml).toContain('كيف حالك؟');
    expect(singleTypingHtml).toContain('dir="auto"');
    expect(singleTypingHtml).toContain(
      'href="https://example.org/docs" target="_blank" rel="noopener noreferrer"',
    );
    expect(singleTypingHtml).not.toContain('href="javascript:');
    expect(singleTypingHtml).toContain('data-typing-indicator="true"');
    expect(singleTypingHtml).toContain('Tariq is typing…');

    // Multiple typing peers
    client.store.setState((prev) => ({
      ...prev,
      typingPeers: {
        p1: { peerId: 'p1', displayName: 'Tariq', updatedAt: 1000 },
        p2: { peerId: 'p2', displayName: 'Lina', updatedAt: 2000 },
      },
    }));
    const multiTypingHtml = renderToStaticMarkup(
      <MeetingProvider client={client} plugins={[chatPlugin]}>
        <ChatPanel ctx={makePluginCtx(client, 'chat')} pluginId={chatPlugin.id} panelId="chat" />
      </MeetingProvider>,
    );
    expect(multiTypingHtml).toContain('2 people are typing…');

    await client.destroy();
  });

  test('shows floating "New messages" pill when scrolled up and remote messages arrive', async () => {
    const me = makePeer('p0', 'Alice');
    const initial: ChatMessage = {
      messageId: 'm-1',
      roomId: 'room-1',
      senderPeerId: 'p1',
      senderParticipantId: 'u-p1',
      senderDisplayName: 'Bob',
      text: 'First message',
      attachments: [],
      createdAt: 1700000001000,
    };

    const { client } = createClient({
      connectionState: 'connected',
      roomId: 'room-1',
      me,
      participants: { p0: me },
      messages: [initial],
    });

    const chatPlugin = createChatPlugin({ autoLoadHistory: false });
    const ChatPanel = chatPlugin.panels![0]!.component;
    const harness = new InteractiveReactHarness();
    harness.render(
      <MeetingProvider client={client} plugins={[chatPlugin]}>
        <ChatPanel ctx={makePluginCtx(client, 'chat')} pluginId={chatPlugin.id} panelId="chat" />
      </MeetingProvider>,
    );

    // Attach fake scrollable list element to listRef
    const listFiber = harness.find((f) => f.props.className === 'meet-chat__messages')!;
    const fakeList = { scrollHeight: 1000, scrollTop: 100, clientHeight: 400 };
    (listFiber.props.ref as { current: unknown }).current = fakeList;

    // Simulate user scrolling up (distance = 1000 - 100 - 400 = 500 > 80)
    (listFiber.props.onScroll as () => void)();

    // New remote message arrives -> should NOT hijack scrollTop and SHOULD show pill
    const incoming: ChatMessage = {
      messageId: 'm-2',
      roomId: 'room-1',
      senderPeerId: 'p1',
      senderParticipantId: 'u-p1',
      senderDisplayName: 'Bob',
      text: 'Second message',
      attachments: [],
      createdAt: 1700000002000,
    };
    client.store.setState((prev) => ({ ...prev, messages: [...prev.messages, incoming] }));
    await flushMicrotasks();

    expect(fakeList.scrollTop).toBe(100);
    const pill = harness.find((f) => f.props['data-action'] === 'scroll-to-bottom');
    expect(pill).toBeDefined();
    expect(harness.textContent(pill)).toContain(defaultMeetLabels.chatNewMessages);

    // Clicking pill scrolls to bottom and hides pill
    (pill!.props.onClick as () => void)();
    expect(fakeList.scrollTop).toBe(1000);
    expect(harness.find((f) => f.props['data-action'] === 'scroll-to-bottom')).toBeUndefined();

    harness.unmount();
    await client.destroy();
  });
});

// ===========================================================================
// 3. Complete Arabic Label Pack (arabicMeetLabels)
// ===========================================================================

describe('arabicMeetLabels parity & RTL rendering', () => {
  function extractPlaceholders(template: string): string[] {
    return [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
  }

  test('arabicMeetLabels has 100% key parity with defaultMeetLabels and preserves every {placeholder}', () => {
    const defaultKeys = Object.keys(defaultMeetLabels).sort();
    const arabicKeys = Object.keys(arabicMeetLabels).sort();
    expect(arabicKeys).toEqual(defaultKeys);

    for (const key of defaultKeys as Array<keyof typeof defaultMeetLabels>) {
      const en = defaultMeetLabels[key];
      const ar = arabicMeetLabels[key];
      expect(typeof ar).toBe('string');
      expect(ar.trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(ar)).toEqual(extractPlaceholders(en));
    }
  });

  test('MeetingScreen renders Arabic labels and dir="rtl" cleanly', async () => {
    const { client } = createClient({ connectionState: 'prejoin', roomId: 'room-ar' });
    const html = renderToStaticMarkup(
      <MeetingScreen
        client={client}
        labels={arabicMeetLabels}
        dir="rtl"
        onJoin={() => {}}
      />,
    );
    expect(html).toContain('dir="rtl"');
    expect(html).toContain(arabicMeetLabels.join);
    expect(html).toContain(arabicMeetLabels.prejoinSubtitle);
    await client.destroy();
  });
});

// ===========================================================================
// 4. Adaptive Media UI: NetworkQualityBadge, Zero Re-Render Isolation, Low-Data Mode, PreferredVideoPeer, audioOnly Recording
// ===========================================================================

describe('Adaptive media UI, low-data mode, preferred video peer, and audioOnly recording', () => {
  test('NetworkQualityBadge renders constrained/poor/low-data statuses with telemetry tooltip and hides when good', async () => {
    const { client } = createClient({
      connectionState: 'connected',
      networkQuality: createInitialNetworkQuality(),
    });

    // Good + not low-data -> hidden
    const goodHtml = renderToStaticMarkup(
      <MeetingProvider client={client}>
        <NetworkQualityBadge />
      </MeetingProvider>,
    );
    expect(goodHtml).toBe('');

    // Constrained -> "Optimizing video" + RTT/loss/layers tooltip
    client.store.setState((prev) => ({
      ...prev,
      networkQuality: {
        ...prev.networkQuality,
        level: 'constrained',
        rttMs: 360,
        packetLossPct: 5.2,
        activeSimulcastLayers: 2,
        updatedAt: Date.now(),
      },
    }));
    const constrainedHtml = renderToStaticMarkup(
      <MeetingProvider client={client}>
        <NetworkQualityBadge />
      </MeetingProvider>,
    );
    expect(constrainedHtml).toContain('data-network-quality-badge="true"');
    expect(constrainedHtml).toContain('data-network-level="constrained"');
    expect(constrainedHtml).toContain('Optimizing video');
    expect(constrainedHtml).toContain('RTT 360 ms');
    expect(constrainedHtml).toContain('Loss 5.2%');
    expect(constrainedHtml).toContain('2 video layers');

    // Poor -> "Weak network"
    client.store.setState((prev) => ({
      ...prev,
      networkQuality: {
        ...prev.networkQuality,
        level: 'poor',
        rttMs: 680,
        packetLossPct: 12.5,
        activeSimulcastLayers: 1,
        updatedAt: Date.now(),
      },
    }));
    const poorHtml = renderToStaticMarkup(
      <MeetingProvider client={client}>
        <NetworkQualityBadge />
      </MeetingProvider>,
    );
    expect(poorHtml).toContain('data-network-level="poor"');
    expect(poorHtml).toContain('Weak network');
    expect(poorHtml).toContain('meet-pill--danger');

    // Low-data mode -> "Low-data mode" badge + LowDataModeBanner with 1-click resume
    client.store.setState((prev) => ({
      ...prev,
      networkQuality: {
        ...prev.networkQuality,
        lowDataMode: true,
        updatedAt: Date.now(),
      },
    }));
    const lowDataHtml = renderToStaticMarkup(
      <MeetingProvider client={client}>
        <NetworkQualityBadge />
        <LowDataModeBanner />
      </MeetingProvider>,
    );
    expect(lowDataHtml).toContain('data-low-data-mode="true"');
    expect(lowDataHtml).toContain('Low-data mode');
    expect(lowDataHtml).toContain('data-low-data-banner="true"');
    expect(lowDataHtml).toContain('Data saver on — remote video paused to keep voice clear');
    expect(lowDataHtml).toContain('Resume video');

    await client.destroy();
  });

  test('20 periodic networkQuality updates re-render ONLY NetworkQualityBadge leaf with ZERO parent/VideoTile re-renders', async () => {
    const { client } = createClient({
      connectionState: 'connected',
      networkQuality: createInitialNetworkQuality(),
    });

    let parentRenders = 0;
    let videoTileHostRenders = 0;
    let badgeLeafRenders = 0;

    function InstrumentedNetworkLeaf(): ReactNode {
      badgeLeafRenders += 1;
      const snap = useNetworkQuality();
      return <span data-level={snap.level}>{snap.rttMs ?? 0}</span>;
    }

    const TileHost = React.memo(function TileHost() {
      videoTileHostRenders += 1;
      return <VideoTile peerId="p1" displayName="Remote" />;
    });

    function StageParent(): ReactNode {
      parentRenders += 1;
      return (
        <div>
          <InstrumentedNetworkLeaf />
          <NetworkQualityBadge />
          <TileHost />
        </div>
      );
    }

    const harness = new InteractiveReactHarness();
    harness.render(
      <MeetingProvider client={client}>
        <StageParent />
      </MeetingProvider>,
    );

    expect(parentRenders).toBe(1);
    expect(videoTileHostRenders).toBe(1);
    expect(badgeLeafRenders).toBe(1);

    for (let i = 1; i <= 20; i += 1) {
      const next: NetworkQualitySnapshot = {
        ...client.getSnapshot().networkQuality,
        level: i % 2 === 0 ? 'constrained' : 'poor',
        rttMs: 200 + i * 25,
        updatedAt: Date.now() + i,
      };
      client.store.setState((prev) => ({ ...prev, networkQuality: next }));
    }

    expect(badgeLeafRenders).toBe(21);
    expect(parentRenders).toBe(1);
    expect(videoTileHostRenders).toBe(1);

    harness.unmount();
    await client.destroy();
  });

  test('DeviceMenu Data Saver toggle and LowDataModeBanner resume button wire setLowDataMode cleanly', async () => {
    const { client } = createClient({
      connectionState: 'connected',
      networkQuality: createInitialNetworkQuality(),
    });

    const harness = new InteractiveReactHarness();
    harness.render(
      <MeetingProvider client={client}>
        <DeviceMenu
          kind="video"
          selected={{ microphone: '', camera: '', speaker: '' }}
          onSelect={() => {}}
        />
        <LowDataModeBanner />
      </MeetingProvider>,
    );

    // Initially off
    const toggleBtn = harness.find((f) => f.props['data-control'] === 'low-data-mode');
    expect(toggleBtn).toBeDefined();
    expect(toggleBtn!.props['aria-checked']).toBe(false);
    expect(harness.find((f) => f.props['data-low-data-banner'] === 'true')).toBeUndefined();

    // Click Data Saver toggle -> enables lowDataMode in MeetClient
    (toggleBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    expect(client.getSnapshot().networkQuality.lowDataMode).toBe(true);
    expect(harness.find((f) => f.props['data-control'] === 'low-data-mode')!.props['aria-checked']).toBe(true);

    // LowDataModeBanner appears -> click "Resume video" disables lowDataMode
    const resumeBtn = harness.find((f) => f.props['data-action'] === 'resume-video');
    expect(resumeBtn).toBeDefined();
    (resumeBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    expect(client.getSnapshot().networkQuality.lowDataMode).toBe(false);
    expect(harness.find((f) => f.props['data-low-data-banner'] === 'true')).toBeUndefined();

    harness.unmount();
    await client.destroy();
  });

  test('MeetingScreen syncs setPreferredVideoPeer with activeSpeakerPeerId and prioritizes pinned peer', async () => {
    const g = globalThis as Record<string, unknown>;
    const origDoc = g.document;
    const origWin = g.window;
    g.document = {
      fullscreenEnabled: false,
      fullscreenElement: null,
      addEventListener() {},
      removeEventListener() {},
    };
    g.window = {
      addEventListener() {},
      removeEventListener() {},
    };

    try {
      const p0 = makePeer('p0', 'Alice');
      const p1 = makePeer('p1', 'Bob');
      const p2 = makePeer('p2', 'Cara');
      const { client } = createClient({
        connectionState: 'connected',
        roomId: 'room-1',
        me: p0,
        participants: { p0, p1, p2 },
        activeSpeakerPeerId: 'p1',
      });

      const calls: Array<string | null> = [];
      const origSetPreferred = client.setPreferredVideoPeer.bind(client);
      client.setPreferredVideoPeer = async (peerId: string | null) => {
        calls.push(peerId);
        return origSetPreferred(peerId);
      };

      const harness = new InteractiveReactHarness();
      harness.render(<MeetingScreen client={client} title="Sync" keyboardShortcuts={false} />);
      await flushMicrotasks();

      // Initial active speaker is p1
      expect(calls[calls.length - 1]).toBe('p1');

      // Pinning p2 overrides activeSpeakerPeerId (p1)
      const p2Tile = harness.find((f) => f.props['data-peer-id'] === 'p2');
      expect(p2Tile).toBeDefined();
      const findInSubtree = (node: FiberNode, pred: (f: FiberNode) => boolean): FiberNode | undefined => {
        if (pred(node)) return node;
        for (const c of node.children) {
          const hit = findInSubtree(c, pred);
          if (hit) return hit;
        }
        return undefined;
      };
      const p2PinBtn = findInSubtree(p2Tile!, (f) => f.props['data-control'] === 'pin-tile');
      expect(p2PinBtn).toBeDefined();
      (p2PinBtn!.props.onClick as (ev: any) => void)({ stopPropagation() {} });
      await flushMicrotasks();

      expect(calls[calls.length - 1]).toBe('p2');

      harness.unmount();
      await client.destroy();
    } finally {
      g.document = origDoc;
      g.window = origWin;
    }
  });

  test('unmounting ChatPanel revokes any staged object URLs and stops active typing indicator', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.createObjectURL = () => 'blob:leak-check-1';
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };

    try {
      const me = makePeer('p0', 'Alice');
      const { client, transport } = createClient({
        connectionState: 'connected',
        roomId: 'room-1',
        me,
        participants: { p0: me },
      });

      const chatPlugin = createChatPlugin({ autoLoadHistory: false });
      const ChatPanel = chatPlugin.panels![0]!.component;
      const harness = new InteractiveReactHarness();
      harness.render(
        <MeetingProvider client={client} plugins={[chatPlugin]}>
          <ChatPanel ctx={makePluginCtx(client, 'chat')} pluginId={chatPlugin.id} panelId="chat" />
        </MeetingProvider>,
      );

      // Stage via drag-and-drop and start typing
      const root = harness.find((f) => f.props['data-chat-panel'] === 'true')!;
      const imgFile = new File([new Uint8Array([9, 8, 7])], 'photo.webp', { type: 'image/webp' });
      (root.props.onDrop as (ev: any) => void)({
        preventDefault() {},
        dataTransfer: { types: ['Files'], files: [imgFile] },
      });
      const textarea = harness.find((f) => f.type === 'textarea')!;
      (textarea.props.onChange as (ev: any) => void)({ target: { value: 'Drafting…' } });
      await flushMicrotasks();

      // Unmount without sending -> object URL MUST be revoked and typing(false) sent!
      harness.unmount();
      await flushMicrotasks();

      expect(revoked).toEqual(['blob:leak-check-1']);
      expect(transport.requests).toContainEqual({
        action: 'chat.typing',
        data: { isTyping: false },
      });

      await client.destroy();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  test('createRecordingPlugin lets host choose Video + Audio or Audio only and passes { audioOnly } to recording.start', async () => {
    const host = makePeer('p0', 'Host', [...ALL_PERMISSIONS]);
    const { client, transport } = createClient({
      connectionState: 'connected',
      roomId: 'room-rec',
      me: host,
      participants: { p0: host },
      recording: { status: 'idle' },
    });

    const plugin = createRecordingPlugin({ requireConsent: true, audioOnly: false });
    const ToolbarComponent = plugin.toolbar![0]!.component!;
    expect(ToolbarComponent).toBeDefined();

    const harness = new InteractiveReactHarness();
    harness.render(
      <MeetingProvider client={client} plugins={[plugin]}>
        <ToolbarComponent ctx={makePluginCtx(client, null)} pluginId={plugin.id} />
      </MeetingProvider>,
    );

    // Open recording mode popover
    const trigger = harness.find((f) => f.props['data-toolbar-item'] === 'recording');
    expect(trigger).toBeDefined();
    (trigger!.props.onClick as () => void)();

    const menu = harness.find((f) => f.props['data-recording-menu'] === 'true');
    expect(menu).toBeDefined();
    expect(harness.textContent(menu)).toContain(defaultMeetLabels.recordingModeVideoAudio);
    expect(harness.textContent(menu)).toContain(defaultMeetLabels.recordingModeAudioOnly);

    // Choose Audio only -> passes { requireConsent: true, audioOnly: true }
    const audioOnlyBtn = harness.find((f) => f.props['data-recording-mode'] === 'audio-only');
    expect(audioOnlyBtn).toBeDefined();
    (audioOnlyBtn!.props.onClick as () => void)();
    await flushMicrotasks();

    expect(transport.requests).toContainEqual({
      action: 'recording.start',
      data: { requireConsent: true, audioOnly: true },
    });

    // Re-open menu and choose Video + Audio -> passes { requireConsent: true, audioOnly: false }
    (harness.find((f) => f.props['data-toolbar-item'] === 'recording')!.props.onClick as () => void)();
    const videoAudioBtn = harness.find((f) => f.props['data-recording-mode'] === 'video-audio');
    expect(videoAudioBtn).toBeDefined();
    (videoAudioBtn!.props.onClick as () => void)();
    await flushMicrotasks();

    expect(transport.requests).toContainEqual({
      action: 'recording.start',
      data: { requireConsent: true, audioOnly: false },
    });

    harness.unmount();
    await client.destroy();
  });
});

// ===========================================================================
// Host-worded text, ending for everyone, audio only
// ===========================================================================

type Props = Record<string, any>;

/** Renders the whole screen in a minimal page and hands over helpers to use it. */
async function withMeetingScreen(
  client: MeetClient,
  props: Props,
  run: (ui: {
    harness: InteractiveReactHarness;
    press: (attribute: string, value: string) => Promise<void>;
    has: (attribute: string, value: string) => boolean;
    text: () => string;
  }) => Promise<void>,
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const { document: origDoc, window: origWin } = g;
  const noListeners = { addEventListener() {}, removeEventListener() {} };
  g.document = { fullscreenEnabled: false, fullscreenElement: null, ...noListeners };
  g.window = noListeners;
  const harness = new InteractiveReactHarness();
  const find = (attribute: string, value: string) =>
    harness.find((f) => typeof f.type === 'string' && f.props[attribute] === value);
  try {
    harness.render(<MeetingScreen client={client} keyboardShortcuts={false} {...props} />);
    await flushMicrotasks();
    await run({
      harness,
      has: (attribute, value) => find(attribute, value) !== undefined,
      text: () => harness.textContent(),
      press: async (attribute, value) => {
        const target = find(attribute, value);
        if (!target) throw new Error(`Nothing with ${attribute}="${value}"`);
        (target.props.onClick as () => void)();
        await flushMicrotasks(20);
      },
    });
  } finally {
    harness.unmount();
    await client.destroy();
    g.document = origDoc;
    g.window = origWin;
  }
}

describe('MS-08: end for everyone', () => {
  const inCall = (permissions: ParticipantSnapshot['permissions']): Partial<MeetClientState> => {
    const me = makePeer('p0', 'Alice', permissions);
    return { connectionState: 'connected', roomId: 'room-1', me, participants: { p0: me } };
  };

  test('with room:close, the leave button offers both and ending asks first', async () => {
    const { client, transport } = createClient(inCall([...ALL_PERMISSIONS]));
    const closeRequests = () => transport.requests.filter((r) => r.action === 'moderator.closeRoom');
    let left = 0;
    await withMeetingScreen(client, { onLeave: () => void (left += 1) }, async (ui) => {
      expect(ui.has('data-control', 'end-for-everyone')).toBe(false);
      await ui.press('data-control', 'leave-menu');
      expect(ui.has('data-control', 'leave')).toBe(true);
      await ui.press('data-control', 'end-for-everyone');
      expect(ui.text()).toContain(defaultMeetLabels.endForEveryoneBody);
      expect(closeRequests()).toHaveLength(0);

      await ui.press('data-action', 'cancel');
      expect(ui.has('data-confirm-dialog', 'true')).toBe(false);
      expect(closeRequests()).toHaveLength(0);

      await ui.press('data-control', 'leave-menu');
      await ui.press('data-control', 'end-for-everyone');
      await ui.press('data-action', 'confirm');
      expect(ui.has('data-confirm-dialog', 'true')).toBe(false);
      expect(closeRequests()).toHaveLength(1);
      expect(left).toBe(1);
    });
  });

  test("a refusal keeps the call and shows the host's label", async () => {
    const transport = new RecordingTransport();
    transport.handler = (action) => {
      if (action === 'moderator.closeRoom') throw new MeetProtocolError('FORBIDDEN', 'Missing permission');
      return {};
    };
    const { client } = createClient(inCall([...ALL_PERMISSIONS]), transport);
    let left = 0;
    const props = { onLeave: () => void (left += 1), labels: { actionFailed: 'تعذر الإجراء' } };
    await withMeetingScreen(client, props, async (ui) => {
      await ui.press('data-control', 'leave-menu');
      await ui.press('data-control', 'end-for-everyone');
      await ui.press('data-action', 'confirm');
      expect(ui.text()).toContain('تعذر الإجراء');
      expect(ui.text()).not.toContain('Missing permission');
      expect(left).toBe(0);
    });
  });

  test('without room:close there is only leaving, in one press', async () => {
    const { client, transport } = createClient(inCall(['media:audio', 'room:moderate']));
    let left = 0;
    await withMeetingScreen(client, { onLeave: () => void (left += 1) }, async (ui) => {
      expect(ui.has('data-control', 'leave-menu')).toBe(false);
      await ui.press('data-control', 'leave');
      expect(left).toBe(1);
      expect(transport.requests.some((r) => r.action === 'moderator.closeRoom')).toBe(false);
    });
  });
});

describe("the host's own way to end a call", () => {
  const inCall = (): Partial<MeetClientState> => {
    const me = makePeer('p0', 'Alice', [...ALL_PERMISSIONS]);
    return {
      connectionState: 'connected',
      roomId: 'room-1',
      me,
      participants: { p0: me },
      encryptionActive: true,
    };
  };

  test('without End for everyone, leaving is one press', async () => {
    const { client, transport } = createClient(inCall());
    let left = 0;
    const props = { showEndForEveryone: false, onLeave: () => void (left += 1) };
    await withMeetingScreen(client, props, async (ui) => {
      expect(ui.has('data-control', 'leave-menu')).toBe(false);
      await ui.press('data-control', 'leave');
      expect(left).toBe(1);
      expect(transport.requests.some((r) => r.action === 'moderator.closeRoom')).toBe(false);
    });
  });

  test("the host's control takes the leave button's place, and null gives it back", async () => {
    const { client } = createClient(inCall());
    let ended = 0;
    const control = (
      <button type="button" data-host="end" onClick={() => void (ended += 1)}>
        End visit
      </button>
    );
    await withMeetingScreen(client, { leaveControl: control }, async (ui) => {
      expect(ui.has('data-control', 'host-leave')).toBe(true);
      expect(ui.has('data-control', 'leave-menu')).toBe(false);
      expect(ui.has('data-control', 'leave')).toBe(false);
      await ui.press('data-host', 'end');
      expect(ended).toBe(1);
    });
    const { client: other } = createClient(inCall());
    await withMeetingScreen(other, { leaveControl: null }, async (ui) => {
      expect(ui.has('data-control', 'host-leave')).toBe(false);
      expect(ui.has('data-control', 'leave-menu')).toBe(true);
    });
  });

  test('the shield shows unless the host turns it off', async () => {
    for (const hidden of [false, true]) {
      const { client } = createClient(inCall());
      await withMeetingScreen(client, hidden ? { showEncryption: false } : {}, async (ui) => {
        expect(ui.has('className', 'meet-header__shield')).toBe(!hidden);
      });
    }
  });
});

describe("MS-13: failures in the host's words", () => {
  const labels = {
    joinFailed: 'تعذر الانضمام',
    joinRoomFull: 'الزيارة ممتلئة',
    joinRoomLocked: 'الزيارة مقفلة',
    mediaActionFailed: 'تعذر تشغيل الجهاز',
  };

  test("joining: the SDK's error becomes the label, the host's own keeps its message", async () => {
    const failWith = async (error: Error) => {
      const { client } = createClient({ connectionState: 'idle' });
      let shown = '';
      const onJoin = async () => {
        throw error;
      };
      await withMeetingScreen(client, { labels, onJoin, prejoinPreview: false }, async (ui) => {
        await ui.press('data-action', 'join-meeting');
        shown = ui.text();
      });
      return shown;
    };
    const sdk = await failWith(new MeetProtocolError('INTERNAL_ERROR', 'session.join timed out'));
    expect(sdk).toContain('تعذر الانضمام');
    expect(sdk).not.toContain('timed out');
    const full = await failWith(new MeetProtocolError('ROOM_FULL', 'Room is full'));
    expect(full).toContain('الزيارة ممتلئة');
    expect(full).not.toContain('Room is full');
    expect(await failWith(new Error('الموعد لم يبدأ بعد'))).toContain('الموعد لم يبدأ بعد');
  });

  test('a join refused by the host server shows its words, before and after the call', async () => {
    const error = {
      code: 'UNAUTHORIZED' as const,
      message: 'انتهت الزيارة',
      details: { fromHost: true },
    };
    for (const connectionState of ['idle', 'ended'] as const) {
      const fromHost = createClient({ connectionState, error, endedReason: 'UNAUTHORIZED' }).client;
      await withMeetingScreen(fromHost, { labels, prejoinPreview: false }, async (ui) => {
        expect(ui.text()).toContain('انتهت الزيارة');
      });
      const fromSdk = createClient({
        connectionState,
        error: { code: 'UNAUTHORIZED', message: 'Invalid join token' },
        endedReason: 'UNAUTHORIZED',
      }).client;
      await withMeetingScreen(fromSdk, { labels, prejoinPreview: false }, async (ui) => {
        expect(ui.text()).toContain('تعذر الانضمام');
        expect(ui.text()).not.toContain('Invalid join token');
      });
    }
  });

  test('a locked room says so, before and after the join screen', async () => {
    for (const connectionState of ['idle', 'ended'] as const) {
      const { client } = createClient({
        connectionState,
        error: { code: 'ROOM_LOCKED', message: 'Room is locked' },
        endedReason: 'ROOM_LOCKED',
      });
      await withMeetingScreen(client, { labels, prejoinPreview: false }, async (ui) => {
        expect(ui.text()).toContain('الزيارة مقفلة');
        expect(ui.text()).not.toContain('Room is locked');
      });
    }
  });

  test('a camera the browser refuses says so in the labels', async () => {
    const me = makePeer('p0', 'Alice');
    const { client } = createClient({ connectionState: 'connected', me, participants: { p0: me } });
    client.enableCam = async () => {
      throw new DOMException('Permission denied', 'NotAllowedError');
    };
    await withMeetingScreen(client, { labels: { cameraBlocked: 'الكاميرا محظورة' } }, async (ui) => {
      await ui.press('data-control', 'cam');
      expect(ui.text()).toContain('الكاميرا محظورة');
      expect(ui.text()).not.toContain('Permission denied');
    });
  });

  test('someone reconnecting in the waiting room is shown as away and cannot be admitted', async () => {
    const me = makePeer('p0', 'Alice');
    const waiting = makePeer('w1', 'Sam', []);
    const { client } = createClient({
      connectionState: 'connected',
      me,
      participants: { p0: me },
      lobbyPeers: { w1: { ...waiting, away: true } },
    });
    const plugin = createParticipantsPlugin();
    const Panel = plugin.panels![0]!.component;
    const harness = new InteractiveReactHarness();
    harness.render(
      <MeetingProvider client={client} plugins={[plugin]}>
        <Panel ctx={makePluginCtx(client, 'participants')} pluginId={plugin.id} panelId="participants" />
      </MeetingProvider>,
    );
    const admit = () => harness.find((f) => f.props['data-action'] === 'lobby-admit')!.props;
    expect(admit().disabled).toBe(true);
    expect(harness.textContent()).toContain(defaultMeetLabels.reconnecting);
    client.store.setState((prev) => ({ ...prev, lobbyPeers: { w1: waiting } }));
    expect(admit().disabled).toBe(false);
    expect(harness.textContent()).not.toContain(defaultMeetLabels.reconnecting);
    harness.unmount();
    await client.destroy();
  });
});

describe('MS-11 and MS-12: chat files and times', () => {
  async function chatPanel(
    ui: { formatters?: MeetFormatters; labels?: Partial<MeetLabels> },
    uploadError?: Error,
  ) {
    const transport = new RecordingTransport();
    transport.handler = (action) =>
      action === 'chat.requestUpload'
        ? {
            fileId: 'f1',
            storageKey: 'k',
            uploadUrl: 'https://files.example.test/f1',
            method: 'PUT',
            headers: {},
            expiresAt: Date.now() + 60_000,
          }
        : {};
    const me = makePeer('p0', 'Alice');
    const { client } = createClient(
      {
        connectionState: 'connected',
        roomId: 'room-1',
        me,
        participants: { p0: me },
        messages: [
          {
            messageId: 'm1',
            roomId: 'room-1',
            senderPeerId: 'p1',
            senderParticipantId: 'user-p1',
            senderDisplayName: 'Sam',
            text: 'hello',
            attachments: [
              {
                fileId: 'f0',
                fileName: 'scan.pdf',
                mimeType: 'application/pdf',
                size: 42_000,
                storageKey: 'k0',
                uploadedBy: 'user-p1',
                uploadedAt: 1700000000000,
              },
            ],
            createdAt: 1700000000000,
          },
        ],
      },
      transport,
      uploadError,
    );
    const plugin = createChatPlugin({ autoLoadHistory: false });
    const ChatPanel = plugin.panels![0]!.component;
    const harness = new InteractiveReactHarness();
    harness.render(
      <MeetThemeProvider {...ui}>
        <MeetingProvider client={client} plugins={[plugin]}>
          <ChatPanel ctx={makePluginCtx(client, 'chat')} pluginId={plugin.id} panelId="chat" />
        </MeetingProvider>
      </MeetThemeProvider>,
    );
    const sendFile = async () => {
      const file = new File([new Uint8Array([1])], 'virus.exe', { type: 'application/x-msdownload' });
      (harness.find((f) => f.type === 'textarea')!.props.onPaste as (ev: unknown) => void)({
        preventDefault() {},
        clipboardData: { files: [file], items: [] },
      });
      (harness.find((f) => f.type === 'form')!.props.onSubmit as (ev: unknown) => void)({
        preventDefault() {},
      });
      await flushMicrotasks(30);
      return {
        alert: harness.textContent(harness.find((f) => f.props.role === 'alert')),
        card: harness.textContent(harness.find((f) => 'data-upload-id' in f.props)),
      };
    };
    const close = async () => {
      harness.unmount();
      await client.destroy();
    };
    return { harness, sendFile, close };
  }

  const refusal = new UploadRejectedError(
    415,
    JSON.stringify({ code: 'file_type_not_allowed', message: 'نوع الملف غير مسموح' }),
  );

  test("a refused file shows the host's reason, or its label, never the raw answer", async () => {
    const uploadError = (e: UploadRejectedError) => (e.data as { message?: string } | undefined)?.message;
    const labels = { chatUploadFailed: 'تعذر رفع الملف', chatUploadFailedStatus: 'فشل' };

    const explained = await chatPanel({ labels, formatters: { uploadError } }, refusal);
    expect(await explained.sendFile()).toMatchObject({
      alert: expect.stringContaining('نوع الملف غير مسموح'),
      card: expect.stringContaining('نوع الملف غير مسموح'),
    });
    await explained.close();

    const labelled = await chatPanel({ labels }, refusal);
    const shown = await labelled.sendFile();
    expect(shown.alert).toContain('تعذر رفع الملف');
    expect(shown.card).toContain('فشل');
    expect(shown.alert + shown.card).not.toMatch(/HTTP|415|file_type/);
    await labelled.close();
  });

  test('MS-19: a failed upload can be taken away', async () => {
    const panel = await chatPanel({}, refusal);
    await panel.sendFile();
    const card = () => panel.harness.find((f) => 'data-upload-id' in f.props);
    expect(card()).toBeDefined();
    const remove = formatMeetLabel(defaultMeetLabels.chatRemoveAttachment, { file: 'virus.exe' });
    const buttons = panel.harness.findAll(
      (f) => f.type === 'button' && f.props['aria-label'] === remove,
    );
    (buttons[0]!.props.onClick as () => void)();
    await flushMicrotasks(20);
    expect(card()).toBeUndefined();
    await panel.close();
  });

  test("times and sizes go through the host's formatters", async () => {
    const plain = await chatPanel({});
    expect(plain.harness.textContent()).toContain('41.0 KB');
    await plain.close();

    const formatted = await chatPanel({
      formatters: {
        time: (ts) => `الساعة ${new Date(ts).toISOString().slice(11, 16)}`,
        fileSize: (bytes) => `${Math.round(bytes / 1024)} ك.ب`,
      },
    });
    const text = formatted.harness.textContent();
    expect(text).toContain('الساعة 22:13');
    expect(text).toContain('41 ك.ب');
    expect(text).not.toContain('KB');
    await formatted.close();
  });
});

describe('MS-03 and MS-04 on the call screen', () => {
  test('the banner says why there is no video, and brings it back', async () => {
    const me = makePeer('p0', 'Alice');
    const { client } = createClient({
      connectionState: 'connected',
      roomId: 'room-1',
      me,
      participants: { p0: me },
    });
    await withMeetingScreen(client, {}, async (ui) => {
      expect(ui.has('data-low-data-banner', 'true')).toBe(false);
      client.store.setState((prev) => ({
        ...prev,
        audioOnly: { active: true, reason: 'network' as const },
      }));
      expect(ui.has('data-audio-only-reason', 'network')).toBe(true);
      expect(ui.text()).toContain(defaultMeetLabels.audioOnlyBanner);
      expect(ui.has('data-audio-only', 'true')).toBe(true);
    });
    const chosen = createClient({
      connectionState: 'connected',
      roomId: 'room-1',
      me,
      participants: { p0: me },
    }).client;
    await chosen.setAudioOnly(true);
    await withMeetingScreen(chosen, {}, async (ui) => {
      expect(ui.has('data-audio-only-reason', 'user')).toBe(true);
      expect(ui.text()).not.toContain(defaultMeetLabels.audioOnlyBanner);
      await ui.press('data-action', 'resume-video');
      expect(chosen.getSnapshot().audioOnly.active).toBe(false);
      expect(ui.has('data-low-data-banner', 'true')).toBe(false);
    });
  });

  test('an automatic recording has no stop button, whatever the permissions', async () => {
    const me = makePeer('p0', 'Alice');
    const recording = { status: 'recording' as const, recordingId: 'rec-1' };
    const { client } = createClient({
      connectionState: 'connected',
      me,
      participants: { p0: me },
      recording: { ...recording, automatic: true },
    });
    await withMeetingScreen(client, {}, async (ui) => {
      expect(ui.has('data-toolbar-item', 'recording')).toBe(false);
      expect(ui.has('data-recording-badge', 'recording')).toBe(true);
      client.store.setState((prev) => ({ ...prev, recording }));
      expect(ui.has('data-toolbar-item', 'recording')).toBe(true);
    });
  });
});

describe('MS-18: the host decides what the call screen shows', () => {
  const inCall = (extra: Partial<MeetClientState> = {}): Partial<MeetClientState> => {
    const me = makePeer('p0', 'Alice');
    return { connectionState: 'connected', roomId: 'room-1', me, participants: { p0: me }, ...extra };
  };

  test('the clock follows the session, or is not there at all, during and after the call', async () => {
    const running = createClient(inCall()).client;
    const sessionStartedAt = new Date(Date.now() - 754_000);
    await withMeetingScreen(running, { sessionStartedAt }, async (ui) => {
      expect(ui.text()).toMatch(/12:3[45]/);
    });

    const hidden = createClient(inCall()).client;
    await withMeetingScreen(hidden, { showCallTimer: false }, async (ui) => {
      expect(ui.has('role', 'timer')).toBe(false);
      hidden.store.setState((prev) => ({ ...prev, connectionState: 'ended' as const }));
      await flushMicrotasks(20);
      expect(ui.has('data-slot-container', 'postcall')).toBe(true);
      expect(ui.text()).not.toContain(defaultMeetLabels.duration);
    });
  });

  test('a panel marked as not closable has no close button', async () => {
    const panelPlugin = (closable?: boolean): MeetingPlugin => ({
        id: 'host:record',
        panels: [
          {
            id: 'record',
            title: 'Record',
            component: () => <p>Notes</p>,
            ...(closable === undefined ? {} : { closable }),
          },
        ],
        toolbar: [
          {
            id: 'record',
            label: 'Record',
            placement: 'primary',
            order: 1,
            onPress: (ctx) => ctx.commands.openPanel('record'),
          },
        ],
      });
    for (const [closable, expected] of [[undefined, true], [false, false]] as const) {
      const { client } = createClient(inCall());
      await withMeetingScreen(client, { plugins: [panelPlugin(closable)] }, async (ui) => {
        await ui.press('data-toolbar-item', 'record');
        expect(ui.text()).toContain('Notes');
        expect(ui.has('aria-label', defaultMeetLabels.closePanel)).toBe(expected);
      });
    }
  });

  test('buttons announce their key only when it works', async () => {
    for (const keyboardShortcuts of [true, false]) {
      const { client } = createClient(inCall());
      await withMeetingScreen(client, { keyboardShortcuts }, async (ui) => {
        expect(ui.has('aria-keyshortcuts', 'M')).toBe(keyboardShortcuts);
        expect(ui.has('aria-keyshortcuts', 'V')).toBe(keyboardShortcuts);
        expect(ui.has('aria-keyshortcuts', 'C')).toBe(keyboardShortcuts);
      });
    }
  });
});

describe('MS-23: someone whose connection dropped', () => {
  test('their tile says so instead of a still picture, until they are back', async () => {
    const me = makePeer('p0', 'Alice');
    const other = makePeer('p1', 'Sam');
    const { client } = createClient({
      connectionState: 'connected',
      roomId: 'room-1',
      me,
      participants: { p0: me, p1: other },
    });
    const setAway = (away: boolean) =>
      client.store.setState((prev) => ({
        ...prev,
        participants: { ...prev.participants, p1: away ? { ...other, away } : other },
      }));
    await withMeetingScreen(client, { labels: { connectionLost: 'انقطع' } }, async (ui) => {
      expect(ui.has('data-away', 'true')).toBe(false);
      setAway(true);
      await flushMicrotasks(20);
      expect(ui.has('data-away', 'true')).toBe(true);
      expect(ui.has('aria-label', 'Sam, انقطع')).toBe(true);
      setAway(false);
      await flushMicrotasks(20);
      expect(ui.has('data-away', 'true')).toBe(false);
      expect(ui.text()).not.toContain('انقطع');
    });
  });
});
