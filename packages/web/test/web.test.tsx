import { describe, expect, test } from 'bun:test';
import {
  Component,
  Fragment,
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MeetClient,
  createInitialMeetState,
  type MeetClientState,
  type MediaDeviceLike,
  type MediaStreamLike,
  type SignalingConnectionState,
  type SignalingTransport,
} from '@scriptechn/meet-client-core';
import {
  ALL_PERMISSIONS,
  type ChatMessage,
  type ClientAction,
  type ParticipantSnapshot,
} from '@scriptechn/meet-protocol';
import {
  createInitialPanelState,
  createMeetingCommands,
  reducePanelState,
  resolvePanels,
  resolveSlotEntries,
  resolveToolbarItems,
  type MeetingPlugin,
  type MeetingPluginContext,
} from '@scriptechn/meet-react-core';
import {
  MeetingProvider,
  MeetingScreen,
  PluginErrorBoundary,
  SidePanelDrawer,
  VideoTile,
  WebPluginErrorFallback,
  createBuiltInPlugins,
  createChatPlugin,
  createParticipantsPlugin,
  createRecordingPlugin,
  createWebMediaAdapter,
  type NetworkInformationLike,
  type WebNavigatorLike,
  type WebWindowLike,
} from '../src/index.js';

// --- Test Helpers ---

class StubTransport implements SignalingTransport {
  state: SignalingConnectionState = 'connected';
  readonly requests: Array<{ action: ClientAction; data: unknown }> = [];

  async connect(): Promise<void> {
    this.state = 'connected';
  }
  async request<T = unknown>(action: ClientAction, data: unknown = {}): Promise<T> {
    this.requests.push({ action, data });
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

function makeParticipant(
  overrides: Partial<ParticipantSnapshot> & { peerId: string; displayName: string },
): ParticipantSnapshot {
  return {
    participantId: overrides.participantId ?? `user-${overrides.peerId}`,
    permissions: overrides.permissions ?? ['media:audio', 'media:video', 'chat:send'],
    joinedAt: overrides.joinedAt ?? 1700000000000,
    ...overrides,
  };
}

function createClientWithState(patch: Partial<MeetClientState>): {
  client: MeetClient;
  transport: StubTransport;
} {
  const transport = new StubTransport();
  const client = new MeetClient({
    transport,
    heartbeatIntervalMs: 0,
    enableEncryption: false,
  });
  client.store.setState((prev) => ({
    ...prev,
    ...patch,
  }));
  return { client, transport };
}

function makeContextForClient(
  client: MeetClient,
  activePanelId: string | null = null,
  metadata: Record<string, unknown> = {},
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
    state: client.getSnapshot(),
    metadata,
    commands,
    events: { on: client.on.bind(client) },
    messages: {
      send: client.sendPluginMessage.bind(client),
      on: client.onPluginMessage.bind(client),
    },
  };
}

function makeFakeStream(id: string): MediaStreamLike {
  return {
    id,
    getTracks: () => [],
    getAudioTracks: () => [],
    getVideoTracks: () => [],
  };
}

/**
 * Evaluates a `PluginErrorBoundary` element tree synchronously (exercising `getDerivedStateFromError`
 * and `componentDidCatch`) and renders the resulting fallback with `renderToStaticMarkup`.
 */
function renderBoundaryWithFallbackToMarkup(element: ReactElement): string {
  function resolveNode(node: ReactNode): ReactNode {
    if (node === null || node === undefined || typeof node === 'boolean') return node;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map(resolveNode);
    if (!isValidElement(node)) return node;

    const el = node as ReactElement<Record<string, unknown>>;
    if (el.type === Fragment) {
      return resolveNode(el.props.children as ReactNode);
    }

    if (typeof el.type === 'function') {
      const maybeClass = el.type as unknown as {
        prototype?: { isReactComponent?: unknown };
        getDerivedStateFromError?: (err: Error) => Record<string, unknown>;
        new (props: Record<string, unknown>): Component<
          Record<string, unknown>,
          Record<string, unknown>
        >;
      };

      if (maybeClass.prototype?.isReactComponent) {
        const instance = new maybeClass(el.props);
        try {
          return resolveNode(instance.render());
        } catch (err) {
          if (maybeClass.getDerivedStateFromError) {
            const error = err instanceof Error ? err : new Error(String(err));
            instance.state = { ...instance.state, ...maybeClass.getDerivedStateFromError(error) };
            instance.componentDidCatch?.(error, { componentStack: '\n    at ThrowingPlugin' });
            return resolveNode(instance.render());
          }
          throw err;
        }
      }
      // Execute stateless function components only if they don't use hooks, else let SSR handle them
      try {
        const out = (el.type as (p: Record<string, unknown>) => ReactNode)(el.props);
        return resolveNode(out);
      } catch (err) {
        if (err instanceof Error && err.message.includes('Invalid hook call')) {
          return el;
        }
        throw err;
      }
    }

    if (el.props.children !== undefined) {
      const nextChildren = resolveNode(el.props.children as ReactNode);
      if (Array.isArray(nextChildren)) {
        return cloneElement(el, undefined, ...nextChildren);
      }
      return cloneElement(el, undefined, nextChildren);
    }

    return el;
  }

  return renderToStaticMarkup(resolveNode(element) as ReactElement);
}

// --- Tests ---

describe('createWebMediaAdapter', () => {
  test('wraps navigator.mediaDevices, createMediaStream, and observes connection.change + window.online', async () => {
    const connListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();

    const fakeConnection: NetworkInformationLike = {
      effectiveType: '4g',
      addEventListener(type, fn) {
        let set = connListeners.get(type);
        if (!set) {
          set = new Set();
          connListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        connListeners.get(type)?.delete(fn);
      },
    };

    const fakeWindow: WebWindowLike = {
      addEventListener(type, fn) {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
    };

    const gumCalls: MediaStreamConstraints[] = [];
    const gdmCalls: unknown[] = [];
    const fakeStream = makeFakeStream('stream-web-1') as unknown as MediaStream;

    const fakeNavigator: WebNavigatorLike = {
      connection: fakeConnection,
      mediaDevices: {
        async getUserMedia(constraints = {}) {
          gumCalls.push(constraints);
          return fakeStream;
        },
        async getDisplayMedia(constraints) {
          gdmCalls.push(constraints);
          return fakeStream;
        },
        async enumerateDevices() {
          return [
            {
              deviceId: 'mic-1',
              kind: 'audioinput',
              label: 'Studio Mic',
              groupId: 'g1',
              toJSON: () => ({}),
            } as MediaDeviceInfo,
            {
              deviceId: 'cam-1',
              kind: 'videoinput',
              label: 'FaceTime HD',
              groupId: 'g2',
              toJSON: () => ({}),
            } as MediaDeviceInfo,
          ];
        },
      },
    };

    const adapter = createWebMediaAdapter({
      navigator: fakeNavigator,
      window: fakeWindow,
    });

    const userStream = await adapter.getUserMedia({ audio: true, video: true });
    expect(userStream.id).toBe('stream-web-1');
    expect(gumCalls).toEqual([{ audio: true, video: true }]);

    const displayStream = await adapter.getDisplayMedia!({ video: true });
    expect(displayStream.id).toBe('stream-web-1');
    expect(gdmCalls.length).toBe(1);

    const devices = await adapter.enumerateDevices!();
    expect(devices.map((d) => `${d.kind}:${d.label}`)).toEqual([
      'audioinput:Studio Mic',
      'videoinput:FaceTime HD',
    ]);

    const customStream = adapter.createMediaStream([
      { id: 't1', kind: 'video', enabled: true, stop() {} },
    ]);
    expect(customStream.getVideoTracks().length).toBe(1);

    // Proactive ICE restart network change observation
    let changes = 0;
    const unsubscribe = adapter.observeNetworkChange!(() => {
      changes += 1;
    });

    for (const fn of connListeners.get('change') ?? []) fn();
    expect(changes).toBe(1);

    for (const fn of winListeners.get('online') ?? []) fn();
    expect(changes).toBe(2);

    unsubscribe();
    expect(connListeners.get('change')?.size ?? 0).toBe(0);
    expect(winListeners.get('online')?.size ?? 0).toBe(0);

    for (const fn of connListeners.get('change') ?? []) fn();
    for (const fn of winListeners.get('online') ?? []) fn();
    expect(changes).toBe(2);
  });
});

describe('Built-in plugins: chat, participants, recording & permission gating', () => {
  test('createBuiltInPlugins toggles individual plugins cleanly', () => {
    const all = createBuiltInPlugins();
    expect(all.map((p) => p.id)).toEqual([
      'builtin:chat',
      'builtin:participants',
      'builtin:recording',
    ]);

    const withoutChat = createBuiltInPlugins({ chat: false });
    expect(withoutChat.map((p) => p.id)).toEqual([
      'builtin:participants',
      'builtin:recording',
    ]);
  });

  test('createChatPlugin tracks unread badge, renders messages/uploads/cancel, and enforces chat:file permission', async () => {
    const me = makeParticipant({
      peerId: 'peer-doc',
      displayName: 'Dr. Chen',
      role: 'doctor',
      permissions: [...ALL_PERMISSIONS],
    });

    const msg: ChatMessage = {
      messageId: 'm-1',
      roomId: 'visit-101',
      senderPeerId: 'peer-pat',
      senderParticipantId: 'pat-1',
      senderDisplayName: 'Alex Rivera',
      text: 'Uploaded my lab PDF',
      attachments: [
        {
          fileId: 'file-1',
          fileName: 'bloodwork.pdf',
          mimeType: 'application/pdf',
          size: 42_000,
          storageKey: 'meet/visit-101/files/file-1/bloodwork.pdf',
          uploadedBy: 'pat-1',
          uploadedAt: 1700000010000,
        },
      ],
      createdAt: 1700000010000,
    };

    const { client } = createClientWithState({
      connectionState: 'connected',
      roomId: 'visit-101',
      encryptionActive: true,
      me,
      participants: { [me.peerId]: me },
      messages: [msg],
      uploads: {
        upl_1: {
          uploadId: 'upl_1',
          fileName: 'xray-scan.png',
          mimeType: 'image/png',
          size: 100_000,
          progress: 0.45,
          loadedBytes: 45_000,
          status: 'uploading',
          cancel: () => {},
        },
      },
    });

    const chatPlugin = createChatPlugin({ autoLoadHistory: false });
    expect(chatPlugin.panels?.[0]?.keepMounted).toBe(true);

    // Unread badge = 1 while panel is closed
    const closedCtx = makeContextForClient(client, null);
    const toolbarClosed = resolveToolbarItems([chatPlugin], closedCtx);
    expect(toolbarClosed.primary[0]?.badgeValue).toBe(1);

    // Unread badge clears when chat panel is active
    const openCtx = makeContextForClient(client, 'chat');
    const toolbarOpen = resolveToolbarItems([chatPlugin], openCtx);
    expect(toolbarOpen.primary[0]?.badgeValue).toBeNull();

    // Render chat panel HTML with encrypted indicator, attachment, upload progress & cancel button
    const ChatPanel = chatPlugin.panels![0]!.component;
    const html = renderToStaticMarkup(
      <MeetingProvider client={client} plugins={[chatPlugin]}>
        <ChatPanel ctx={openCtx} pluginId={chatPlugin.id} panelId="chat" />
      </MeetingProvider>,
    );
    expect(html).toContain('Encrypted (AES-256-GCM)');
    expect(html).toContain('Uploaded my lab PDF');
    expect(html).toContain('bloodwork.pdf');
    expect(html).toContain('xray-scan.png');
    expect(html).toContain('45%');
    expect(html).toContain('Cancel');
    expect(html).toContain('aria-label="Attach file"');

    // Without chat:file permission, file picker is omitted
    client.store.setState({
      me: { ...me, permissions: ['chat:send'] },
    });
    const restrictedHtml = renderToStaticMarkup(
      <MeetingProvider client={client} plugins={[chatPlugin]}>
        <ChatPanel ctx={makeContextForClient(client, 'chat')} pluginId={chatPlugin.id} panelId="chat" />
      </MeetingProvider>,
    );
    expect(restrictedHtml).not.toContain('aria-label="Attach file"');

    await client.destroy();
  });

  test('createParticipantsPlugin gates lobby admit/reject, room lock, and moderator controls by permissions', async () => {
    const doctor = makeParticipant({
      peerId: 'peer-doc',
      displayName: 'Dr. Chen',
      role: 'doctor',
      permissions: [...ALL_PERMISSIONS],
    });
    const patient = makeParticipant({
      peerId: 'peer-pat',
      displayName: 'Alex Rivera',
      role: 'patient',
      permissions: ['media:audio', 'media:video', 'chat:send'],
    });
    const lobbyGuest = makeParticipant({
      peerId: 'peer-guest',
      displayName: 'Caregiver Pat',
      role: 'guest',
      permissions: ['media:audio'],
    });

    const plugin = createParticipantsPlugin();
    const Panel = plugin.panels![0]!.component;

    // Doctor sees Lock Room, Lobby Admit/Reject, and Moderator Mute/Stop Video/Kick
    const { client: docClient } = createClientWithState({
      connectionState: 'connected',
      roomId: 'visit-101',
      me: doctor,
      participants: { [doctor.peerId]: doctor, [patient.peerId]: patient },
      lobbyPeers: { [lobbyGuest.peerId]: lobbyGuest },
    });

    const docHtml = renderToStaticMarkup(
      <MeetingProvider client={docClient} plugins={[plugin]}>
        <Panel ctx={makeContextForClient(docClient, 'participants')} pluginId={plugin.id} panelId="participants" />
      </MeetingProvider>,
    );
    expect(docHtml).toContain('data-action="toggle-room-lock"');
    expect(docHtml).toContain('Waiting Room');
    expect(docHtml).toContain('Caregiver Pat');
    expect(docHtml).toContain('data-action="lobby-admit"');
    expect(docHtml).toContain('data-action="lobby-reject"');
    expect(docHtml).toContain('data-action="moderate-mute"');
    expect(docHtml).toContain('data-action="moderate-stop-video"');
    expect(docHtml).toContain('data-action="moderate-kick"');

    // Patient does NOT see Lock Room, Waiting Room controls, or Moderator controls
    const { client: patClient } = createClientWithState({
      connectionState: 'connected',
      roomId: 'visit-101',
      me: patient,
      participants: { [doctor.peerId]: doctor, [patient.peerId]: patient },
      lobbyPeers: { [lobbyGuest.peerId]: lobbyGuest },
    });

    const patHtml = renderToStaticMarkup(
      <MeetingProvider client={patClient} plugins={[plugin]}>
        <Panel ctx={makeContextForClient(patClient, 'participants')} pluginId={plugin.id} panelId="participants" />
      </MeetingProvider>,
    );
    expect(patHtml).toContain('Dr. Chen');
    expect(patHtml).toContain('Alex Rivera (You)');
    expect(patHtml).not.toContain('data-action="toggle-room-lock"');
    expect(patHtml).not.toContain('data-action="lobby-admit"');
    expect(patHtml).not.toContain('data-action="moderate-kick"');

    await docClient.destroy();
    await patClient.destroy();
  });

  test('createRecordingPlugin gates Record toolbar button, renders Recording Consent Gate banner, and wires consent response', async () => {
    const doctor = makeParticipant({
      peerId: 'peer-doc',
      displayName: 'Dr. Chen',
      role: 'doctor',
      permissions: [...ALL_PERMISSIONS],
    });
    const patient = makeParticipant({
      peerId: 'peer-pat',
      displayName: 'Alex Rivera',
      role: 'patient',
      permissions: ['media:audio', 'media:video', 'chat:send'],
    });

    const plugin = createRecordingPlugin();

    // 1. Toolbar visibility gated by recording:control
    const { client: docClient } = createClientWithState({
      connectionState: 'connected',
      me: doctor,
      participants: { [doctor.peerId]: doctor, [patient.peerId]: patient },
      recording: { status: 'recording', recordingId: 'rec-1' },
    });
    expect(resolveToolbarItems([plugin], makeContextForClient(docClient)).primary.length).toBe(1);

    // Active red Recording indicator in header.end
    const headerSlots = resolveSlotEntries([plugin], 'header.end', makeContextForClient(docClient));
    expect(headerSlots.length).toBe(1);
    const HeaderBadge = headerSlots[0]!.component;
    const badgeHtml = renderToStaticMarkup(
      <MeetingProvider client={docClient} plugins={[plugin]}>
        <HeaderBadge ctx={makeContextForClient(docClient)} pluginId={plugin.id} slotId="header.end" />
      </MeetingProvider>,
    );
    expect(badgeHtml).toContain('data-recording-badge="recording"');
    expect(badgeHtml).toContain('Recording');

    // 2. Patient has NO Record toolbar button, but DOES see Recording Consent Gate in banner.top
    const { client: patClient, transport: patTransport } = createClientWithState({
      connectionState: 'connected',
      me: patient,
      participants: { [doctor.peerId]: doctor, [patient.peerId]: patient },
      recording: {
        status: 'consent_pending',
        recordingId: 'rec-consent-42',
        consent: {
          recordingId: 'rec-consent-42',
          required: true,
          requestedBy: doctor.peerId,
          requestedAt: 1700000020000,
          responses: { [doctor.peerId]: 'accepted' },
        },
      },
    });
    expect(resolveToolbarItems([plugin], makeContextForClient(patClient)).primary.length).toBe(0);

    const patCtx = makeContextForClient(patClient);
    const bannerSlots = resolveSlotEntries([plugin], 'banner.top', patCtx);
    expect(bannerSlots.length).toBe(1);

    const ConsentBanner = bannerSlots[0]!.component;
    const bannerHtml = renderToStaticMarkup(
      <MeetingProvider client={patClient} plugins={[plugin]}>
        <ConsentBanner ctx={patCtx} pluginId={plugin.id} slotId="banner.top" />
      </MeetingProvider>,
    );
    expect(bannerHtml).toContain('data-recording-consent-banner="true"');
    expect(bannerHtml).toContain('Recording Consent Required');
    expect(bannerHtml).toContain('Dr. Chen requested to record');
    expect(bannerHtml).toContain('data-consent-action="accept"');
    expect(bannerHtml).toContain('data-consent-action="decline"');

    // Verify respondRecordingConsent command sends recording.respondConsent RPC
    await patCtx.commands.respondRecordingConsent('rec-consent-42', 'accepted');
    expect(patTransport.requests).toContainEqual({
      action: 'recording.respondConsent',
      data: { recordingId: 'rec-consent-42', decision: 'accepted' },
    });

    await docClient.destroy();
    await patClient.destroy();
  });
});

describe('keepMounted panel persistence in SidePanelDrawer', () => {
  test('keeps previously opened keepMounted:true panel mounted via display:none while another panel is active or drawer is closed', async () => {
    const doctor = makeParticipant({
      peerId: 'peer-doc',
      displayName: 'Dr. Chen',
      role: 'doctor',
      permissions: [...ALL_PERMISSIONS],
    });
    const { client } = createClientWithState({
      connectionState: 'connected',
      me: doctor,
      participants: { [doctor.peerId]: doctor },
    });

    const rxPlugin: MeetingPlugin = {
      id: 'telemed:rx',
      panels: [
        {
          id: 'e-prescription',
          title: 'e-Prescription',
          width: 400,
          keepMounted: true,
          order: 1,
          component: () => <div data-rx-draft="amoxicillin-500mg">Draft: Amoxicillin 500mg</div>,
        },
      ],
    };

    const chatPlugin = createChatPlugin({ autoLoadHistory: false });
    const plugins = [rxPlugin, chatPlugin];

    // Open e-prescription -> switch to chat -> both stay mounted!
    let panelState = createInitialPanelState();
    panelState = reducePanelState(panelState, { type: 'open', panelId: 'e-prescription' });
    panelState = reducePanelState(panelState, { type: 'open', panelId: 'chat' });

    const ctx = makeContextForClient(client, panelState.activePanelId);
    const resolved = resolvePanels(plugins, ctx, panelState);
    const mounted = resolved.filter((p) => p.isMounted);
    const active = resolved.find((p) => p.isActive) ?? null;

    expect(mounted.map((p) => p.id)).toEqual(['e-prescription', 'chat']);
    expect(active?.id).toBe('chat');

    const html = renderToStaticMarkup(
      <MeetingProvider client={client} plugins={plugins}>
        <SidePanelDrawer
          panels={resolved}
          mountedPanels={mounted}
          activePanel={active}
          pluginContext={ctx}
          onSelectPanel={() => {}}
          onClosePanel={() => {}}
        />
      </MeetingProvider>,
    );

    // e-prescription stays mounted in DOM with display:none & hidden while chat is active
    expect(html).toContain('data-panel-id="e-prescription"');
    expect(html).toContain('data-panel-active="false"');
    expect(html).toContain('data-rx-draft="amoxicillin-500mg"');
    expect(html).toContain('data-panel-id="chat"');
    expect(html).toContain('data-panel-active="true"');

    // Close drawer completely -> e-prescription STILL kept mounted inside hidden drawer!
    panelState = reducePanelState(panelState, { type: 'close' });
    const closedResolved = resolvePanels(plugins, makeContextForClient(client, null), panelState);
    const closedMounted = closedResolved.filter((p) => p.isMounted);
    const closedHtml = renderToStaticMarkup(
      <MeetingProvider client={client} plugins={plugins}>
        <SidePanelDrawer
          panels={closedResolved}
          mountedPanels={closedMounted}
          activePanel={null}
          pluginContext={makeContextForClient(client, null)}
          onSelectPanel={() => {}}
          onClosePanel={() => {}}
        />
      </MeetingProvider>,
    );
    expect(closedHtml).toContain('data-drawer-open="false"');
    expect(closedHtml).toContain('data-rx-draft="amoxicillin-500mg"');

    await client.destroy();
  });
});

describe('MeetingScreen SSR smoke tests & PluginErrorBoundary isolation', () => {
  test('renders MeetingScreen cleanly across prejoin, lobby, connected (with Telemedicine plugins), and postcall states', async () => {
    const doctor = makeParticipant({
      peerId: 'peer-doc',
      displayName: 'Dr. Sarah Chen',
      role: 'doctor',
      permissions: [...ALL_PERMISSIONS],
    });
    const patient = makeParticipant({
      peerId: 'peer-pat',
      displayName: 'Alex Rivera',
      role: 'patient',
      permissions: ['media:audio', 'media:video', 'chat:send'],
    });

    const telemedPlugin: MeetingPlugin = {
      id: 'telemed:suite',
      toolbar: [
        {
          id: 'rx-pad',
          label: 'Rx Pad',
          placement: 'primary',
          order: 40,
          onPress: () => {},
        },
        {
          id: 'export-soap',
          label: 'Export SOAP Note',
          placement: 'overflow',
          order: 10,
          onPress: () => {},
        },
      ],
      slots: {
        'prejoin.content': [
          {
            id: 'consent-check',
            component: () => <label>Telehealth Informed Consent</label>,
          },
        ],
        'lobby.content': [
          {
            id: 'clinic-welcome',
            component: () => <div>PulseCare Virtual Waiting Room</div>,
          },
        ],
        'header.start': [
          {
            id: 'clinic-tag',
            component: () => <span>Cardiology Consult</span>,
          },
        ],
        'header.center': [
          {
            id: 'visit-id-tag',
            component: () => <span>Visit #101</span>,
          },
        ],
        'banner.top': [
          {
            id: 'hipaa-banner',
            component: () => <div>HIPAA Encrypted Consultation</div>,
          },
        ],
        'stage.source': [
          {
            id: 'dicom-strip',
            component: () => <div data-stage-source="ecg">ECG Telemetry Strip</div>,
          },
        ],
        'stage.overlay': [
          {
            id: 'live-caption',
            component: () => <div data-stage-overlay="captions">Live Captions Ready</div>,
          },
        ],
        'tile.badge': [
          {
            id: 'vitals-pill',
            component: ({ extra }) =>
              extra?.role === 'patient' ? (
                <span data-vitals-badge="true">HR 72 · SpO2 99% · 120/78</span>
              ) : null,
          },
        ],
        'tile.overlay': [
          {
            id: 'tile-note',
            component: () => <span data-tile-overlay="ok" />,
          },
        ],
        'tile.menu': [
          {
            id: 'tile-pin',
            component: () => <button type="button">Pin</button>,
          },
        ],
        floating: [
          {
            id: 'rx-toast',
            component: () => <div data-floating="rx-toast">e-Prescription Ready</div>,
          },
        ],
        postcall: [
          {
            id: 'soap-ready',
            component: () => <div>Clinical SOAP Note Processing</div>,
          },
        ],
      },
    };

    const { client } = createClientWithState({
      connectionState: 'prejoin',
      roomId: 'visit-101',
    });

    // 1. Prejoin
    const prejoinHtml = renderToStaticMarkup(
      <MeetingScreen
        client={client}
        title="PulseCare Consultation"
        plugins={[telemedPlugin]}
        joinOptions={{ roomId: 'visit-101', token: 'tok' }}
      />,
    );
    expect(prejoinHtml).toContain('data-meeting-state="prejoin"');
    expect(prejoinHtml).toContain('Telehealth Informed Consent');
    expect(prejoinHtml).toContain('Join Call');

    // 2. Lobby
    client.store.setState({ connectionState: 'lobby' });
    const lobbyHtml = renderToStaticMarkup(
      <MeetingScreen client={client} title="PulseCare Consultation" plugins={[telemedPlugin]} />,
    );
    expect(lobbyHtml).toContain('data-meeting-state="lobby"');
    expect(lobbyHtml).toContain('PulseCare Virtual Waiting Room');

    // 3. Connected (with remote video stream + consumer score + active speaker)
    const remoteStream = makeFakeStream('remote-video-1');
    client.store.setState({
      connectionState: 'connected',
      encryptionActive: true,
      me: doctor,
      participants: { [doctor.peerId]: doctor, [patient.peerId]: patient },
      activeSpeakerPeerId: patient.peerId,
      remoteStreams: {
        'cons-vid-1': {
          consumerId: 'cons-vid-1',
          producerId: 'prod-vid-1',
          peerId: patient.peerId,
          kind: 'video',
          source: 'webcam',
          track: { id: 'vt-1', kind: 'video', enabled: true, stop() {} },
          stream: remoteStream,
          paused: false,
          producerPaused: false,
        },
      },
      remoteStreamsByPeer: {
        [patient.peerId]: {
          peerId: patient.peerId,
          video: {
            consumerId: 'cons-vid-1',
            producerId: 'prod-vid-1',
            peerId: patient.peerId,
            kind: 'video',
            source: 'webcam',
            track: { id: 'vt-1', kind: 'video', enabled: true, stop() {} },
            stream: remoteStream,
            paused: false,
            producerPaused: false,
          },
        },
      },
      consumerScores: {
        'cons-vid-1': { consumerId: 'cons-vid-1', peerId: patient.peerId, score: 9 },
      },
    });

    const connectedHtml = renderToStaticMarkup(
      <MeetingScreen client={client} title="PulseCare Consultation" plugins={[telemedPlugin]} />,
    );
    expect(connectedHtml).toContain('data-meeting-state="connected"');
    expect(connectedHtml).toContain('Cardiology Consult');
    expect(connectedHtml).toContain('Visit #101');
    expect(connectedHtml).toContain('HIPAA Encrypted Consultation');
    expect(connectedHtml).toContain('ECG Telemetry Strip');
    expect(connectedHtml).toContain('Live Captions Ready');
    expect(connectedHtml).toContain('HR 72 · SpO2 99% · 120/78');
    expect(connectedHtml).toContain('data-tile-overlay="ok"');
    expect(connectedHtml).toContain('e-Prescription Ready');
    expect(connectedHtml).toContain('data-network-score="9"');
    expect(connectedHtml).toContain('data-speaking="true"');
    expect(connectedHtml).toContain('Rx Pad');
    expect(connectedHtml).toContain('data-control="overflow"');

    // 4. Postcall
    client.store.setState({ connectionState: 'ended', endedReason: 'user_left' });
    const postcallHtml = renderToStaticMarkup(
      <MeetingScreen client={client} title="PulseCare Consultation" plugins={[telemedPlugin]} />,
    );
    expect(postcallHtml).toContain('data-meeting-state="ended"');
    expect(postcallHtml).toContain('Clinical SOAP Note Processing');

    // MS-10: replaced by a newer join from another device
    client.store.setState({ connectionState: 'ended', endedReason: 'replaced' });
    expect(renderToStaticMarkup(<MeetingScreen client={client} />)).toContain(
      'You joined this meeting from another device.',
    );

    // 5. Built-in plugin disabling: builtInPlugins={{ chat: false }} omits Chat button
    client.store.setState({ connectionState: 'connected' });
    const noChatHtml = renderToStaticMarkup(
      <MeetingScreen
        client={client}
        title="PulseCare Consultation"
        builtInPlugins={{ chat: false }}
        plugins={[telemedPlugin]}
      />,
    );
    expect(noChatHtml).not.toContain('data-toolbar-item="chat"');
    expect(noChatHtml).toContain('data-toolbar-item="participants"');
    expect(noChatHtml).toContain('data-toolbar-item="recording"');
    expect(noChatHtml).toContain('data-toolbar-item="rx-pad"');

    await client.destroy();
  });

  test('isolates a throwing plugin via PluginErrorBoundary with WebPluginErrorFallback while keeping VideoTile healthy', async () => {
    const errors: Array<{ pluginId: string; message: string }> = [];

    function ThrowingTelemetryWidget(): ReactNode {
      throw new Error('Telemetry sensor feed crashed');
    }

    const html = renderBoundaryWithFallbackToMarkup(
      <div className="meet-root">
        <div className="meet-stage">Healthy Call Stage</div>
        <PluginErrorBoundary
          pluginId="telemed:broken-widget"
          surface="slot:tile.badge"
          fallback={WebPluginErrorFallback}
          onError={(pluginId, err) => {
            errors.push({ pluginId, message: err.message });
          }}
        >
          <ThrowingTelemetryWidget />
        </PluginErrorBoundary>
      </div>,
    );

    expect(html).toContain('Healthy Call Stage');
    expect(html).toContain('data-plugin-error-id="telemed:broken-widget"');
    expect(html).toContain('Telemetry sensor feed crashed');
    expect(html).toContain('Retry');
    expect(errors).toEqual([
      { pluginId: 'telemed:broken-widget', message: 'Telemetry sensor feed crashed' },
    ]);

    // VideoTile smoke render with local mirror + camOff slate
    const { client } = createClientWithState({ connectionState: 'connected' });
    const tileHtml = renderToStaticMarkup(
      <MeetingProvider client={client}>
        <VideoTile
          peerId="peer-local"
          displayName="Dr. Sarah Chen"
          role="doctor"
          isLocal
          stream={makeFakeStream('local-cam')}
          micMuted
          score={8}
        />
      </MeetingProvider>,
    );
    expect(tileHtml).toContain('meet-tile__video--mirrored');
    expect(tileHtml).toContain('Dr. Sarah Chen (You)');
    expect(tileHtml).toContain('Microphone muted');
    expect(tileHtml).toContain('data-network-score="8"');

    await client.destroy();
  });

  test('MS-07: MeetingScreen transitions cleanly from lobby to connected with active host audio + video streams', async () => {
    const doctor = makeParticipant({
      peerId: 'peer-doctor',
      displayName: 'Dr. Sarah Chen',
      role: 'doctor',
      permissions: [...ALL_PERMISSIONS],
    });
    const patient = makeParticipant({
      peerId: 'peer-patient',
      displayName: 'Alex Rivera',
      role: 'patient',
    });

    const eventListeners = new Set<(event: string, data: unknown) => void>();
    const requestLog: Array<{ action: ClientAction; data: unknown }> = [];
    let transportSeq = 0;
    let consumerSeq = 0;

    const transport: SignalingTransport = {
      state: 'connected',
      async connect() {},
      async request<T = unknown>(action: ClientAction, data: unknown = {}): Promise<T> {
        requestLog.push({ action, data });
        if (action === 'session.join') {
          return {
            roomId: 'visit-lobby-web',
            sessionId: 'sess-web-1',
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
          await new Promise((r) => setTimeout(r, 5));
          return { rtpCapabilities: { codecs: [] } } as T;
        }
        if (action === 'media.createTransport') {
          const dir = (data as { direction: string }).direction;
          return {
            id: `tr_${dir}_${++transportSeq}`,
            iceParameters: {},
            iceCandidates: [],
            dtlsParameters: {},
          } as T;
        }
        if (action === 'media.consume') {
          const pid = String((data as { producerId: string }).producerId);
          return {
            id: `cons_${++consumerSeq}`,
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

    const client = new MeetClient({
      transport,
      heartbeatIntervalMs: 0,
      enableEncryption: false,
      mediaAdapter: {
        createDevice(): MediaDeviceLike {
          return {
            loaded: true,
            handlerName: 'Stub',
            rtpCapabilities: { codecs: [] },
            canProduce: () => true,
            async load() {},
            createSendTransport(opts) {
              return {
                id: String(opts.id),
                direction: 'send',
                closed: false,
                connectionState: 'connected',
                on() {},
                off() {},
                async produce() {
                  throw new Error('unused');
                },
                async consume() {
                  throw new Error('unused');
                },
                async restartIce() {},
                close() {},
              };
            },
            createRecvTransport(opts) {
              return {
                id: String(opts.id),
                direction: 'recv',
                closed: false,
                connectionState: 'connected',
                on() {},
                off() {},
                async produce() {
                  throw new Error('unused');
                },
                async consume(params: Record<string, unknown>) {
                  const kind = params.kind as 'audio' | 'video';
                  return {
                    id: String(params.id),
                    producerId: String(params.producerId),
                    kind,
                    track: {
                      id: `trk-${String(params.id)}`,
                      kind,
                      enabled: true,
                      stop() {},
                    },
                    paused: false,
                    closed: false,
                    appData: (params.appData as Record<string, unknown> | undefined) ?? {},
                    pause() {},
                    resume() {},
                    close() {},
                    on() {},
                  };
                },
                async restartIce() {},
                close() {},
              };
            },
          };
        },
        async getUserMedia() {
          return makeFakeStream('local');
        },
        createMediaStream(tracks) {
          return {
            id: `stream-${tracks[0]?.id ?? 'empty'}`,
            getTracks: () => [...tracks],
            getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
            getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
          };
        },
      },
    });

    await client.join({ roomId: 'visit-lobby-web', token: 'tok-pat' });
    const lobbyHtml = renderToStaticMarkup(
      <MeetingScreen client={client} title="Cardiology Visit" />,
    );
    expect(lobbyHtml).toContain('data-meeting-state="lobby"');
    expect(lobbyHtml).not.toContain('<audio');

    const admittedSnapshot = {
      roomId: 'visit-lobby-web',
      sessionId: 'sess-web-1',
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

    // Deliver BOTH lobby.peerAdmitted + room.state back-to-back on the same tick
    emitEvent('lobby.peerAdmitted', {
      peerId: patient.peerId,
      byPeerId: doctor.peerId,
      snapshot: admittedSnapshot,
    });
    emitEvent('room.state', admittedSnapshot);
    await new Promise((r) => setTimeout(r, 30));

    expect(
      requestLog.filter((r) => r.action === 'media.getRouterRtpCapabilities'),
    ).toHaveLength(1);
    expect(requestLog.filter((r) => r.action === 'media.createTransport')).toHaveLength(2);

    const connectedHtml = renderToStaticMarkup(
      <MeetingScreen client={client} title="Cardiology Visit" />,
    );
    expect(connectedHtml).toContain('data-meeting-state="connected"');
    expect(connectedHtml).toContain('Dr. Sarah Chen');
    // RemoteAudio element mounted for clinician audio & VideoTile renders <video> for clinician webcam
    expect(connectedHtml).toContain('<audio');
    expect(connectedHtml).toContain('<video');
    expect(client.getSnapshot().remoteStreamsByPeer[doctor.peerId]?.audio?.producerId).toBe(
      'prod-doc-audio',
    );
    expect(client.getSnapshot().remoteStreamsByPeer[doctor.peerId]?.video?.producerId).toBe(
      'prod-doc-video',
    );

    await client.destroy();
  });
});
