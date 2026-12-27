import { describe, expect, test } from 'bun:test';
import {
  Component,
  Fragment,
  isValidElement,
  type ComponentType,
  type ErrorInfo,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  AUDIO_ONLY_CHANGED_EVENT,
  MeetClient,
  UploadRejectedError,
  createInitialMeetState,
  type MeetClientState,
  type SignalingConnectionState,
  type SignalingTransport,
} from '@scriptechn/meet-client-core';
import {
  MeetProtocolError,
  type ClientAction,
  type ParticipantSnapshot,
} from '@scriptechn/meet-protocol';
import {
  ALL_SLOT_IDS,
  PluginErrorBoundary,
  PluginGuardRejectedError,
  createInitialPanelState,
  createMeetingCommands,
  describeFailure,
  describeMeetingError,
  describeUploadFailure,
  reducePanelState,
  resolvePanels,
  resolveSlotEntries,
  resolveToolbarItems,
  runBeforeJoinGuards,
  runBeforeRecordingStartGuards,
  type MeetingPlugin,
  type MeetingPluginContext,
  type PluginComponentProps,
} from '../src/index.js';

// --- Headless Test Helpers (Zero DOM / Zero RN) ---

function makeParticipant(role: string, peerId = `peer-${role}`): ParticipantSnapshot {
  return {
    peerId,
    participantId: `user-${role}`,
    displayName: role === 'doctor' ? 'Dr. Ada' : 'Patient Sam',
    role,
    permissions: ['media:audio', 'media:video', 'chat:send'],
    joinedAt: 1700000000000,
  };
}

class StubSignalingTransport implements SignalingTransport {
  state: SignalingConnectionState = 'disconnected';
  connectCalls = 0;
  readonly requests: Array<{ action: ClientAction; data: unknown }> = [];

  async connect(): Promise<void> {
    this.connectCalls += 1;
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

function makePluginContext(
  stateOverrides: Partial<MeetClientState> = {},
  metadata: Record<string, unknown> = {},
): MeetingPluginContext {
  const state: MeetClientState = {
    ...createInitialMeetState(),
    ...stateOverrides,
  };
  const transport = new StubSignalingTransport();
  const client = new MeetClient({ transport, heartbeatIntervalMs: 0, enableEncryption: false });
  const commands = createMeetingCommands({
    client,
    activePanelId: null,
    openPanel: () => {},
    closePanel: () => {},
    togglePanel: () => {},
    evaluateBeforeJoin: async () => ({ allow: true }),
    evaluateBeforeRecordingStart: async () => ({ allow: true }),
  });

  return {
    state,
    metadata,
    commands,
    events: { on: client.on.bind(client) },
    messages: {
      send: client.sendPluginMessage.bind(client),
      on: client.onPluginMessage.bind(client),
    },
  };
}

const StubWidget: ComponentType<PluginComponentProps> = () => null;

/**
 * Minimal pure-JS React element evaluator that executes function components,
 * Fragment trees, and ErrorBoundary class components (`getDerivedStateFromError` +
 * `componentDidCatch`) without requiring `react-dom` or `react-native`.
 */
function renderHeadlessTree(
  node: ReactNode,
  boundaryInstances?: Map<string, PluginErrorBoundary>,
): unknown {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return null;
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((child) => renderHeadlessTree(child, boundaryInstances));
  }
  if (!isValidElement(node)) {
    return node;
  }

  const el = node as ReactElement<Record<string, unknown>>;

  if (el.type === Fragment) {
    return renderHeadlessTree(el.props.children as ReactNode, boundaryInstances);
  }

  if (typeof el.type === 'function') {
    const maybeClass = el.type as unknown as {
      prototype?: { isReactComponent?: unknown };
      getDerivedStateFromError?: (err: Error) => Record<string, unknown>;
      new (props: Record<string, unknown>): Component<Record<string, unknown>, Record<string, unknown>>;
    };

    if (maybeClass.prototype && maybeClass.prototype.isReactComponent) {
      const instance = new maybeClass(el.props);
      // Synchronous setState implementation for unit testing
      instance.setState = ((partial: unknown) => {
        const next =
          typeof partial === 'function'
            ? (partial as (s: Record<string, unknown>, p: Record<string, unknown>) => Record<string, unknown>)(
                instance.state,
                instance.props,
              )
            : partial;
        instance.state = { ...instance.state, ...(next as Record<string, unknown>) };
      }) as Component['setState'];

      if (instance instanceof PluginErrorBoundary && boundaryInstances) {
        boundaryInstances.set(String(el.props.pluginId ?? 'default'), instance);
      }

      try {
        return renderHeadlessTree(instance.render(), boundaryInstances);
      } catch (err) {
        if (maybeClass.getDerivedStateFromError) {
          const error = err instanceof Error ? err : new Error(String(err));
          const derived = maybeClass.getDerivedStateFromError(error);
          instance.state = { ...instance.state, ...derived };
          instance.componentDidCatch?.(error, { componentStack: '\n    at ThrowingPlugin' });
          return renderHeadlessTree(instance.render(), boundaryInstances);
        }
        throw err;
      }
    }

    const fnComponent = el.type as (props: Record<string, unknown>) => ReactNode;
    return renderHeadlessTree(fnComponent(el.props), boundaryInstances);
  }

  // Host / intrinsic element representation (e.g. if a test emits custom string tags)
  return {
    type: el.type,
    props: el.props,
    children: renderHeadlessTree(el.props.children as ReactNode, boundaryInstances),
  };
}

// --- Tests ---

describe('Plugin Registry: sorting, visibility filtering & slots', () => {
  test('sorts toolbar items by order, splits primary/overflow, filters by role visibility, and isolates throwing predicates', () => {
    const plugins: MeetingPlugin[] = [
      {
        id: 'clinical-notes',
        toolbar: [
          {
            id: 'rx-pad',
            label: 'Prescription',
            placement: 'primary',
            order: 20,
            visible: (ctx) => ctx.state.me?.role === 'doctor',
            badge: (ctx) => (ctx.metadata.pendingRxCount as number | undefined) ?? null,
            onPress: () => {},
          },
          {
            id: 'soap-notes',
            label: 'SOAP Notes',
            placement: 'primary',
            order: 5,
            visible: (ctx) => ctx.state.me?.role === 'doctor',
            onPress: () => {},
          },
          {
            id: 'export-pdf',
            label: 'Export Summary',
            placement: 'overflow',
            order: 10,
            onPress: () => {},
          },
        ],
        slots: {
          'header.end': [
            {
              id: 'patient-banner',
              order: 2,
              component: StubWidget,
              visible: (ctx) => ctx.state.me?.role === 'doctor',
            },
          ],
          'tile.badge': [
            {
              id: 'verified-badge',
              order: 1,
              component: StubWidget,
            },
          ],
        },
      },
      {
        id: 'core-controls',
        toolbar: [
          {
            id: 'chat-btn',
            label: 'Chat',
            placement: 'primary',
            order: 10,
            badge: (ctx) => ctx.state.messages.length,
            onPress: () => {},
          },
          {
            id: 'broken-predicate-btn',
            label: 'Broken',
            placement: 'overflow',
            order: 1,
            visible: () => {
              throw new Error('Plugin predicate exploded');
            },
            onPress: () => {},
          },
        ],
        slots: {
          'header.end': [
            {
              id: 'call-timer',
              order: 1,
              component: StubWidget,
            },
          ],
        },
      },
    ];

    // All 13 documented SlotIds exist
    expect(ALL_SLOT_IDS.length).toBe(13);
    expect(ALL_SLOT_IDS).toContain('prejoin.content');
    expect(ALL_SLOT_IDS).toContain('postcall');

    // Doctor view: sees doctor-only items sorted by order (5 -> 10 -> 20)
    const doctorCtx = makePluginContext(
      { me: makeParticipant('doctor') },
      { pendingRxCount: 3 },
    );
    const doctorToolbar = resolveToolbarItems(plugins, doctorCtx);
    expect(doctorToolbar.primary.map((i) => i.id)).toEqual(['soap-notes', 'chat-btn', 'rx-pad']);
    expect(doctorToolbar.overflow.map((i) => i.id)).toEqual(['export-pdf']); // throwing predicate safely filtered out
    expect(doctorToolbar.primary.find((i) => i.id === 'rx-pad')!.badgeValue).toBe(3);

    const doctorHeaderSlots = resolveSlotEntries(plugins, 'header.end', doctorCtx);
    expect(doctorHeaderSlots.map((s) => s.id)).toEqual(['call-timer', 'patient-banner']);

    // Patient view: doctor-only items and slots are completely hidden
    const patientCtx = makePluginContext({ me: makeParticipant('patient') });
    const patientToolbar = resolveToolbarItems(plugins, patientCtx);
    expect(patientToolbar.primary.map((i) => i.id)).toEqual(['chat-btn']);
    expect(patientToolbar.overflow.map((i) => i.id)).toEqual(['export-pdf']);

    const patientHeaderSlots = resolveSlotEntries(plugins, 'header.end', patientCtx);
    expect(patientHeaderSlots.map((s) => s.id)).toEqual(['call-timer']);
  });
});

describe('Plugin Registry: keepMounted panel tracking', () => {
  test('mounts keepMounted panels once on first open and keeps them mounted while hidden', () => {
    const plugins: MeetingPlugin[] = [
      {
        id: 'ehr',
        panels: [
          {
            id: 'ehr-notes',
            title: 'Clinical Notes',
            width: 420,
            keepMounted: true,
            order: 1,
            component: StubWidget,
          },
          {
            id: 'chat',
            title: 'Chat',
            width: 340,
            keepMounted: false,
            order: 2,
            component: StubWidget,
          },
        ],
      },
    ];

    const ctx = makePluginContext({ me: makeParticipant('doctor') });

    // Initial state: neither panel active nor mounted
    let panelState = createInitialPanelState();
    let panels = resolvePanels(plugins, ctx, panelState);
    expect(panels.map((p) => [p.id, p.isActive, p.isMounted])).toEqual([
      ['ehr-notes', false, false],
      ['chat', false, false],
    ]);

    // Open keepMounted panel -> active & mounted & tracked in openedPanels
    panelState = reducePanelState(panelState, { type: 'open', panelId: 'ehr-notes' });
    expect(panelState.activePanelId).toBe('ehr-notes');
    expect(panelState.openedPanels.has('ehr-notes')).toBe(true);
    panels = resolvePanels(plugins, ctx, panelState);
    expect(panels.map((p) => [p.id, p.isActive, p.isMounted])).toEqual([
      ['ehr-notes', true, true],
      ['chat', false, false],
    ]);

    // Switch to non-keepMounted 'chat' -> ehr-notes stays mounted while hidden!
    panelState = reducePanelState(panelState, { type: 'open', panelId: 'chat' });
    panels = resolvePanels(plugins, ctx, panelState);
    expect(panels.map((p) => [p.id, p.isActive, p.isMounted])).toEqual([
      ['ehr-notes', false, true],
      ['chat', true, true],
    ]);

    // Close panel -> chat unmounts, ehr-notes STILL mounted!
    panelState = reducePanelState(panelState, { type: 'close' });
    expect(panelState.activePanelId).toBeNull();
    panels = resolvePanels(plugins, ctx, panelState);
    expect(panels.map((p) => [p.id, p.isActive, p.isMounted])).toEqual([
      ['ehr-notes', false, true],
      ['chat', false, false],
    ]);

    // Toggle re-opens and closes ehr-notes cleanly
    panelState = reducePanelState(panelState, { type: 'toggle', panelId: 'ehr-notes' });
    expect(panelState.activePanelId).toBe('ehr-notes');
    panelState = reducePanelState(panelState, { type: 'toggle', panelId: 'ehr-notes' });
    expect(panelState.activePanelId).toBeNull();
    expect(resolvePanels(plugins, ctx, panelState)[0]!.isMounted).toBe(true);

    // Explicit unmount removes from openedPanels
    panelState = reducePanelState(panelState, { type: 'unmount', panelId: 'ehr-notes' });
    expect(resolvePanels(plugins, ctx, panelState)[0]!.isMounted).toBe(false);
  });
});

describe('Plugin Registry: async beforeJoin & beforeRecordingStart guards', () => {
  test('executes guards sequentially, short-circuits on denial, and blocks client commands', async () => {
    const callOrder: string[] = [];
    let consentSigned = false;
    let recordingAllowed = false;

    const plugins: MeetingPlugin[] = [
      {
        id: 'consent-gate',
        guards: {
          beforeJoin: async () => {
            callOrder.push('consent-gate:beforeJoin');
            await new Promise((r) => setTimeout(r, 10));
            return consentSigned
              ? { allow: true }
              : { allow: false, reason: 'Telehealth consent form not signed' };
          },
          beforeRecordingStart: async () => {
            callOrder.push('consent-gate:beforeRecordingStart');
            return recordingAllowed
              ? { allow: true }
              : { allow: false, reason: 'Patient verbal consent required before recording' };
          },
        },
      },
      {
        id: 'audit-gate',
        guards: {
          beforeJoin: async () => {
            callOrder.push('audit-gate:beforeJoin');
            return { allow: true };
          },
          beforeRecordingStart: async () => {
            callOrder.push('audit-gate:beforeRecordingStart');
            return { allow: true };
          },
        },
      },
    ];

    const transport = new StubSignalingTransport();
    const client = new MeetClient({ transport, heartbeatIntervalMs: 0, enableEncryption: false });
    const ctx = makePluginContext({ me: makeParticipant('doctor') });

    // 1. Direct guard evaluation blocks join & short-circuits audit-gate
    const joinBlocked = await runBeforeJoinGuards(plugins, ctx, { roomId: 'r1', token: 't1' });
    expect(joinBlocked).toEqual({
      allow: false,
      reason: 'Telehealth consent form not signed',
      blockedByPluginId: 'consent-gate',
    });
    expect(callOrder).toEqual(['consent-gate:beforeJoin']);

    // 2. Guarded commands.join rejects with PluginGuardRejectedError and NEVER touches transport
    const commands = createMeetingCommands({
      client,
      activePanelId: null,
      openPanel: () => {},
      closePanel: () => {},
      togglePanel: () => {},
      evaluateBeforeJoin: (opts) => runBeforeJoinGuards(plugins, ctx, opts),
      evaluateBeforeRecordingStart: (opts) => runBeforeRecordingStartGuards(plugins, ctx, opts),
    });

    await expect(commands.join({ roomId: 'r1', token: 't1' })).rejects.toBeInstanceOf(
      PluginGuardRejectedError,
    );
    expect(transport.connectCalls).toBe(0);
    expect(transport.requests.length).toBe(0);

    // 3. Once consent signed, both guards run sequentially and allow
    callOrder.length = 0;
    consentSigned = true;
    const joinAllowed = await runBeforeJoinGuards(plugins, ctx, { roomId: 'r1', token: 't1' });
    expect(joinAllowed).toEqual({ allow: true });
    expect(callOrder).toEqual(['consent-gate:beforeJoin', 'audit-gate:beforeJoin']);

    // 4. beforeRecordingStart guard blocks recording.start RPC
    await expect(commands.startRecording({ requireConsent: true })).rejects.toMatchObject({
      name: 'PluginGuardRejectedError',
      guard: 'beforeRecordingStart',
      pluginId: 'consent-gate',
      reason: 'Patient verbal consent required before recording',
    });
    expect(transport.requests.filter((r) => r.action === 'recording.start').length).toBe(0);

    // 5. Once allowed, commands.startRecording proceeds to client.startRecording
    recordingAllowed = true;
    await commands.startRecording({ requireConsent: true });
    expect(transport.requests.filter((r) => r.action === 'recording.start').length).toBe(1);

    await client.destroy();
  });
});

describe('PluginErrorBoundary', () => {
  test('isolates a throwing plugin widget with fallback while keeping the active call healthy and supporting reset', () => {
    let shouldThrow = true;
    const reportedErrors: Array<{ pluginId: string; message: string; stack: string }> = [];

    function BuggyPrescriptionForm(): ReactNode {
      if (shouldThrow) {
        throw new Error('Prescription API null dereference');
      }
      return 'PrescriptionFormOK';
    }

    function ActiveCallStage(): ReactNode {
      return 'ActiveCallHealthy';
    }

    const boundaries = new Map<string, PluginErrorBoundary>();
    let capturedReset: (() => void) | null = null;

    const tree = (
      <Fragment>
        <ActiveCallStage />
        <PluginErrorBoundary
          pluginId="ehr-prescription"
          surface="panel:rx"
          resetKeys={['visit-1']}
          onError={(pluginId, error, info: ErrorInfo) => {
            reportedErrors.push({
              pluginId,
              message: error.message,
              stack: info.componentStack ?? '',
            });
          }}
          fallback={({ pluginId, surface, error, reset }) => {
            capturedReset = reset;
            return `Fallback(${pluginId}|${surface}|${error.message})`;
          }}
        >
          <BuggyPrescriptionForm />
        </PluginErrorBoundary>
      </Fragment>
    );

    const output = renderHeadlessTree(tree, boundaries);

    // Active call survived untouched while buggy plugin rendered its isolated fallback!
    expect(output).toEqual([
      'ActiveCallHealthy',
      'Fallback(ehr-prescription|panel:rx|Prescription API null dereference)',
    ]);
    expect(reportedErrors.length).toBe(1);
    expect(reportedErrors[0]!.pluginId).toBe('ehr-prescription');
    expect(reportedErrors[0]!.message).toBe('Prescription API null dereference');

    // Calling reset() clears error state so plugin can recover
    const boundary = boundaries.get('ehr-prescription')!;
    expect(boundary.state.hasError).toBe(true);
    shouldThrow = false;
    capturedReset!();
    expect(boundary.state.hasError).toBe(false);
    expect(renderHeadlessTree(boundary.render())).toBe('PrescriptionFormOK');

    // Static fallback and default null fallback
    shouldThrow = true;
    const staticFallbackOut = renderHeadlessTree(
      <PluginErrorBoundary pluginId="p-static" fallback="SafeStaticFallback">
        <BuggyPrescriptionForm />
      </PluginErrorBoundary>,
    );
    expect(staticFallbackOut).toBe('SafeStaticFallback');

    const defaultNullOut = renderHeadlessTree(
      <PluginErrorBoundary pluginId="p-null">
        <BuggyPrescriptionForm />
      </PluginErrorBoundary>,
    );
    expect(defaultNullOut).toBeNull();

    // Changing resetKeys resets an errored boundary via componentDidUpdate
    const boundaryWithReset = new PluginErrorBoundary({
      pluginId: 'p-reset',
      resetKeys: ['k1'],
    });
    boundaryWithReset.setState = ((partial: Partial<{ hasError: boolean; error: Error | null }>) => {
      boundaryWithReset.state = { ...boundaryWithReset.state, ...partial };
    }) as Component['setState'];
    boundaryWithReset.state = PluginErrorBoundary.getDerivedStateFromError(new Error('boom'));
    expect(boundaryWithReset.state.hasError).toBe(true);
    (boundaryWithReset as { props: Record<string, unknown> }).props = {
      pluginId: 'p-reset',
      resetKeys: ['k2'],
    };
    boundaryWithReset.componentDidUpdate({ pluginId: 'p-reset', resetKeys: ['k1'] });
    expect(boundaryWithReset.state.hasError).toBe(false);
  });
});

describe("Failures in the host's words", () => {
  test("the SDK's own show the label; the host's keep their message", () => {
    expect(describeFailure(new MeetProtocolError('FORBIDDEN', 'Missing permission'), 'تعذر')).toBe('تعذر');
    expect(describeFailure(new Error('الموعد لم يبدأ بعد'), 'تعذر')).toBe('الموعد لم يبدأ بعد');
    expect(describeFailure(new PluginGuardRejectedError('beforeJoin', 'p', 'أكمل النموذج أولا'), 'تعذر')).toBe(
      'أكمل النموذج أولا',
    );
    expect(describeFailure(undefined, 'تعذر')).toBe('تعذر');
    expect(describeMeetingError({ code: 'ROOM_FULL', message: 'Room is full' }, 'تعذر')).toBe('تعذر');
    expect(
      describeMeetingError(
        { code: 'UNAUTHORIZED', message: 'انتهت الزيارة', details: { fromHost: true } },
        'تعذر',
      ),
    ).toBe('انتهت الزيارة');
  });

  test('a refused file goes through the host, and never shows the raw answer', () => {
    const refused = new UploadRejectedError(415, '{"message":"نوع غير مسموح"}');
    const uploadError = (e: UploadRejectedError) => (e.data as { message?: string } | undefined)?.message;
    expect(describeUploadFailure(refused, 'فشل الرفع', 'ملف مرفوض', { uploadError })).toBe('نوع غير مسموح');
    expect(describeUploadFailure(refused, 'فشل الرفع', 'ملف مرفوض', {})).toBe('فشل الرفع');
    expect(
      describeUploadFailure(new UploadRejectedError(500, '<html>'), 'فشل الرفع', 'ملف مرفوض', { uploadError }),
    ).toBe('فشل الرفع');

    // The server's own upload policy: trying again won't help, so it gets a label of its own
    const byPolicy = Object.assign(new Error('MIME type "x" is not permitted'), {
      name: 'SignalingError',
      code: 'FILE_POLICY_VIOLATION',
    });
    expect(describeUploadFailure(byPolicy, 'فشل الرفع', 'ملف مرفوض', {})).toBe('ملف مرفوض');
  });
});

test('setAudioOnly reaches the client through the plugin commands', async () => {
  const context = makePluginContext();
  const changes: unknown[] = [];
  context.events.on(AUDIO_ONLY_CHANGED_EVENT, (change) => changes.push(change));
  await context.commands.setAudioOnly(true);
  await context.commands.setAudioOnly(false);
  expect(changes).toEqual([
    { audioOnly: true, reason: 'user' },
    { audioOnly: false, reason: 'user' },
  ]);
});
