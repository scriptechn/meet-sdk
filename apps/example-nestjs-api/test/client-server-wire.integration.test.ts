import { describe, expect, test } from 'bun:test';
import http from 'node:http';
import { MeetClient, type MediaEngineAdapter, type MediaTransportLike } from '@scriptechn/meet-client-core';
import Redis from 'ioredis';
import {
  MeetingServer,
  MemoryEventBus,
  MemoryRoomStateStore,
  RedisRoomStateStore,
} from '@scriptechn/meet-server';
import { createEmbeddedMediaDriver } from '@scriptechn/meet-media-worker';
import { createInMemoryMediasoupFactory } from '../src/media-driver.factory.js';

function createStubClientMediaAdapter(): MediaEngineAdapter {
  function makeTransport(id: string, direction: 'send' | 'recv'): MediaTransportLike {
    const handlers = new Map<string, Set<(...args: any[]) => void>>();
    const emit = (ev: string, ...args: any[]) => {
      for (const fn of handlers.get(ev) ?? []) fn(...args);
    };
    return {
      id,
      direction,
      closed: false,
      connectionState: 'connected',
      on(ev, fn) {
        let s = handlers.get(ev);
        if (!s) {
          s = new Set();
          handlers.set(ev, s);
        }
        s.add(fn);
      },
      off(ev, fn) {
        handlers.get(ev)?.delete(fn);
      },
      async produce(options: Record<string, unknown>) {
        const track = options.track as any;
        const appData = (options.appData ?? {}) as Record<string, unknown>;
        let prodId = '';
        await new Promise<void>((resolve, reject) => {
          emit(
            'produce',
            { kind: track.kind, rtpParameters: { codecs: [] }, appData },
            ({ id: pid }: { id: string }) => {
              prodId = pid;
              resolve();
            },
            reject,
          );
        });
        return {
          id: prodId,
          kind: track.kind,
          track,
          paused: false,
          closed: false,
          appData,
          pause() {},
          resume() {},
          close() {},
          on() {},
        };
      },
      async consume(params: Record<string, unknown>) {
        return {
          id: String(params.id),
          producerId: String(params.producerId),
          kind: params.kind as 'audio' | 'video',
          track: {
            id: `track-${String(params.id)}`,
            kind: params.kind as 'audio' | 'video',
            enabled: true,
            readyState: 'live' as const,
            stop() {},
          },
          paused: false,
          closed: false,
          appData: (params.appData ?? {}) as Record<string, unknown>,
          pause() {},
          resume() {},
          close() {},
          on() {},
        };
      },
      async restartIce() {},
      async updateIceServers() {},
      close() {},
    };
  }

  return {
    createDevice() {
      let loaded = false;
      return {
        handlerName: 'Stub',
        get loaded() {
          return loaded;
        },
        rtpCapabilities: { codecs: [], headerExtensions: [] },
        canProduce: () => true,
        async load() {
          loaded = true;
        },
        createSendTransport(opts: Record<string, unknown>) {
          return makeTransport(String(opts.id), 'send');
        },
        createRecvTransport(opts: Record<string, unknown>) {
          return makeTransport(String(opts.id), 'recv');
        },
      };
    },
    async getUserMedia(constraints: MediaStreamConstraints = {}) {
      const tracks: any[] = [];
      if (constraints.audio) {
        tracks.push({
          id: `local-audio-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'audio',
          enabled: true,
          readyState: 'live',
          stop() {},
        });
      }
      if (constraints.video) {
        tracks.push({
          id: `local-video-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'video',
          enabled: true,
          readyState: 'live',
          stop() {},
        });
      }
      return {
        id: 'local-stream',
        getTracks: () => tracks,
        getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
        getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
      };
    },
    createMediaStream(tracks) {
      return {
        id: `stream-${tracks[0]?.id ?? 'empty'}`,
        getTracks: () => [...tracks],
        getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
        getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
      };
    },
  };
}

describe('Real MeetClient <-> Real MeetingServer Wire Compatibility (H1 + H2)', () => {
  test('peer.joined, lobby.peerWaiting, lobby.peerAdmitted + room.state, and encrypted chat match with zero mocked events', async () => {
    const media = createEmbeddedMediaDriver({
      announcedIp: '127.0.0.1',
      engineFactory: createInMemoryMediasoupFactory(),
    });
    const server = new MeetingServer({
      stateStore: new MemoryRoomStateStore(),
      media,
      auth: {
        async authorizeJoin({ token }) {
          if (token === 'doc') {
            return {
              participantId: 'doc-1',
              displayName: 'Dr. Real',
              role: 'doctor',
              permissions: ['media:audio', 'media:video', 'chat:send', 'room:lobby'],
            };
          }
          if (token === 'pat-lobby') {
            return {
              lobby: true,
              participant: {
                participantId: 'pat-1',
                displayName: 'Patient Lobby',
                role: 'patient',
                permissions: ['media:audio', 'media:video', 'chat:send'],
              },
            };
          }
          return { denied: true, reason: 'Bad token' };
        },
      },
      ice: {
        async getIceServers() {
          return [{ urls: 'turns:turn.example:443', username: 'u', credential: 'p' }];
        },
      },
    });

    const httpServer = http.createServer();
    server.attach(httpServer, { path: '/meet-ws' });
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = (httpServer.address() as any).port;
    const wsUrl = `ws://127.0.0.1:${port}/meet-ws`;

    const doctor = new MeetClient({
      url: wsUrl,
      mediaAdapter: createStubClientMediaAdapter(),
      transportOptions: { WebSocket: WebSocket as any },
    });
    const patient = new MeetClient({
      url: wsUrl,
      mediaAdapter: createStubClientMediaAdapter(),
      transportOptions: { WebSocket: WebSocket as any },
    });

    try {
      // 1. Doctor joins real MeetingServer AND starts audio + video BEFORE admitting lobby patient!
      await doctor.join({ roomId: 'wire-e2e', token: 'doc', audio: true, video: true });
      expect(doctor.getSnapshot().connectionState).toBe('connected');
      expect(doctor.getSnapshot().encryptionActive).toBe(true);
      expect(doctor.getSnapshot().micMuted).toBe(false);
      expect(doctor.getSnapshot().camOff).toBe(false);

      // 2. Patient enters lobby -> Doctor MUST see patient in lobbyPeers via real lobby.peerWaiting! (H1)
      await patient.join({ roomId: 'wire-e2e', token: 'pat-lobby' });
      expect(patient.getSnapshot().connectionState).toBe('lobby');

      await new Promise((r) => setTimeout(r, 80));
      const waitingPeers = Object.values(doctor.getSnapshot().lobbyPeers);
      expect(waitingPeers.length).toBe(1);
      expect(waitingPeers[0]!.displayName).toBe('Patient Lobby');

      // 3. Doctor admits patient -> Patient receives BOTH lobby.peerAdmitted + room.state over real WS,
      //    transitions to connected, AND consumes BOTH Doctor audio and Doctor video (MS-07)!
      await doctor.admitLobbyPeer(waitingPeers[0]!.peerId);
      await new Promise((r) => setTimeout(r, 150));

      expect(patient.getSnapshot().connectionState).toBe('connected');
      expect(Object.keys(doctor.getSnapshot().participants).length).toBe(2);
      expect(Object.keys(patient.getSnapshot().participants).length).toBe(2);

      const doctorPeerId = doctor.getSnapshot().me!.peerId;
      const doctorStreamsOnPatient = patient.getSnapshot().remoteStreamsByPeer[doctorPeerId];
      expect(doctorStreamsOnPatient?.audio).toBeDefined();
      expect(doctorStreamsOnPatient?.video).toBeDefined();
      expect(Object.keys(patient.getSnapshot().remoteStreams)).toHaveLength(2);

      // 4. Doctor sends real ECDH+AES-256-GCM encrypted chat -> Patient receives & decrypts automatically!
      await doctor.sendChatMessage({ text: 'Welcome from the lobby!' });
      await new Promise((r) => setTimeout(r, 80));

      expect(patient.getSnapshot().messages.some((m) => m.text === 'Welcome from the lobby!')).toBe(true);
    } finally {
      await doctor.destroy();
      await patient.destroy();
      await server.close();
      await media.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
    }
  });
});

type EncryptionMode = 'disabled' | 'optional' | 'required';

/**
 * Real pods sharing one room store, with one doctor who admits and patients who wait. The store
 * is real Redis when `REDIS_TEST_URL` is set, and in-process memory otherwise.
 */
async function startPods(options: {
  pods?: number;
  encryption?: EncryptionMode;
  maxParticipantsPerRoom?: number;
  disconnectGraceMs?: number;
  /** Called while a dropped device is halfway through resuming, which waits for it. */
  duringResume?: () => Promise<void>;
}) {
  const media = createEmbeddedMediaDriver({
    announcedIp: '127.0.0.1',
    engineFactory: createInMemoryMediasoupFactory(),
  });
  const redisUrl = process.env.REDIS_TEST_URL;
  const redisConnections: Redis[] = [];
  const keyPrefix = `meet_wire_${crypto.randomUUID()}:`;
  const memoryStore = new MemoryRoomStateStore({ eventBus: new MemoryEventBus() });
  const createStore = () => {
    if (!redisUrl) return memoryStore;
    const redis = new Redis(redisUrl);
    redisConnections.push(redis);
    return new RedisRoomStateStore({ redis, keyPrefix });
  };
  const holdResumes = (store: MemoryRoomStateStore | RedisRoomStateStore) => {
    const publish = store.publishRoomEvent.bind(store);
    store.publishRoomEvent = async (roomId, envelope) => {
      const { control } = envelope;
      if (control?.kind === 'evictSession' && control.reason?.startsWith('Session resumed')) {
        await options.duringResume?.();
      }
      await publish(roomId, envelope);
    };
    return store;
  };
  const left: Array<{ peerId: string; reason: string }> = [];
  const pods: Array<{ url: string; stop: () => Promise<void> }> = [];

  for (let i = 0; i < (options.pods ?? 1); i += 1) {
    const server = new MeetingServer({
      podId: `pod-${i}`,
      stateStore: i === 0 ? holdResumes(createStore()) : createStore(),
      media,
      ...(options.encryption ? { encryption: { mode: options.encryption } } : {}),
      ...(options.maxParticipantsPerRoom !== undefined
        ? { maxParticipantsPerRoom: options.maxParticipantsPerRoom }
        : {}),
      ...(options.disconnectGraceMs !== undefined
        ? { disconnectGraceMs: options.disconnectGraceMs }
        : {}),
      events: {
        onParticipantLeft: ({ participant, reason }) => {
          left.push({ peerId: participant.peerId, reason });
        },
      },
      auth: {
        async authorizeJoin({ token }) {
          const patient = {
            peerId: 'patient-peer',
            participantId: 'pat-1',
            displayName: 'Patient',
            role: 'patient',
            permissions: ['media:audio', 'media:video', 'chat:send'] as const,
          };
          if (token === 'pat') return { ...patient, permissions: [...patient.permissions] };
          if (token === 'pat-lobby') {
            return { lobby: true, participant: { ...patient, permissions: [...patient.permissions] } };
          }
          return {
            peerId: 'doctor-peer',
            participantId: 'doc-1',
            displayName: 'Dr. Real',
            role: 'doctor',
            permissions: ['media:audio', 'media:video', 'chat:send', 'room:lobby'],
          };
        },
      },
      ice: { getIceServers: async () => [] },
    });
    const httpServer = http.createServer();
    server.attach(httpServer, { path: '/meet-ws' });
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    pods.push({
      url: `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}/meet-ws`,
      stop: async () => {
        await server.close();
        await new Promise<void>((r) => httpServer.close(() => r()));
      },
    });
  }

  const clients: MeetClient[] = [];
  return {
    left,
    device(pod = 0): MeetClient {
      const client = new MeetClient({
        url: pods[pod]!.url,
        mediaAdapter: createStubClientMediaAdapter(),
        transportOptions: {
          WebSocket: WebSocket as any,
          reconnectBaseDelayMs: 150,
          reconnectMaxDelayMs: 150,
        },
      });
      clients.push(client);
      return client;
    },
    async stop() {
      for (const client of clients) await client.destroy();
      for (const pod of pods) await pod.stop();
      for (const redis of redisConnections) redis.disconnect();
      await media.close();
    },
  };
}

async function until(check: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Drops the network under a client, as a phone losing signal does. */
function dropNetwork(client: MeetClient): void {
  (client as unknown as { transport: { socket: WebSocket } }).transport.socket.close();
}

describe('MS-10: a newer join replaces the older device', () => {
  test('in the lobby: the first device ends with the reason and only the second is let in', async () => {
    const env = await startPods({});
    try {
      const doctor = env.device();
      await doctor.join({ roomId: 'r', token: 'doc', audio: true });
      const laptop = env.device();
      await laptop.join({ roomId: 'r', token: 'pat-lobby' });
      const phone = env.device();
      await phone.join({ roomId: 'r', token: 'pat-lobby' });

      await until(() => laptop.getSnapshot().connectionState === 'ended', 'the laptop ends');
      expect(laptop.getSnapshot().endedReason).toBe('replaced');
      expect(laptop.getSnapshot().error).toBeNull();
      expect(phone.getSnapshot().connectionState).toBe('lobby');
      await until(
        () => Object.keys(doctor.getSnapshot().lobbyPeers).join() === 'patient-peer',
        'the doctor sees the patient waiting',
      );

      await doctor.admitLobbyPeer('patient-peer');
      await until(() => phone.getSnapshot().connectionState === 'connected', 'the phone is let in');

      // Longer than the reconnect delay: the laptop must stay out by itself
      await new Promise((r) => setTimeout(r, 500));
      expect(laptop.getSnapshot().connectionState).toBe('ended');
      expect(phone.getSnapshot().connectionState).toBe('connected');
    } finally {
      await env.stop();
    }
  });

  test('in a full call, across pods: the old media is dropped and the new device is seen', async () => {
    const env = await startPods({ pods: 2, maxParticipantsPerRoom: 2 });
    try {
      const doctor = env.device(0);
      await doctor.join({ roomId: 'r', token: 'doc', audio: true, video: true });
      const laptop = env.device(0);
      await laptop.join({ roomId: 'r', token: 'pat', audio: true, video: true });
      await until(
        () => Object.keys(doctor.getSnapshot().remoteStreams).length === 2,
        'the doctor receives the laptop',
      );
      const oldStreams = Object.keys(doctor.getSnapshot().remoteStreams);

      const phone = env.device(1);
      await phone.join({ roomId: 'r', token: 'pat', audio: true, video: true });
      await until(() => laptop.getSnapshot().connectionState === 'ended', 'the laptop ends');
      expect(laptop.getSnapshot().endedReason).toBe('replaced');

      await until(() => {
        const now = Object.keys(doctor.getSnapshot().remoteStreams);
        return now.length === 2 && now.every((id) => !oldStreams.includes(id));
      }, 'the doctor receives only the phone');
      expect(Object.keys(doctor.getSnapshot().participants).sort()).toEqual([
        'doctor-peer',
        'patient-peer',
      ]);
      expect(Object.keys(phone.getSnapshot().participants).sort()).toEqual([
        'doctor-peer',
        'patient-peer',
      ]);
      expect(env.left).toEqual([{ peerId: 'patient-peer', reason: 'replaced' }]);
    } finally {
      await env.stop();
    }
  });

  test('a replaced device that was offline cannot take the call back, nor time the new one out', async () => {
    const env = await startPods({ pods: 2, disconnectGraceMs: 400 });
    try {
      const doctor = env.device(0);
      await doctor.join({ roomId: 'r', token: 'doc' });
      const laptop = env.device(0);
      await laptop.join({ roomId: 'r', token: 'pat', audio: true });

      dropNetwork(laptop);
      await until(() => laptop.getSnapshot().connectionState === 'reconnecting', 'the laptop is offline');
      const phone = env.device(1);
      await phone.join({ roomId: 'r', token: 'pat', audio: true });

      await until(() => laptop.getSnapshot().connectionState === 'ended', 'the laptop ends');
      expect(laptop.getSnapshot().endedReason).toBe('replaced');

      // Past pod 0's grace period for the laptop's dropped session
      await new Promise((r) => setTimeout(r, 700));
      expect(phone.getSnapshot().connectionState).toBe('connected');
      expect(Object.keys(doctor.getSnapshot().participants)).toContain('patient-peer');
    } finally {
      await env.stop();
    }
  });

  test('a device replaced while it is resuming does not stay in the call beside the new one', async () => {
    let resuming = () => {};
    const halfway = new Promise<void>((r) => (resuming = r));
    const env = await startPods({
      pods: 2,
      duringResume: async () => {
        resuming();
        await new Promise((r) => setTimeout(r, 400));
      },
    });
    try {
      const doctor = env.device(0);
      await doctor.join({ roomId: 'r', token: 'doc' });
      const laptop = env.device(0);
      await laptop.join({ roomId: 'r', token: 'pat', audio: true });

      dropNetwork(laptop);
      await halfway;
      const phone = env.device(1);
      await phone.join({ roomId: 'r', token: 'pat', audio: true });

      await until(() => laptop.getSnapshot().connectionState === 'ended', 'the laptop ends');
      expect(laptop.getSnapshot().endedReason).toBe('replaced');

      // The place is the phone's: it can lose signal and come back
      dropNetwork(phone);
      await until(() => phone.getSnapshot().connectionState === 'reconnecting', 'the phone is offline');
      await until(() => phone.getSnapshot().connectionState === 'connected', 'the phone resumes');
    } finally {
      await env.stop();
    }
  });

  test('one device that loses signal still resumes its own session', async () => {
    const env = await startPods({});
    try {
      const doctor = env.device();
      await doctor.join({ roomId: 'r', token: 'doc' });
      const phone = env.device();
      await phone.join({ roomId: 'r', token: 'pat', audio: true });
      dropNetwork(phone);
      await until(() => phone.getSnapshot().connectionState === 'reconnecting', 'the phone is offline');
      await until(() => phone.getSnapshot().connectionState === 'connected', 'the phone resumes');
      expect(env.left).toEqual([]);
    } finally {
      await env.stop();
    }
  });
});

describe('MS-09: chat history after a join or rejoin', () => {
  for (const encryption of ['disabled', 'optional', 'required'] as const) {
    test(`a rejoined patient reads the earlier messages with encryption ${encryption}`, async () => {
      const env = await startPods({ encryption });
      try {
        const doctor = env.device();
        await doctor.join({ roomId: 'r', token: 'doc' });
        const first = env.device();
        await first.join({ roomId: 'r', token: 'pat' });
        await doctor.sendChatMessage({ text: 'Take one tablet daily' });
        await first.sendChatMessage({ text: 'Thank you' });
        await first.leave();

        const again = env.device();
        await again.join({ roomId: 'r', token: 'pat' });
        expect(again.getSnapshot().encryptionActive).toBe(encryption !== 'disabled');
        const history = await again.getChatHistory();
        expect(history.map((m) => m.text)).toEqual(['Take one tablet daily', 'Thank you']);
        expect(again.getSnapshot().messages.map((m) => m.text)).toEqual([
          'Take one tablet daily',
          'Thank you',
        ]);
        // Loading twice must not show messages twice
        await again.getChatHistory();
        expect(again.getSnapshot().messages).toHaveLength(2);
      } finally {
        await env.stop();
      }
    });
  }
});
