import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  bindCallKitToMeetClient,
  type CallKitMeetClient,
  type CallTransition,
  createCallKitPushPayload,
  deriveSystemCallUUID,
  fcmCallMessage,
  MeetCallKit,
  MeetCallKitUnavailableError,
  sha256,
  TransitionCursor,
  voipPushHeaders,
} from '../src/index.js';
import { asNative, FakeNative } from './fake-native.js';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require('../app.plugin.js') as {
  _internal: {
    resolveOptions(options?: Record<string, unknown>): {
      enableVoipPush: boolean;
      enableScreenBroadcast: boolean;
      ios: Record<string, unknown>;
      android: Record<string, unknown>;
    };
    resolveBroadcastOptions(config: Record<string, unknown>, resolved: unknown): unknown;
    androidPermissions(resolved: unknown): string[];
    applyInfoPlist(plist: Record<string, unknown>, resolved: unknown, broadcast: unknown): Record<string, unknown>;
    applyAndroidManifest(manifest: unknown, resolved: unknown, getMain: (m: unknown) => unknown): unknown;
    injectVoipBootstrap(source: string): string;
    ANDROID_CONFIG_METADATA_KEY: string;
  };
};

const visit = (callId: string, overrides: Partial<{ displayName: string; mediaType: 'audio' | 'video' }> = {}) => ({
  callId,
  displayName: overrides.displayName ?? 'Dr. Rivera',
  handle: callId,
  mediaType: overrides.mediaType ?? ('video' as const),
});

/** Reference derivation using node:crypto, mirroring CallRegistry.systemId(for:) in Swift. */
function referenceUUID(callId: string): string {
  const bytes = createHash('sha256').update(callId, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeMeetClient(options: { failJoin?: boolean; withHold?: boolean } = {}) {
  const calls: string[] = [];
  const client: CallKitMeetClient = {
    setMicMuted: (muted) => {
      calls.push(`setMicMuted:${muted}`);
    },
    join: async () => {
      calls.push('join');
      if (options.failJoin) throw new Error('media join failed');
    },
    leave: () => {
      calls.push('leave');
    },
  };
  if (options.withHold !== false) {
    client.setHeld = (held) => {
      calls.push(`setHeld:${held}`);
    };
  }
  return { client, calls };
}

// ---------------------------------------------------------------------------

describe('deterministic UUIDv5-shaped system call id', () => {
  test('pure-TS SHA-256 matches node:crypto, including multi-block and unicode input', () => {
    const inputs = ['', 'abc', 'visit-42', 'x'.repeat(55), 'y'.repeat(56), 'z'.repeat(64), 'ü—🩺'.repeat(40)];
    for (const input of inputs) {
      const expected = createHash('sha256').update(input, 'utf8').digest('hex');
      const actual = Buffer.from(sha256(new TextEncoder().encode(input))).toString('hex');
      expect(actual).toBe(expected);
    }
  });

  test('same callId → same UUID, matching the native SHA-256 derivation', () => {
    for (const callId of ['visit-42', 'appt:2026-12-15T09:00Z:dr-rivera', '患者-7']) {
      expect(deriveSystemCallUUID(callId)).toBe(referenceUUID(callId));
      expect(deriveSystemCallUUID(callId)).toBe(deriveSystemCallUUID(callId));
    }
    expect(MeetCallKit.deriveSystemCallUUID('visit-42')).toBe(referenceUUID('visit-42'));
  });

  test('sets the version-5 nibble and RFC 4122 variant bits', () => {
    const uuid = deriveSystemCallUUID('visit-42');
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test('different callIds diverge and empty ids are rejected', () => {
    expect(deriveSystemCallUUID('visit-1')).not.toBe(deriveSystemCallUUID('visit-2'));
    expect(() => deriveSystemCallUUID('  ')).toThrow(TypeError);
  });

  test('agrees with the (fake) native getSystemCallUUID, case-insensitively', () => {
    const native = new FakeNative();
    expect(native.getSystemCallUUID('visit-42').toLowerCase()).toBe(deriveSystemCallUUID('visit-42'));
  });
});

// ---------------------------------------------------------------------------

describe('transition cursor replay (drainTransitions)', () => {
  test('cold start: a call answered before JS booted is replayed in order, exactly once', async () => {
    const native = new FakeNative({ attached: false });
    // A VoIP push rang the killed phone and the user answered on the lock screen.
    native.voipInvitePush(visit('visit-1'));
    native.systemAnswer('visit-1');
    native.attached = true;

    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const seen: CallTransition[] = [];
    callKit.onTransition((transition) => seen.push(transition));

    expect(seen.map((t) => [t.seq, t.kind, t.snapshot.system])).toEqual([
      [1, 'created', 'ringing'],
      [2, 'system', 'accepted'],
    ]);

    // A second drain (app foregrounded) delivers nothing new.
    callKit.sync();
    expect(seen).toHaveLength(2);

    // Live events continue from the cursor.
    await callKit.setSessionPhase('visit-1', 'joined');
    expect(seen.map((t) => t.seq)).toEqual([1, 2, 3]);
    expect(callKit.seq).toBe(3);
  });

  test('duplicate and stale live events are discarded by seq', () => {
    const native = new FakeNative();
    const cursor = new TransitionCursor(native, { onTransition: (t) => delivered.push(t.seq) });
    const delivered: number[] = [];
    void native.reportIncomingCall(visit('visit-1'));
    const first = native.log[0]!;

    expect(cursor.accept(first)).toBe(true);
    expect(cursor.accept(first)).toBe(false);
    expect(cursor.accept({ ...first, seq: 0 })).toBe(false);
    expect(delivered).toEqual([1]);
  });

  test('a live event that skips ahead fills the gap from the native log', () => {
    const native = new FakeNative();
    const delivered: number[] = [];
    const cursor = new TransitionCursor(native, { onTransition: (t) => delivered.push(t.seq) });

    void native.reportIncomingCall(visit('visit-1'));
    native.systemMute('visit-1', true);
    native.systemHold('visit-1', true);

    // Only the newest one reaches the listener live; 1 and 2 were missed.
    cursor.accept(native.log[2]!);
    expect(delivered).toEqual([1, 2, 3]);
  });

  test('truncation: an evicted cursor resyncs from getCalls() instead of replaying a partial history', () => {
    const native = new FakeNative({ logCapacity: 4, attached: false });
    void native.reportIncomingCall(visit('visit-1'));
    for (let i = 0; i < 5; i += 1) native.systemMute('visit-1', i % 2 === 0);
    native.attached = true;

    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const transitions: number[] = [];
    const resyncs: Array<{ calls: string[]; seq: number }> = [];
    callKit.onResync((calls, seq) => resyncs.push({ calls: calls.map((c) => c.callId), seq }));
    callKit.onTransition((t) => transitions.push(t.seq));

    expect(transitions).toEqual([]);
    expect(resyncs).toEqual([{ calls: ['visit-1'], seq: 6 }]);
    expect(callKit.seq).toBe(6);

    // After the resync, live delivery resumes normally.
    native.systemHold('visit-1', true);
    expect(transitions).toEqual([7]);
  });

  test('re-entrant emissions while delivering stay ordered', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const order: string[] = [];
    callKit.onTransition((t) => {
      order.push(`${t.seq}:${t.kind}`);
      if (t.kind === 'created') native.systemMute(t.callId, true); // emits synchronously mid-delivery
    });
    await callKit.reportIncomingCall(visit('visit-1'));
    expect(order).toEqual(['1:created', '2:muted']);
  });

  test('missing native module throws a helpful error', () => {
    expect(() => new MeetCallKit()).toThrow(MeetCallKitUnavailableError);
  });
});

// ---------------------------------------------------------------------------

describe('Flow A (scheduled) vs Flow B (incoming) state transitions', () => {
  test('Flow A: startScheduledCall registers an outgoing system call — no VoIP push involved', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });

    const started = await callKit.startScheduledCall({ callId: 'visit-7', displayName: 'Dr. Rivera' });
    expect(started.changed).toBe(true);
    expect(started.snapshot).toMatchObject({
      direction: 'outgoing',
      system: 'dialing',
      session: 'idle',
      mediaType: 'video',
      handle: 'visit-7',
    });
    expect(native.systemRequests).toEqual(['CXStartCallAction:visit-7']);

    // Re-tapping "Join visit" is idempotent.
    expect((await callKit.startScheduledCall({ callId: 'visit-7' })).changed).toBe(false);

    await callKit.setSessionPhase('visit-7', 'joining');
    const joined = await callKit.setSessionPhase('visit-7', 'joined');
    expect(joined.snapshot).toMatchObject({ system: 'accepted', session: 'joined' });
    expect(native.systemRequests).toContain('reportConnected:visit-7');
  });

  test('Flow A defaults: displayName/handle fall back to callId, blank ids are rejected', async () => {
    const callKit = new MeetCallKit({ nativeModule: asNative(new FakeNative()) });
    const result = await callKit.startScheduledCall({ callId: ' visit-8 ', mediaType: 'audio' });
    expect(result.snapshot).toMatchObject({ callId: 'visit-8', displayName: 'visit-8', mediaType: 'audio' });
    expect(() => callKit.startScheduledCall({ callId: '  ' })).toThrow(TypeError);
  });

  test('Flow B: reportIncomingCall rings; a repeat (push + socket) is a no-op; answerCall accepts', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });

    const rung = await callKit.reportIncomingCall(visit('visit-9'));
    expect(rung.snapshot).toMatchObject({ direction: 'incoming', system: 'ringing' });
    expect((await callKit.reportIncomingCall(visit('visit-9'))).changed).toBe(false);

    const answered = await callKit.answerCall('visit-9');
    expect(answered.snapshot?.system).toBe('accepted');
    expect(native.systemRequests).toEqual(['reportNewIncomingCall:visit-9', 'CXAnswerCallAction:visit-9']);
  });

  test('joining a call that is already ringing answers it instead of creating a second system call', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    await callKit.reportIncomingCall(visit('visit-10'));

    const joined = await callKit.startScheduledCall({ callId: 'visit-10' });
    expect(joined.snapshot).toMatchObject({ direction: 'incoming', system: 'accepted' });
    expect(native.systemRequests.filter((r) => r.startsWith('CXStartCallAction'))).toEqual([]);
  });

  test('end is total; ringing decline vs hangup reasons; answerCall on unknown call is a null success', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });

    expect(await callKit.end('nope')).toEqual({ snapshot: null, changed: false });
    expect(await callKit.answerCall('nope')).toEqual({ snapshot: null, changed: false });

    await callKit.reportIncomingCall(visit('visit-11'));
    native.systemEnd('visit-11');
    expect(native.getCall('visit-11')).toMatchObject({ system: 'ended', endReason: 'declined' });

    // Writes after `ended` are no-ops, never errors.
    expect((await callKit.setMuted('visit-11', true)).changed).toBe(false);
    expect((await callKit.end('visit-11')).changed).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('EndCall cancellation (B8)', () => {
  test('a VoIP EndCall push ends a ringing call with remote-ended — it never rings out the timeout', () => {
    const native = new FakeNative({ attached: false });
    native.voipInvitePush(visit('visit-20'));
    native.voipCancelPush('visit-20');

    expect(native.getCall('visit-20')).toMatchObject({ system: 'ended', endReason: 'remote-ended' });
    expect(native.systemRequests).toContain(`report-and-end:${deriveSystemCallUUID('visit-20')}`);
  });

  test('socket EndCall: endIncomingCall ends the ring and JS sees remote-ended on the stream', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const reasons: Array<string | undefined> = [];
    callKit.onCallTransition('visit-21', (t) => reasons.push(t.reason));

    await callKit.reportIncomingCall(visit('visit-21'));
    const ended = await callKit.endIncomingCall('visit-21');
    expect(ended.snapshot).toMatchObject({ system: 'ended', endReason: 'remote-ended' });
    expect(reasons).toEqual([undefined, 'remote-ended']);
  });

  test('cancel that outruns its invite: the late invite is tombstoned and never rings', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });

    expect(await callKit.resolveCancelledCall('visit-22')).toEqual({ snapshot: null, changed: false });

    const late = await callKit.reportIncomingCall(visit('visit-22'));
    expect(late.snapshot).toMatchObject({ system: 'ended', endReason: 'remote-ended' });
    expect(native.systemRequests).not.toContain('reportNewIncomingCall:visit-22');

    // The same through the native VoIP path: reported (PushKit invariant) and ended at once.
    native.voipCancelPush('visit-23');
    native.voipInvitePush(visit('visit-23'));
    expect(native.getCall('visit-23')).toBeNull();
    expect(native.systemRequests.filter((r) => r.endsWith(deriveSystemCallUUID('visit-23')))).toHaveLength(2);
  });

  test('cancellation of an already-accepted call still ends it (the call is over server-side)', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    await callKit.reportIncomingCall(visit('visit-24'));
    await callKit.answerCall('visit-24');
    native.voipCancelPush('visit-24');
    expect(native.getCall('visit-24')).toMatchObject({ system: 'ended', endReason: 'remote-ended' });
  });

  test('backend helpers: VoIP headers and push payloads for invite and cancel', () => {
    expect(voipPushHeaders('com.example.visits')).toEqual({
      'apns-push-type': 'voip',
      'apns-topic': 'com.example.visits.voip',
      'apns-priority': '10',
      'apns-expiration': '0',
    });
    expect(createCallKitPushPayload({ type: 'cancel', callId: 'visit-25' })).toEqual({
      meetCallKit: { type: 'cancel', callId: 'visit-25' },
    });
    const fcm = fcmCallMessage({ type: 'incoming', callId: 'visit-25', displayName: 'Dr. Rivera', mediaType: 'video' });
    expect(fcm.android).toEqual({ priority: 'high', ttl: '30s' });
    expect(JSON.parse(fcm.data.meetCallKit!)).toEqual({
      type: 'incoming',
      callId: 'visit-25',
      displayName: 'Dr. Rivera',
      mediaType: 'video',
    });
    expect(() => createCallKitPushPayload({ type: 'incoming', callId: 'visit-25' })).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------

describe('bindCallKitToMeetClient', () => {
  test('Flow A: auto-joins the meeting and promotes the system call to connected', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const { client, calls } = fakeMeetClient();

    await callKit.startScheduledCall({ callId: 'visit-30', displayName: 'Dr. Rivera' });
    const binding = bindCallKitToMeetClient(callKit, client, { callId: 'visit-30' });
    await binding.joined;

    expect(calls).toEqual(['join']);
    expect(native.getCall('visit-30')).toMatchObject({ system: 'accepted', session: 'joined' });
  });

  test('Flow B: does not join while ringing; joins on answer from the lock screen', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const { client, calls } = fakeMeetClient();

    await callKit.reportIncomingCall(visit('visit-31'));
    const binding = bindCallKitToMeetClient(callKit, client, { callId: 'visit-31' });
    await flush();
    expect(calls).toEqual([]);

    native.systemAnswer('visit-31');
    await binding.joined;
    expect(calls).toEqual(['join']);
    expect(native.getCall('visit-31')?.session).toBe('joined');
  });

  test('answered before JS booted: binding after replay joins immediately', async () => {
    const native = new FakeNative({ attached: false });
    native.voipInvitePush(visit('visit-32'));
    native.systemAnswer('visit-32');
    native.attached = true;

    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const { client, calls } = fakeMeetClient();
    const binding = bindCallKitToMeetClient(callKit, client, { callId: 'visit-32' });
    await binding.joined;
    expect(calls).toEqual(['join']);
  });

  test('mute and hold from CallKit / Bluetooth reach the MeetClient; duplicates are not re-applied', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const { client, calls } = fakeMeetClient();
    await callKit.startScheduledCall({ callId: 'visit-33' });
    const binding = bindCallKitToMeetClient(callKit, client, { callId: 'visit-33' });
    await binding.joined;

    native.systemMute('visit-33', true);
    native.systemMute('visit-33', true);
    native.systemHold('visit-33', true);
    native.systemHold('visit-33', false);
    native.systemMute('visit-33', false);

    expect(calls).toEqual(['join', 'setMicMuted:true', 'setHeld:true', 'setHeld:false', 'setMicMuted:false']);
  });

  test('app-initiated mute/hold go through the system call, then sync back to the MeetClient', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const { client, calls } = fakeMeetClient();
    await callKit.startScheduledCall({ callId: 'visit-34' });
    const binding = bindCallKitToMeetClient(callKit, client, { callId: 'visit-34' });
    await binding.joined;

    await binding.setMicMuted(true);
    await binding.setHeld(true);

    expect(native.systemRequests).toContain('CXSetMutedCallAction:visit-34:true');
    expect(native.systemRequests).toContain('CXSetHeldCallAction:visit-34:true');
    expect(calls).toEqual(['join', 'setMicMuted:true', 'setHeld:true']);
  });

  test('a client without setHeld gets its mic muted while held, and restored after', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const { client, calls } = fakeMeetClient({ withHold: false });
    await callKit.startScheduledCall({ callId: 'visit-35' });
    const binding = bindCallKitToMeetClient(callKit, client, { callId: 'visit-35' });
    await binding.joined;

    native.systemHold('visit-35', true);
    native.systemHold('visit-35', false);
    expect(calls).toEqual(['join', 'setMicMuted:true', 'setMicMuted:false']);
  });

  test('ending from CallKit leaves the meeting once; binding.leave ends the system call', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const first = fakeMeetClient();
    await callKit.startScheduledCall({ callId: 'visit-36' });
    const binding = bindCallKitToMeetClient(callKit, first.client, { callId: 'visit-36' });
    await binding.joined;

    native.systemEnd('visit-36');
    native.systemEnd('visit-36');
    expect(first.calls).toEqual(['join', 'leave']);

    const second = fakeMeetClient();
    await callKit.startScheduledCall({ callId: 'visit-37' });
    const other = bindCallKitToMeetClient(callKit, second.client, { callId: 'visit-37' });
    await other.joined;
    const result = await other.leave();
    expect(result.snapshot).toMatchObject({ system: 'ended', endReason: 'local-ended' });
    expect(second.calls).toEqual(['join', 'leave']);
  });

  test('a remote EndCall while ringing never joins or leaves the meeting', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const { client, calls } = fakeMeetClient();
    await callKit.reportIncomingCall(visit('visit-38'));
    const binding = bindCallKitToMeetClient(callKit, client, { callId: 'visit-38' });

    await callKit.endIncomingCall('visit-38');
    await expect(binding.joined).rejects.toThrow('remote-ended');
    expect(calls).toEqual([]);
  });

  test('a failed media join ends the system call with `failed`', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const { client } = fakeMeetClient({ failJoin: true });
    const errors: string[] = [];
    await callKit.startScheduledCall({ callId: 'visit-39' });
    const binding = bindCallKitToMeetClient(callKit, client, {
      callId: 'visit-39',
      onError: (_error, operation) => errors.push(operation),
    });

    await expect(binding.joined).rejects.toThrow('media join failed');
    await flush();
    expect(native.getCall('visit-39')).toMatchObject({ system: 'ended', endReason: 'failed' });
    expect(errors).toEqual(['join']);
  });

  test('autoJoin: false waits for binding.join(); dispose stops syncing', async () => {
    const native = new FakeNative();
    const callKit = new MeetCallKit({ nativeModule: asNative(native) });
    const { client, calls } = fakeMeetClient();
    await callKit.startScheduledCall({ callId: 'visit-40' });
    const binding = bindCallKitToMeetClient(callKit, client, { callId: 'visit-40', autoJoin: false });
    await flush();
    expect(calls).toEqual([]);

    await binding.join();
    expect(calls).toEqual(['join']);

    binding.dispose();
    native.systemMute('visit-40', true);
    expect(calls).toEqual(['join']);
  });
});

// ---------------------------------------------------------------------------

describe('Expo config plugin', () => {
  const internal = plugin._internal;

  test('defaults are scheduled-only: no VoIP, no screen broadcast, no full-screen-intent permission', () => {
    const resolved = internal.resolveOptions({});
    expect(resolved.enableVoipPush).toBe(false);
    expect(resolved.enableScreenBroadcast).toBe(false);

    const permissions = internal.androidPermissions(resolved);
    expect(permissions).toContain('android.permission.FOREGROUND_SERVICE_PHONE_CALL');
    expect(permissions).toContain('android.permission.FOREGROUND_SERVICE_MICROPHONE');
    expect(permissions).not.toContain('android.permission.USE_FULL_SCREEN_INTENT');
    expect(permissions).not.toContain('android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION');

    const plist = internal.applyInfoPlist({}, resolved, null);
    expect(plist.UIBackgroundModes).toEqual(['audio']);
  });

  test('enableVoipPush adds the voip mode, full-screen intents and the early PushKit bootstrap', () => {
    const resolved = internal.resolveOptions({ enableVoipPush: true });
    expect(internal.androidPermissions(resolved)).toContain('android.permission.USE_FULL_SCREEN_INTENT');
    const plist = internal.applyInfoPlist({ UIBackgroundModes: ['remote-notification'] }, resolved, null);
    expect(plist.UIBackgroundModes).toEqual(['remote-notification', 'voip', 'audio']);
    expect((plist.MeetCallKit as Record<string, unknown>).enableVoipPush).toBe(true);

    const appDelegate = [
      'import Expo',
      '',
      '@main',
      'class AppDelegate: ExpoAppDelegate {',
      '  public override func application(',
      '    _ application: UIApplication,',
      '    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil',
      '  ) -> Bool {',
      '    return super.application(application, didFinishLaunchingWithOptions: launchOptions)',
      '  }',
      '}',
    ].join('\n');
    const once = internal.injectVoipBootstrap(appDelegate);
    expect(once).toContain('internal import MeetCallKit');
    expect(once).toContain('MeetCallKitBootstrap.startVoipPushRegistry()');
    expect(internal.injectVoipBootstrap(once)).toBe(once);
  });

  test('channel names, labels and adapter classes are parameterized per platform', () => {
    const resolved = internal.resolveOptions({
      channelName: 'Visit calls',
      nativeAdapterClass: { ios: 'VisitCallAdapter', android: 'com.example.visits.VisitCallAdapter' },
      labels: { answerLabel: 'Join visit', fallbackDisplayName: 'Your clinician' },
      handleType: 'generic',
      ringingTimeoutSeconds: 30,
    });
    expect(resolved.ios).toMatchObject({
      nativeAdapterClass: 'VisitCallAdapter',
      answerLabel: 'Join visit',
      fallbackDisplayName: 'Your clinician',
      handleType: 'generic',
      ringingTimeoutSeconds: 30,
    });
    expect(resolved.android).toMatchObject({
      nativeAdapterClass: 'com.example.visits.VisitCallAdapter',
      incomingChannelName: 'Visit calls',
      answerLabel: 'Join visit',
    });

    const manifest = { manifest: { application: [{ $: {} }] } } as {
      manifest: { application: Array<Record<string, unknown>> };
    };
    internal.applyAndroidManifest(manifest, resolved, (m) => (m as typeof manifest).manifest.application[0]);
    const application = manifest.manifest.application[0] as Record<string, Array<{ $: Record<string, string> }>>;
    const meta = application['meta-data']!.find((item) => item.$['android:name'] === internal.ANDROID_CONFIG_METADATA_KEY);
    expect(JSON.parse(meta!.$['android:value']!)).toMatchObject({ incomingChannelName: 'Visit calls' });
    expect(application.service![0]!.$['android:foregroundServiceType']).toBe('phoneCall|microphone|camera');

    expect(() => internal.resolveOptions({ handleType: 'sip' })).toThrow('handleType');
  });

  test('enableScreenBroadcast requires iosAppGroup and derives the extension identifiers', () => {
    const missing = internal.resolveOptions({ enableScreenBroadcast: true });
    expect(() => internal.resolveBroadcastOptions({ ios: { bundleIdentifier: 'com.example.visits' } }, missing)).toThrow(
      'iosAppGroup',
    );

    const resolved = internal.resolveOptions({ enableScreenBroadcast: true, iosAppGroup: 'group.com.example.visits' });
    const broadcast = internal.resolveBroadcastOptions(
      { name: 'Visits', ios: { bundleIdentifier: 'com.example.visits' } },
      resolved,
    ) as Record<string, string>;
    expect(broadcast).toMatchObject({
      appGroupIdentifier: 'group.com.example.visits',
      targetName: 'MeetScreenBroadcast',
      bundleIdentifier: 'com.example.visits.MeetScreenBroadcast',
      displayName: 'Visits',
    });
    const plist = internal.applyInfoPlist({}, resolved, broadcast);
    expect(plist.RTCAppGroupIdentifier).toBe('group.com.example.visits');
    expect(internal.androidPermissions(resolved)).toContain('android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION');
  });
});
