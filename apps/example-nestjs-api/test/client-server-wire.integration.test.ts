import { describe, expect, test } from 'bun:test';
import http from 'node:http';
import { MeetClient, type MediaEngineAdapter, type MediaTransportLike } from '@scriptechn/meet-client-core';
import { MeetingServer, MemoryRoomStateStore } from '@scriptechn/meet-server';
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
    async getUserMedia() {
      return {
        id: 'local-stream',
        getTracks: () => [],
        getAudioTracks: () => [],
        getVideoTracks: () => [],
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
      // 1. Doctor joins real MeetingServer
      await doctor.join({ roomId: 'wire-e2e', token: 'doc' });
      expect(doctor.getSnapshot().connectionState).toBe('connected');
      expect(doctor.getSnapshot().encryptionActive).toBe(true);

      // 2. Patient enters lobby -> Doctor MUST see patient in lobbyPeers via real lobby.peerWaiting! (H1)
      await patient.join({ roomId: 'wire-e2e', token: 'pat-lobby' });
      expect(patient.getSnapshot().connectionState).toBe('lobby');

      await new Promise((r) => setTimeout(r, 80));
      const waitingPeers = Object.values(doctor.getSnapshot().lobbyPeers);
      expect(waitingPeers.length).toBe(1);
      expect(waitingPeers[0]!.displayName).toBe('Patient Lobby');

      // 3. Doctor admits patient -> Patient transitions to connected, Doctor sees Patient in participants! (H1 + H2)
      await doctor.admitLobbyPeer(waitingPeers[0]!.peerId);
      await new Promise((r) => setTimeout(r, 120));

      expect(patient.getSnapshot().connectionState).toBe('connected');
      expect(Object.keys(doctor.getSnapshot().participants).length).toBe(2);
      expect(Object.keys(patient.getSnapshot().participants).length).toBe(2);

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
