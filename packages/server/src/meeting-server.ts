import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  ChatPlaintextPayloadSchema,
  MeetProtocolError,
  type ActiveSpeakerEvent,
  type AudioOnlyReason,
  type ChatMessage,
  type ChatReplyPreview,
  type ClientAction,
  type MediaAudioLevelsEvent,
  type ParticipantSnapshot,
  type ProducerSummary,
  type RecordingArtifact,
  type SilentRecordingTrack,
  type RecordingConsentState,
  type RecordingStopReason,
  type RoomStateSnapshot,
  type TranscriptDocument,
  type WireEventFrame,
  type WireRequestFrame,
  type ProducerLossResult,
  type WireResponseFrame,
} from '@scriptechn/meet-protocol';
import { ChatService } from './chat-service.js';
import { CryptoSessionManager, type ActiveCryptoSession } from './crypto-session.js';
import {
  ConnectionRateLimiter,
  authorizeAndValidateAction,
  parseWireRequest,
} from './policy.js';
import { MemoryRoomStateStore } from './state/memory-store.js';
import { RedisRoomStateStore } from './state/redis-store.js';
import type { RoomStateStore } from './state/store.js';
import type {
  AttachOptions,
  AttachedServerHandle,
  AuditEvent,
  AuthorizedParticipant,
  AutomaticRecordingOptions,
  CloseRoomOptions,
  LobbyLeftReason,
  MeetingServerOptions,
  ProducerRecord,
  RoomEventEnvelope,
  RoomRecord,
  RoomRecordingRecord,
  SessionRecord,
} from './types.js';

/** A quick reconnect stays unseen by the others; longer than this and they are told. */
const AWAY_AFTER_CLOSE_MS = 2_000;
/** How long a media server may take to answer whether it still has a room. */
const ROUTER_PROBE_TIMEOUT_MS = 3_000;

const ACTIVE_RECORDING_STATUSES = new Set([
  'consent_pending',
  'starting',
  'recording',
  'stopping',
]);

function isStuckStopping(record: RoomRecordingRecord): boolean {
  return record.status === 'stopping' && Date.now() - record.updatedAt > 30_000;
}

/** Internal: the room ended before its recorder was ready, so nothing failed. */
class RoomEndedDuringStartError extends Error {}

const TYPING_THROTTLE_MS = 800;

export interface MeetingServerStats {
  readonly connections: number;
  readonly roomLocalConnections: number;
  readonly roomSubscriptions: number;
  readonly disconnectTimers: number;
  readonly ipConnectionEntries: number;
}

interface ClientConnection {
  connectionId: string;
  ws: WebSocket;
  state: 'unauthenticated' | 'lobby' | 'joined';
  roomId?: string;
  sessionId?: string;
  peerId?: string;
  participant?: ParticipantSnapshot;
  cryptoSession?: ActiveCryptoSession;
  rtpCapabilities?: Record<string, unknown>;
  rateLimiter: ConnectionRateLimiter;
  remoteAddress?: string;
  headers?: Record<string, string | string[] | undefined>;
  isAlive: boolean;
  lastHeardAt: number;
  /** Nothing was heard from this socket for a while, though it is still open. */
  silent: boolean;
  closed: boolean;
  /** WebSocket close code, once closed. Tells an app that was closed from a line that broke. */
  closeCode?: number;
  leftExplicitly: boolean;
  lastTypingState?: boolean;
  lastTypingBroadcastAt?: number;
  joinTimer?: ReturnType<typeof setTimeout>;
  closeTimer?: ReturnType<typeof setTimeout>;
  frameQueue: Promise<void>;
}

interface AttachedHttpEntry {
  httpServer: HttpServer;
  wss: WebSocketServer;
  path: string;
  upgradeHandler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  heartbeatTimer: ReturnType<typeof setInterval>;
  silenceTimer: ReturnType<typeof setInterval>;
}

function normalizeWsPath(rawPath?: string): string {
  const path = (rawPath ?? '/meet-ws').trim();
  if (!path.startsWith('/')) return `/${path}`;
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function toProducerSummary(record: ProducerRecord): ProducerSummary {
  return {
    producerId: record.producerId,
    peerId: record.peerId,
    kind: record.kind,
    source: record.source,
    paused: record.paused,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Stateless, horizontally scalable meeting control plane.
 *
 * All room, session, media-object, pending-upload, chat-history, and recording state lives
 * in `RoomStateStore` (Redis or shared MemoryRoomStateStore), while WebSocket sockets and
 * ephemeral per-session ECDH keys stay strictly pod-local.
 */
export class MeetingServer {
  readonly podId: string;
  readonly stateStore: RoomStateStore;

  private readonly options: MeetingServerOptions;
  private readonly ownsStateStore: boolean;
  private readonly cryptoManager: CryptoSessionManager;
  private readonly chatService: ChatService;

  private readonly connections = new Map<string, ClientConnection>();
  private readonly socketToConn = new WeakMap<WebSocket, ClientConnection>();
  private readonly ipConnectionCounts = new Map<string, number>();
  private readonly roomLocalConnections = new Map<string, Set<string>>();
  private readonly roomUnsubscribers = new Map<string, () => Promise<void>>();
  private readonly roomSubPending = new Map<string, Promise<void>>();
  private readonly disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly attachedServers = new Set<AttachedHttpEntry>();
  private readonly driverUnsubscribers: Array<() => void> = [];
  private readonly notifiedTranscripts = new Set<string>();
  private readonly lastActiveSpeakerByRoom = new Map<string, string | null>();
  /** Recordings whose recorder session lives on this pod (recordingId -> roomId). */
  private readonly ownedRecordings = new Map<string, string>();
  private staleSweepTimer: ReturnType<typeof setInterval> | null = null;
  private staleSweepRunning = false;
  private readonly recordingOwnedSince = new Map<string, number>();
  private podBeatTimer: ReturnType<typeof setInterval> | null = null;
  private beatRunning = false;

  private closing = false;

  constructor(options: MeetingServerOptions) {
    this.options = options;
    this.podId = options.podId ?? `pod_${crypto.randomUUID().slice(0, 8)}`;

    if (options.stateStore) {
      this.stateStore = options.stateStore;
      this.ownsStateStore = false;
    } else if (options.redis) {
      this.stateStore = new RedisRoomStateStore({
        redis: options.redis,
        keyPrefix: options.redisKeyPrefix,
        encryptionKey: options.encryption?.redisEncryptionKey,
      });
      this.ownsStateStore = true;
    } else {
      this.stateStore = new MemoryRoomStateStore();
      this.ownsStateStore = true;
    }

    this.cryptoManager = new CryptoSessionManager(options.encryption?.mode ?? 'optional');
    this.chatService = new ChatService({
      stateStore: this.stateStore,
      storage: options.storage,
      uploadPolicy: options.uploadPolicy,
      chatConfig: options.chat,
    });

    if (options.media.onNodeLost) {
      const unsub = options.media.onNodeLost((nodeId) => {
        void this.handleMediaNodeLost(nodeId);
      });
      this.driverUnsubscribers.push(unsub);
    }

    if (options.media.onAudioLevels) {
      const unsub = options.media.onAudioLevels((event) => {
        this.handleAudioLevels(event);
      });
      this.driverUnsubscribers.push(unsub);
    }

    if (options.recorder) {
      const unsub = options.recorder.onArtifactEvent((artifact) => {
        void this.handleRecordingArtifact(artifact);
      });
      this.driverUnsubscribers.push(unsub);
      const unsubSilent = options.recorder.onTrackSilent?.((track) => {
        void this.handleSilentRecordingTrack(track);
      });
      if (unsubSilent) this.driverUnsubscribers.push(unsubSilent);
    }

    if (options.transcription) {
      const unsub = options.transcription.onTranscriptReady((doc) => {
        void this.handleTranscriptReady(doc);
      });
      this.driverUnsubscribers.push(unsub);
    }

    if (options.recording?.automatic && !options.recorder) {
      options.logger?.error?.('recording.automatic is set without a recorder: nothing will be recorded');
    }

    if (options.recorder) {
      this.podBeatTimer = setInterval(() => void this.beat(), Math.ceil(this.podGoneAfterMs() / 3));
      this.podBeatTimer.unref();
    }

    const sweepIntervalMs = options.staleParticipantSweepIntervalMs ?? 30_000;
    if (sweepIntervalMs > 0) {
      this.staleSweepTimer = setInterval(() => {
        void this.sweepStaleParticipants();
      }, sweepIntervalMs);
      if (typeof this.staleSweepTimer.unref === 'function') {
        this.staleSweepTimer.unref();
      }
    }
  }

  /**
   * Returns live pod-local connection, room-subscription, and timer counters for
   * observability, Prometheus metrics, and leak verification.
   */
  getStats(): MeetingServerStats {
    return {
      connections: this.connections.size,
      roomLocalConnections: this.roomLocalConnections.size,
      roomSubscriptions: this.roomUnsubscribers.size,
      disconnectTimers: this.disconnectTimers.size,
      ipConnectionEntries: this.ipConnectionCounts.size,
    };
  }

  /**
   * Attaches the meeting WebSocket endpoint onto an existing Node HTTP server
   * using `WebSocketServer({ noServer: true })` so other WebSocket upgrade paths
   * on the host application (e.g. `/ws`) are left completely untouched.
   */
  attach(httpServer: HttpServer, attachOptions?: AttachOptions): AttachedServerHandle {
    const path = normalizeWsPath(attachOptions?.path);
    const maxPayload = this.options.maxPayloadBytes ?? 256 * 1024;
    // Disable perMessageDeflate to avoid ~300KB zlib context per socket and cut WS CPU >50% on encrypted/small JSON frames
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload,
      perMessageDeflate: false,
    });

    wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      this.handleNewSocket(ws, req);
    });

    const upgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (this.closing) {
        socket.destroy();
        return;
      }

      let pathname: string;
      try {
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
        pathname = url.pathname;
      } catch {
        return;
      }

      if (pathname !== path) {
        return;
      }

      // Optional Origin allowlist (H7)
      if (this.options.allowedOrigins && this.options.allowedOrigins.length > 0) {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        if (origin && !this.options.allowedOrigins.includes(origin)) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      // Per-IP connection cap (H7)
      const maxPerIp = this.options.maxConnectionsPerIp ?? 50;
      const ip = req.socket.remoteAddress ?? 'unknown';
      const currentForIp = this.ipConnectionCounts.get(ip) ?? 0;
      if (currentForIp >= maxPerIp) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    };

    httpServer.on('upgrade', upgradeHandler);

    const heartbeatIntervalMs = this.options.heartbeatIntervalMs ?? 25_000;
    const heartbeatTimer = setInterval(() => {
      for (const ws of wss.clients) {
        const conn = this.findConnectionBySocket(ws);
        if (!conn) continue;
        if (!conn.isAlive) {
          ws.terminate();
          continue;
        }
        conn.isAlive = false;
        try {
          ws.ping();
        } catch {
          // Ignore ping failures on closing sockets
        }
      }
    }, heartbeatIntervalMs);
    heartbeatTimer.unref();
    const silenceTimer = this.watchForSilence(wss);

    const entry: AttachedHttpEntry = {
      httpServer,
      wss,
      path,
      upgradeHandler,
      heartbeatTimer,
      silenceTimer,
    };
    this.attachedServers.add(entry);

    return {
      path,
      close: async () => {
        await this.detachEntry(entry);
      },
    };
  }

  /**
   * Gracefully shuts down this pod without wiping shared room/session state in Redis,
   * allowing clients to reconnect and call `session.resume` on another pod seamlessly.
   */
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    await this.handOverOwnedRecordings();

    if (this.staleSweepTimer) {
      clearInterval(this.staleSweepTimer);
      this.staleSweepTimer = null;
    }
    if (this.podBeatTimer) {
      clearInterval(this.podBeatTimer);
      this.podBeatTimer = null;
    }

    for (const timer of this.disconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.disconnectTimers.clear();

    for (const conn of this.connections.values()) {
      if (conn.joinTimer) {
        clearTimeout(conn.joinTimer);
        conn.joinTimer = undefined;
      }
      if (conn.closeTimer) {
        clearTimeout(conn.closeTimer);
        conn.closeTimer = undefined;
      }
    }

    for (const unsub of this.driverUnsubscribers.splice(0)) {
      try {
        unsub();
      } catch {
        // Ignore
      }
    }

    const entries = [...this.attachedServers];
    this.attachedServers.clear();
    await Promise.all(entries.map((entry) => this.detachEntry(entry)));

    const unsubs = [...this.roomUnsubscribers.values()];
    this.roomUnsubscribers.clear();
    this.roomSubPending.clear();
    this.roomLocalConnections.clear();
    this.connections.clear();
    this.ipConnectionCounts.clear();
    this.lastActiveSpeakerByRoom.clear();

    await Promise.all(
      unsubs.map(async (unsub) => {
        try {
          await unsub();
        } catch {
          // Ignore
        }
      }),
    );

    if (this.ownsStateStore) {
      await this.stateStore.close();
    }
  }

  private async detachEntry(entry: AttachedHttpEntry): Promise<void> {
    clearInterval(entry.heartbeatTimer);
    clearInterval(entry.silenceTimer);
    entry.httpServer.off('upgrade', entry.upgradeHandler);
    this.attachedServers.delete(entry);

    for (const client of entry.wss.clients) {
      try {
        client.close(1001, 'Server shutting down');
      } catch {
        client.terminate();
      }
    }

    await new Promise<void>((resolve) => {
      entry.wss.close(() => resolve());
    });
  }

  private findConnectionBySocket(ws: WebSocket): ClientConnection | undefined {
    return this.socketToConn.get(ws);
  }

  private handleNewSocket(ws: WebSocket, req: IncomingMessage): void {
    const ip = req.socket.remoteAddress ?? 'unknown';
    this.ipConnectionCounts.set(ip, (this.ipConnectionCounts.get(ip) ?? 0) + 1);

    const conn: ClientConnection = {
      connectionId: crypto.randomUUID(),
      ws,
      state: 'unauthenticated',
      rateLimiter: new ConnectionRateLimiter(this.options.rateLimit),
      remoteAddress: req.socket.remoteAddress,
      headers: req.headers,
      isAlive: true,
      lastHeardAt: Date.now(),
      silent: false,
      closed: false,
      leftExplicitly: false,
      frameQueue: Promise.resolve(),
    };

    this.connections.set(conn.connectionId, conn);
    this.socketToConn.set(ws, conn);

    // Close unauthenticated sockets that do not join within joinTimeoutMs (H7)
    const joinTimeoutMs = this.options.joinTimeoutMs ?? 10_000;
    if (joinTimeoutMs > 0) {
      conn.joinTimer = setTimeout(() => {
        if (!conn.closed && conn.state === 'unauthenticated') {
          try {
            ws.close(4008, 'Authentication timeout');
          } catch {
            ws.terminate();
          }
        }
      }, joinTimeoutMs);
      conn.joinTimer.unref();
    }

    ws.on('pong', () => this.heardFrom(conn));

    ws.on('message', (data: RawData) => {
      this.heardFrom(conn);
      const text = rawDataToString(data);
      // Process frames sequentially per connection so concurrent join/leave frames cannot race (C2)
      conn.frameQueue = conn.frameQueue
        .catch(() => {})
        .then(() => this.handleRawMessage(conn, text));
    });

    ws.on('close', (code: number) => {
      conn.closed = true;
      conn.closeCode = code;
      if (conn.joinTimer) {
        clearTimeout(conn.joinTimer);
        conn.joinTimer = undefined;
      }
      if (conn.closeTimer) {
        clearTimeout(conn.closeTimer);
        conn.closeTimer = undefined;
      }
      this.connections.delete(conn.connectionId);
      const nextCount = (this.ipConnectionCounts.get(ip) ?? 1) - 1;
      if (nextCount <= 0) this.ipConnectionCounts.delete(ip);
      else this.ipConnectionCounts.set(ip, nextCount);
      // Serialize socket-close cleanup behind in-flight frames (e.g. session.leave / session.join)
      // so rapid leave + TCP close never races to spawn a leaked disconnectTimer or room subscription.
      conn.frameQueue = conn.frameQueue
        .catch(() => {})
        .then(() => this.handleSocketClosed(conn));
    });

    ws.on('error', () => {
      // Closed event handles cleanup
    });
  }

  private connectionLostAfterMs(): number {
    return this.options.connectionLostAfterMs ?? 7_000;
  }

  /**
   * When a network just stops, its socket stays open for a long time. So sockets are pinged often,
   * and one that stops answering marks its person as away. The socket itself is left alone: if the
   * line comes back within the heartbeat, the call goes on without a reconnect.
   */
  private watchForSilence(wss: WebSocketServer): ReturnType<typeof setInterval> {
    const lostAfterMs = this.connectionLostAfterMs();
    const tickMs = Math.max(20, Math.floor(lostAfterMs / 7));
    let lastTickAt = Date.now();
    let ticks = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      // This process was busy or asleep: what arrived meanwhile hasn't been read yet
      const stalledMs = Math.max(0, now - lastTickAt - tickMs * 2);
      lastTickAt = now;
      ticks += 1;
      for (const ws of wss.clients) {
        const conn = this.findConnectionBySocket(ws);
        if (!conn || conn.closed) continue;
        conn.lastHeardAt += stalledMs;
        if (ticks % 3 === 0) {
          try {
            ws.ping();
          } catch {
            // Ignore ping failures on closing sockets
          }
        }
        if (!conn.silent && now - conn.lastHeardAt >= lostAfterMs) {
          conn.silent = true;
          this.queueAway(conn, true);
        }
      }
    }, tickMs);
    timer.unref();
    return timer;
  }

  private heardFrom(conn: ClientConnection): void {
    conn.isAlive = true;
    conn.lastHeardAt = Date.now();
    if (conn.silent) {
      conn.silent = false;
      this.queueAway(conn, false);
    }
  }

  /** In order with the connection's own frames, so a leave or a newer mark is never overwritten. */
  private queueAway(conn: ClientConnection, away: boolean): void {
    conn.frameQueue = conn.frameQueue
      .catch(() => {})
      .then(async () => {
        if (conn.closed || conn.silent !== away) return;
        await this.setPeerAway(conn, away);
      })
      .catch(() => {});
  }

  private clearDisconnectTimer(connectionId?: string): void {
    if (!connectionId) return;
    const existing = this.disconnectTimers.get(connectionId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.disconnectTimers.delete(connectionId);
    }
  }

  private scheduleSocketClose(conn: ClientConnection, code: number, reason: string): void {
    if (conn.closeTimer) {
      clearTimeout(conn.closeTimer);
    }
    conn.closeTimer = setTimeout(() => {
      conn.closeTimer = undefined;
      if (conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.close(code, reason);
      }
    }, 20);
    conn.closeTimer.unref();
  }

  private sendRaw(ws: WebSocket, serialized: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(serialized);
    } catch {
      // Ignore send errors on closing sockets
    }
  }

  private sendJson(ws: WebSocket, frame: WireResponseFrame | WireEventFrame): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Ignore send errors on closing sockets
    }
  }

  private sendResponse(
    conn: ClientConnection,
    id: string,
    data?: unknown,
  ): void {
    this.sendJson(conn.ws, {
      type: 'res',
      id,
      ok: true,
      ...(data !== undefined ? { data } : {}),
    });
  }

  private sendErrorResponse(
    conn: ClientConnection,
    id: string,
    error: MeetProtocolError,
  ): void {
    this.sendJson(conn.ws, {
      type: 'res',
      id,
      ok: false,
      error: error.toWire(),
    });
  }

  private emitAudit(event: Omit<AuditEvent, 'timestamp'>): void {
    if (!this.options.events?.onAuditEvent) return;
    void Promise.resolve(
      this.options.events.onAuditEvent({
        ...event,
        timestamp: Date.now(),
      }),
    ).catch(() => {
      // Never let audit hook errors crash request handling
    });
  }

  private async handleRawMessage(conn: ClientConnection, rawText: string): Promise<void> {
    const parsed = parseWireRequest(rawText);
    if (!parsed.ok) {
      if (parsed.id) {
        this.sendErrorResponse(conn, parsed.id, parsed.error);
      }
      this.emitAudit({
        type: 'wire.invalid_frame',
        roomId: conn.roomId,
        peerId: conn.peerId,
        participantId: conn.participant?.participantId,
        outcome: 'denied',
        reason: parsed.error.code,
      });
      return;
    }

    const frame = parsed.frame;
    try {
      const { payload } = authorizeAndValidateAction({
        frame,
        state: conn.state,
        permissions: conn.participant?.permissions ?? [],
        rateLimiter: conn.rateLimiter,
      });

      const result = await this.dispatchAction(conn, frame.action, payload);
      this.sendResponse(conn, frame.id, result);
    } catch (err) {
      const protocolError =
        err instanceof MeetProtocolError
          ? err
          : new MeetProtocolError('INTERNAL_ERROR', 'Internal server error');

      if (!(err instanceof MeetProtocolError)) {
        this.options.logger?.error?.('Unhandled error in MeetingServer action', {
          action: frame.action,
          roomId: conn.roomId,
          peerId: conn.peerId,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        });
      }

      this.emitAudit({
        type: 'action.rejected',
        roomId: conn.roomId,
        peerId: conn.peerId,
        participantId: conn.participant?.participantId,
        action: frame.action,
        outcome: protocolError.code === 'INTERNAL_ERROR' ? 'error' : 'denied',
        reason: protocolError.code,
      });

      this.sendErrorResponse(conn, frame.id, protocolError);
    }
  }

  private async handleSocketClosed(conn: ClientConnection): Promise<void> {
    this.connections.delete(conn.connectionId);

    const { roomId, peerId, sessionId } = conn;
    if (roomId) {
      await this.detachLocalConnectionFromRoom(roomId, conn.connectionId);
    }

    // If pod is shutting down or peer already left cleanly, preserve shared state
    if (this.closing || conn.leftExplicitly || !roomId || !peerId || !sessionId) {
      return;
    }

    // Mark session as temporarily disconnected and allow grace window for session.resume
    const session = await this.stateStore.getSession(sessionId);
    if (
      session &&
      session.connectionId === conn.connectionId &&
      (await this.isCurrentPeerSession(session))
    ) {
      session.connected = false;
      session.lastSeenAt = Date.now();
      await this.stateStore.setSession(session);
      if (session.status === 'lobby') {
        await this.setPeerAway(conn, true);
      } else {
        const awayTimer = setTimeout(
          () => void this.setPeerAway(conn, true).catch(() => {}),
          Math.min(AWAY_AFTER_CLOSE_MS, this.connectionLostAfterMs()),
        );
        awayTimer.unref();
      }

      const graceMs = this.options.disconnectGraceMs ?? 60_000;
      const timer = setTimeout(() => {
        this.disconnectTimers.delete(conn.connectionId);
        void this.expireDisconnectedSession(sessionId, conn);
      }, graceMs);
      timer.unref();
      this.disconnectTimers.set(conn.connectionId, timer);
    }
  }

  /**
   * Tells the others that this person's connection dropped and may come back, or that it is back.
   * Does nothing once another connection took over their session.
   */
  private async setPeerAway(conn: ClientConnection, away: boolean): Promise<void> {
    const { roomId, peerId, sessionId } = conn;
    if (this.closing || conn.leftExplicitly || !roomId || !peerId || !sessionId) return;
    const session = await this.stateStore.getSession(sessionId);
    if (
      !session ||
      session.connectionId !== conn.connectionId ||
      !(await this.isCurrentPeerSession(session))
    ) {
      return;
    }
    const waiting = session.status === 'lobby';
    const current = waiting
      ? await this.stateStore.getLobbyPeer(roomId, peerId)
      : await this.stateStore.getParticipant(roomId, peerId);
    if (!current || (current.away === true) === away) return;
    await this.writePeerAway(roomId, current, waiting, away);

    // They may have resumed, joined again or left while this was being written: put that right
    const nowId = await this.stateStore.getPeerSessionId(roomId, peerId);
    const now = nowId ? await this.stateStore.getSession(nowId) : null;
    if (!now) {
      await (waiting
        ? this.stateStore.removeLobbyPeer(roomId, peerId)
        : this.stateStore.removeParticipant(roomId, peerId));
    } else if (away && now.connected && now.connectionId !== conn.connectionId) {
      await this.writePeerAway(roomId, now.participant, now.status === 'lobby', false);
    }
  }

  private async writePeerAway(
    roomId: string,
    snapshot: ParticipantSnapshot,
    waiting: boolean,
    away: boolean,
  ): Promise<void> {
    const { away: _before, ...rest } = snapshot;
    const peer: ParticipantSnapshot = away ? { ...rest, away: true } : rest;
    if (waiting) {
      await this.stateStore.upsertLobbyPeer(roomId, peer);
      await this.publishLobbyPeerWaiting(roomId, peer);
      return;
    }
    await this.stateStore.upsertParticipant(roomId, peer);
    await this.publishPeerUpdated(roomId, peer);
  }

  private async publishPeerUpdated(roomId: string, peer: ParticipantSnapshot): Promise<void> {
    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'peer.updated',
      data: { peer },
      excludePeerId: peer.peerId,
    });
  }

  private async publishLobbyPeerWaiting(roomId: string, peer: ParticipantSnapshot): Promise<void> {
    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'lobby.peerWaiting',
      data: { peer },
      audience: 'permission:room:lobby',
    });
  }

  private notifyLobbyWaiting(
    roomId: string,
    participant: ParticipantSnapshot,
    resumed: boolean,
  ): void {
    if (!this.options.events?.onLobbyPeerWaiting) return;
    void Promise.resolve(
      this.options.events.onLobbyPeerWaiting({ roomId, participant, resumed }),
    ).catch(() => {});
  }

  /**
   * Takes a person off the waiting list on the screens and tells the application why they left.
   * `hostReason` is left out when they are still waiting, on a newer device.
   */
  private async publishLobbyPeerLeft(
    roomId: string,
    participant: ParticipantSnapshot,
    reason: string,
    hostReason?: LobbyLeftReason,
  ): Promise<void> {
    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'lobby.peerLeft',
      data: { peerId: participant.peerId, reason },
      audience: 'permission:room:lobby',
    });
    if (hostReason && this.options.events?.onLobbyPeerLeft) {
      const { away: _away, ...person } = participant;
      void Promise.resolve(
        this.options.events.onLobbyPeerLeft({ roomId, participant: person, reason: hostReason }),
      ).catch(() => {});
    }
  }

  private async expireDisconnectedSession(
    sessionId: string,
    conn: ClientConnection,
  ): Promise<void> {
    if (this.closing) return;
    const session = await this.stateStore.getSession(sessionId);
    if (!session) return;
    // If client resumed on this or another pod, connectionId has changed -> do nothing!
    if (session.connectionId !== conn.connectionId || session.connected) {
      return;
    }
    // The participant joined again from another device (possibly on another pod): their
    // participant entry and media now belong to that session.
    if (!(await this.isCurrentPeerSession(session))) {
      return;
    }
    // 1000, 1001 and 1005 are a deliberate close: the page or app was closed. A line that broke has none.
    const closedByPerson = [1000, 1001, 1005].includes(conn.closeCode ?? 1006);
    await this.cleanupParticipant(
      session.roomId,
      session.peerId,
      session.sessionId,
      'disconnect',
      closedByPerson ? 'closed' : 'connection_lost',
    );
  }

  /** False once a newer join by the same participant took this session's place. */
  private async isCurrentPeerSession(session: SessionRecord): Promise<boolean> {
    const currentId = await this.stateStore.getPeerSessionId(session.roomId, session.peerId);
    return currentId === session.sessionId;
  }

  private async attachLocalConnectionToRoom(roomId: string, connectionId: string): Promise<void> {
    let set = this.roomLocalConnections.get(roomId);
    if (!set) {
      set = new Set();
      this.roomLocalConnections.set(roomId, set);
    }
    set.add(connectionId);
    await this.ensureRoomSubscription(roomId);
  }

  private async detachLocalConnectionFromRoom(
    roomId: string,
    connectionId: string,
  ): Promise<void> {
    const set = this.roomLocalConnections.get(roomId);
    if (!set) return;
    set.delete(connectionId);
    if (set.size === 0) {
      this.roomLocalConnections.delete(roomId);
      if (!this.options.recorder) {
        this.lastActiveSpeakerByRoom.delete(roomId);
      }
      await this.releaseRoomSubscriptionIfUnused(roomId);
    }
  }

  /** A pod running a room's recorder still needs its commands after its last socket leaves. */
  private needsRoomSubscription(roomId: string): boolean {
    if (this.roomLocalConnections.has(roomId)) return true;
    for (const ownedRoomId of this.ownedRecordings.values()) {
      if (ownedRoomId === roomId) return true;
    }
    return false;
  }

  private async releaseRoomSubscriptionIfUnused(roomId: string): Promise<void> {
    if (this.needsRoomSubscription(roomId)) return;
    const unsub = this.roomUnsubscribers.get(roomId);
    if (!unsub) return;
    this.roomUnsubscribers.delete(roomId);
    try {
      await unsub();
    } catch {
      // Ignore unsubscribe errors
    }
  }

  private async takeRecordingOwnership(record: RoomRecordingRecord): Promise<void> {
    record.ownerPodId = this.podId;
    record.ownerSeenAt = Date.now();
    this.ownedRecordings.set(record.recordingId, record.roomId);
    this.recordingOwnedSince.set(record.recordingId, Date.now());
    await this.stateStore.touchPod?.(this.podId, this.podGoneAfterMs());
    await this.ensureRoomSubscription(record.roomId);
  }

  private async releaseRecordingOwnership(recordingId: string): Promise<void> {
    const roomId = this.ownedRecordings.get(recordingId);
    if (roomId === undefined) return;
    this.ownedRecordings.delete(recordingId);
    this.recordingOwnedSince.delete(recordingId);
    await this.releaseRoomSubscriptionIfUnused(roomId);
  }

  private async ensureRoomSubscription(roomId: string): Promise<void> {
    if (this.roomUnsubscribers.has(roomId)) return;
    const pending = this.roomSubPending.get(roomId);
    if (pending) {
      await pending;
      return;
    }

    const promise = (async () => {
      const unsub = await this.stateStore.subscribeRoom(roomId, (envelope) => {
        void this.handleRoomEvent(envelope);
      });
      if (this.closing || !this.needsRoomSubscription(roomId)) {
        await unsub();
        return;
      }
      this.roomUnsubscribers.set(roomId, unsub);
    })();

    this.roomSubPending.set(roomId, promise);
    try {
      await promise;
    } finally {
      this.roomSubPending.delete(roomId);
    }
  }

  private async handleRoomEvent(envelope: RoomEventEnvelope): Promise<void> {
    if (this.closing) return;
    if (envelope.control?.kind === 'recorderCmd') {
      const ctrl = envelope.control;
      if (ctrl.targetPodId !== this.podId || !this.options.recorder) return;
      try {
        if (ctrl.command === 'stop') {
          await this.stopOwnedRecording(ctrl.recordingId, ctrl.reason ?? 'user');
        } else if (ctrl.command === 'attach' && ctrl.producer) {
          await this.options.recorder.attachProducer({
            recordingId: ctrl.recordingId,
            ...ctrl.producer,
          });
        } else if (ctrl.command === 'detach' && ctrl.producer) {
          await this.options.recorder.detachProducer({
            recordingId: ctrl.recordingId,
            producerId: ctrl.producer.producerId,
          });
        }
      } catch {
        // Owning pod best-effort command execution
      }
      return;
    }
    const connIds = this.roomLocalConnections.get(envelope.roomId);
    if (!connIds || connIds.size === 0) return;

    const localConns: ClientConnection[] = [];
    for (const id of [...connIds]) {
      const c = this.connections.get(id);
      if (c) localConns.push(c);
    }

    // Handle cross-pod control transitions
    if (envelope.control) {
      const ctrl = envelope.control;

      if (ctrl.kind === 'evictSession') {
        for (const conn of localConns) {
          if (
            conn.peerId === ctrl.peerId &&
            conn.connectionId !== ctrl.keepConnectionId &&
            (!ctrl.sessionId || conn.sessionId === ctrl.sessionId)
          ) {
            conn.leftExplicitly = true;
            this.clearDisconnectTimer(conn.connectionId);
            await this.detachLocalConnectionFromRoom(envelope.roomId, conn.connectionId);
            conn.state = 'unauthenticated';
            try {
              conn.ws.close(4002, ctrl.reason ?? 'Session replaced');
            } catch {
              conn.ws.terminate();
            }
          }
        }
        return;
      }

      if (ctrl.kind === 'admitLobby') {
        for (const conn of localConns) {
          if (conn.peerId === ctrl.peerId) {
            conn.state = 'joined';
            let snapshot: RoomStateSnapshot | undefined;
            try {
              const room = await this.stateStore.getRoom(envelope.roomId);
              if (room && conn.participant && conn.sessionId) {
                snapshot = await this.buildRoomStateSnapshot({
                  room,
                  conn,
                  status: 'joined',
                });
              }
            } catch {
              // Ignore snapshot build errors on closing socket
            }
            this.sendJson(conn.ws, {
              type: 'evt',
              event: envelope.event,
              data: {
                ...(typeof envelope.data === 'object' && envelope.data !== null
                  ? (envelope.data as Record<string, unknown>)
                  : {}),
                ...(snapshot ? { snapshot } : {}),
              },
            });
            if (snapshot) {
              this.sendJson(conn.ws, {
                type: 'evt',
                event: 'room.state',
                data: snapshot,
              });
            }
          }
        }
        return;
      }

      if (ctrl.kind === 'rejectLobby') {
        for (const conn of localConns) {
          if (conn.peerId === ctrl.peerId) {
            this.sendJson(conn.ws, {
              type: 'evt',
              event: envelope.event,
              data: envelope.data,
            });
            conn.leftExplicitly = true;
            this.clearDisconnectTimer(conn.connectionId);
            await this.detachLocalConnectionFromRoom(envelope.roomId, conn.connectionId);
            conn.state = 'unauthenticated';
            this.scheduleSocketClose(conn, 4003, ctrl.reason ?? 'Rejected from lobby');
          }
        }
        return;
      }

      if (ctrl.kind === 'kick') {
        for (const conn of localConns) {
          if (conn.peerId === ctrl.peerId) {
            this.sendJson(conn.ws, {
              type: 'evt',
              event: envelope.event,
              data: envelope.data,
            });
            conn.leftExplicitly = true;
            this.clearDisconnectTimer(conn.connectionId);
            await this.detachLocalConnectionFromRoom(envelope.roomId, conn.connectionId);
            conn.state = 'unauthenticated';
            this.scheduleSocketClose(conn, 4001, ctrl.reason ?? 'Kicked by moderator');
          }
        }
        return;
      }

      if (ctrl.kind === 'closeRoom') {
        const serializedClose = JSON.stringify({
          type: 'evt',
          event: envelope.event,
          data: envelope.data,
        });
        for (const conn of localConns) {
          this.sendRaw(conn.ws, serializedClose);
          conn.leftExplicitly = true;
          this.clearDisconnectTimer(conn.connectionId);
          await this.detachLocalConnectionFromRoom(envelope.roomId, conn.connectionId);
          conn.state = 'unauthenticated';
          this.scheduleSocketClose(conn, 4000, ctrl.reason ?? 'Room closed');
        }
        return;
      }
    }

    const audience = envelope.audience ?? 'joined';
    const targetPeerIdSet =
      envelope.targetPeerIds && envelope.targetPeerIds.length > 4
        ? new Set(envelope.targetPeerIds)
        : null;

    const recipients: ClientConnection[] = [];
    for (const conn of localConns) {
      if (!conn.peerId || conn.ws.readyState !== WebSocket.OPEN) continue;
      if (envelope.targetPeerId && conn.peerId !== envelope.targetPeerId) continue;
      if (targetPeerIdSet) {
        if (!targetPeerIdSet.has(conn.peerId)) continue;
      } else if (envelope.targetPeerIds && !envelope.targetPeerIds.includes(conn.peerId)) {
        continue;
      }
      if (envelope.excludePeerId && conn.peerId === envelope.excludePeerId) continue;

      if (audience === 'joined' && conn.state !== 'joined') continue;
      if (audience === 'lobby' && conn.state !== 'lobby') continue;
      if (
        audience === 'permission:room:lobby' &&
        (conn.state !== 'joined' || !conn.participant?.permissions.includes('room:lobby'))
      ) {
        continue;
      }
      recipients.push(conn);
    }

    if (recipients.length === 0) return;

    if (envelope.encryptMode === 'chat') {
      const msg = envelope.data as ChatMessage;
      let plainSerialized: string | null = null;
      const encryptTasks: Promise<void>[] = [];

      for (const conn of recipients) {
        if (conn.cryptoSession && this.cryptoManager.mode !== 'disabled') {
          const session = conn.cryptoSession;
          encryptTasks.push(
            this.cryptoManager.encrypt(session, msg).then((encrypted) => {
              this.sendJson(conn.ws, {
                type: 'evt',
                event: 'chat.message',
                data: {
                  messageId: msg.messageId,
                  roomId: msg.roomId,
                  senderPeerId: msg.senderPeerId,
                  createdAt: msg.createdAt,
                  envelope: encrypted,
                },
              });
            }),
          );
        } else if (this.cryptoManager.mode !== 'required') {
          if (plainSerialized === null) {
            plainSerialized = JSON.stringify({
              type: 'evt',
              event: 'chat.message',
              data: msg,
            });
          }
          this.sendRaw(conn.ws, plainSerialized);
        }
      }
      if (encryptTasks.length > 0) {
        await Promise.all(encryptTasks);
      }
      return;
    }

    if (envelope.encryptMode === 'plugin') {
      const pluginMsg = envelope.data as {
        pluginId: string;
        topic: string;
        senderPeerId: string;
        senderParticipantId: string;
        targetPeerId?: string;
        sentAt: number;
        payload: unknown;
      };
      let plainSerialized: string | null = null;
      const encryptTasks: Promise<void>[] = [];

      for (const conn of recipients) {
        if (conn.cryptoSession && this.cryptoManager.mode !== 'disabled') {
          const session = conn.cryptoSession;
          encryptTasks.push(
            this.cryptoManager.encrypt(session, pluginMsg.payload).then((encrypted) => {
              this.sendJson(conn.ws, {
                type: 'evt',
                event: 'plugin.message',
                data: {
                  pluginId: pluginMsg.pluginId,
                  topic: pluginMsg.topic,
                  senderPeerId: pluginMsg.senderPeerId,
                  senderParticipantId: pluginMsg.senderParticipantId,
                  ...(pluginMsg.targetPeerId ? { targetPeerId: pluginMsg.targetPeerId } : {}),
                  sentAt: pluginMsg.sentAt,
                  envelope: encrypted,
                },
              });
            }),
          );
        } else if (this.cryptoManager.mode !== 'required') {
          if (plainSerialized === null) {
            plainSerialized = JSON.stringify({
              type: 'evt',
              event: 'plugin.message',
              data: pluginMsg,
            });
          }
          this.sendRaw(conn.ws, plainSerialized);
        }
      }
      if (encryptTasks.length > 0) {
        await Promise.all(encryptTasks);
      }
      return;
    }

    // Pre-serialize non-encrypted room broadcast ONCE for all N recipients
    const serialized = JSON.stringify({
      type: 'evt',
      event: envelope.event,
      data: envelope.data,
    });
    for (const conn of recipients) {
      this.sendRaw(conn.ws, serialized);
    }
  }

  private handleAudioLevels(ev: MediaAudioLevelsEvent): void {
    if (this.closing) return;

    // 1. Fast pre-serialized broadcast directly to local joined connections in this room
    const connIds = this.roomLocalConnections.get(ev.roomId);
    if (connIds && connIds.size > 0) {
      const payload: ActiveSpeakerEvent = {
        peerId: ev.activeSpeakerPeerId,
        ...(ev.volume !== undefined ? { volume: ev.volume } : {}),
        levels: ev.levels,
      };
      let serialized: string | null = null;
      for (const id of connIds) {
        const conn = this.connections.get(id);
        if (!conn || conn.state !== 'joined' || conn.ws.readyState !== WebSocket.OPEN) {
          continue;
        }
        if (serialized === null) {
          serialized = JSON.stringify({
            type: 'evt',
            event: 'media.activeSpeaker',
            data: payload,
          });
        }
        this.sendRaw(conn.ws, serialized);
      }
    }

    // 2. Forward active-speaker transitions to the active recorder (non-blocking)
    if (this.options.recorder && typeof this.options.recorder.emitEvent === 'function') {
      const prev = this.lastActiveSpeakerByRoom.get(ev.roomId) ?? null;
      const next = ev.activeSpeakerPeerId;
      if (prev !== next) {
        this.lastActiveSpeakerByRoom.set(ev.roomId, next);
        void this.forwardSpeakerChangeToRecorder(ev.roomId, next);
      }
    }
  }

  private async forwardSpeakerChangeToRecorder(
    roomId: string,
    peerId: string | null,
  ): Promise<void> {
    if (this.closing || !this.options.recorder) return;
    try {
      const recording = await this.stateStore.getRecording(roomId);
      if (!recording || recording.status !== 'recording') {
        if (!this.roomLocalConnections.has(roomId)) {
          this.lastActiveSpeakerByRoom.delete(roomId);
        }
        return;
      }
      if (recording.ownerPodId && recording.ownerPodId !== this.podId) {
        return;
      }
      await this.options.recorder.emitEvent(recording.recordingId, {
        type: 'speaker.changed',
        peerId,
      });
    } catch {
      // Non-blocking best-effort forwarding
    }
  }

  private async dispatchRecorderCommand(
    record: RoomRecordingRecord,
    command: 'stop' | 'attach' | 'detach',
    opts?: {
      reason?: 'user' | 'room_closed' | 'consent_denied' | 'media_node_lost';
      producer?: {
        producerId: string;
        peerId: string;
        kind: 'audio' | 'video';
        source: 'mic' | 'webcam' | 'screen' | 'screen-audio';
      };
    },
  ): Promise<void> {
    if (!this.options.recorder) return;
    if (!record.ownerPodId || record.ownerPodId === this.podId) {
      if (command === 'stop') {
        await this.stopOwnedRecording(record.recordingId, opts?.reason ?? 'user');
      } else if (command === 'attach' && opts?.producer) {
        await this.options.recorder.attachProducer({
          recordingId: record.recordingId,
          ...opts.producer,
        });
      } else if (command === 'detach' && opts?.producer) {
        await this.options.recorder.detachProducer({
          recordingId: record.recordingId,
          producerId: opts.producer.producerId,
        });
      }
      return;
    }

    // Route cross-pod recorder commands to the owning pod over Pub/Sub (C1)
    await this.stateStore.publishRoomEvent(record.roomId, {
      roomId: record.roomId,
      event: 'recording.statusChanged',
      data: { recordingId: record.recordingId, status: record.status },
      control: {
        kind: 'recorderCmd',
        targetPodId: record.ownerPodId,
        command,
        recordingId: record.recordingId,
        ...(opts?.reason ? { reason: opts.reason } : {}),
        ...(opts?.producer ? { producer: opts.producer } : {}),
      },
    });
  }

  private async stopOwnedRecording(
    recordingId: string,
    reason: RecordingStopReason,
  ): Promise<void> {
    try {
      await this.options.recorder?.stopRecording(recordingId, reason);
    } finally {
      await this.releaseRecordingOwnership(recordingId);
    }
  }

  private async withRoomLifecycleLock<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
    const lockKey = `room:lifecycle:${roomId}`;
    const owner = `${this.podId}:${crypto.randomUUID()}`;
    let acquired = false;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      acquired = await this.stateStore.acquireLock(lockKey, owner, 15_000);
      if (acquired) break;
      await sleep(30 + Math.floor(Math.random() * 25));
    }
    if (!acquired) {
      throw new MeetProtocolError('MEDIA_WORKER_TIMEOUT', 'Timed out waiting for room lifecycle lock');
    }
    try {
      return await fn();
    } finally {
      await this.stateStore.releaseLock(lockKey, owner);
    }
  }

  // --- Room provisioning with atomic distributed lock ---

  private async ensureRoom(roomId: string, region?: string): Promise<RoomRecord> {
    const existing = await this.stateStore.getRoom(roomId);
    if (existing) {
      if (existing.closed) {
        throw new MeetProtocolError('ROOM_CLOSED', 'Room has been closed');
      }
      return existing;
    }

    return this.withRoomLifecycleLock(roomId, async () => {
      const doubleCheck = await this.stateStore.getRoom(roomId);
      if (doubleCheck) {
        if (doubleCheck.closed) {
          throw new MeetProtocolError('ROOM_CLOSED', 'Room has been closed');
        }
        return doubleCheck;
      }

      let created: { nodeId: string; routerId: string; rtpCapabilities: Record<string, unknown> };
      try {
        created = await this.options.media.createRouter({ roomId, region });
      } catch (err) {
        if (err instanceof MeetProtocolError) throw err;
        throw new MeetProtocolError(
          'MEDIA_WORKER_UNAVAILABLE',
          err instanceof Error ? err.message : 'Failed to allocate media router',
        );
      }

      const now = Date.now();
      const room: RoomRecord = {
        roomId,
        mediaNodeId: created.nodeId,
        routerId: created.routerId,
        locked: false,
        closed: false,
        createdAt: now,
        updatedAt: now,
      };

      await this.stateStore.setRoom(room);

      if (this.options.events?.onRoomCreated) {
        void Promise.resolve(
          this.options.events.onRoomCreated({
            roomId,
            mediaNodeId: room.mediaNodeId,
            routerId: room.routerId,
          }),
        ).catch(() => {});
      }

      return room;
    });
  }

  private async getActiveRoom(roomId: string): Promise<RoomRecord> {
    const room = await this.stateStore.getRoom(roomId);
    if (!room) {
      throw new MeetProtocolError('ROOM_NOT_FOUND', 'Room does not exist');
    }
    if (room.closed) {
      throw new MeetProtocolError('ROOM_CLOSED', 'Room has been closed');
    }
    return room;
  }

  private async buildRoomStateSnapshot(params: {
    room: RoomRecord;
    conn: ClientConnection;
    status: 'joined' | 'lobby';
  }): Promise<RoomStateSnapshot> {
    const { room, conn, status } = params;
    const participant = conn.participant!;

    if (status === 'lobby') {
      return {
        roomId: room.roomId,
        sessionId: conn.sessionId!,
        peerId: participant.peerId,
        status: 'lobby',
        locked: room.locked,
        me: participant,
        participants: [],
        lobbyPeers: [],
        producers: [],
        // Do not mint TURN credentials for un-admitted lobby peers
        iceServers: [],
        recording: { status: 'idle' },
        ...(conn.cryptoSession
          ? {
              serverPublicKey: conn.cryptoSession.serverPublicKey,
              encryptionKeyId: conn.cryptoSession.keyId,
            }
          : {}),
      };
    }

    const includeLobby = participant.permissions.includes('room:lobby');
    const [iceServers, snapshotData] = await Promise.all([
      this.options.ice.getIceServers(participant),
      this.stateStore.getRoomSnapshotData
        ? this.stateStore.getRoomSnapshotData(room.roomId, includeLobby)
        : Promise.all([
            this.stateStore.listParticipants(room.roomId),
            includeLobby ? this.stateStore.listLobbyPeers(room.roomId) : Promise.resolve([]),
            this.stateStore.listProducers(room.roomId),
            this.stateStore.getRecording(room.roomId),
          ]).then(([participants, lobbyPeers, producers, recording]) => ({
            participants,
            lobbyPeers,
            producers,
            recording,
          })),
    ]);

    const { participants, lobbyPeers, producers, recording } = snapshotData;

    return {
      roomId: room.roomId,
      sessionId: conn.sessionId!,
      peerId: participant.peerId,
      status: 'joined',
      locked: room.locked,
      me: participant,
      participants,
      lobbyPeers,
      producers: producers.map(toProducerSummary),
      iceServers,
      recording: recording
        ? {
            // Someone who joined a running recording is still to be asked, and isn't recorded until then
            status:
              recording.status === 'recording' &&
              recording.requireConsent &&
              !recording.consent?.responses[participant.peerId]
                ? 'consent_pending'
                : recording.status,
            recordingId: recording.recordingId,
            ...(recording.consent ? { consent: recording.consent } : {}),
            ...(recording.automatic ? { automatic: true } : {}),
          }
        : { status: 'idle' },
      ...(conn.cryptoSession
        ? {
            serverPublicKey: conn.cryptoSession.serverPublicKey,
            encryptionKeyId: conn.cryptoSession.keyId,
          }
        : {}),
    };
  }

  // --- Action Dispatcher ---

  private async dispatchAction(
    conn: ClientConnection,
    action: ClientAction,
    payload: unknown,
  ): Promise<unknown> {
    switch (action) {
      case 'session.join':
        return this.handleSessionJoin(
          conn,
          payload as {
            roomId: string;
            token: string;
            resumeSessionId?: string;
            clientPublicKey?: string;
          },
        );
      case 'session.resume':
        return this.handleSessionResume(
          conn,
          payload as {
            roomId: string;
            sessionId: string;
            token: string;
            clientPublicKey?: string;
          },
        );
      case 'session.leave':
        return this.handleSessionLeave(conn);
      case 'session.heartbeat':
        return this.handleSessionHeartbeat(conn);

      case 'media.getRouterRtpCapabilities':
        return this.handleGetRouterRtpCapabilities(conn);
      case 'media.setRtpCapabilities':
        return this.handleSetRtpCapabilities(
          conn,
          payload as { rtpCapabilities: Record<string, unknown> },
        );
      case 'media.createTransport':
        return this.handleCreateTransport(
          conn,
          payload as { direction: 'send' | 'recv'; forceTcp?: boolean },
        );
      case 'media.connectTransport':
        return this.handleConnectTransport(
          conn,
          payload as { transportId: string; dtlsParameters: Record<string, unknown> },
        );
      case 'media.restartIce':
        return this.handleRestartIce(conn, payload as { transportId: string });
      case 'media.produce':
        return this.handleProduce(
          conn,
          payload as {
            transportId: string;
            kind: 'audio' | 'video';
            source: 'mic' | 'webcam' | 'screen' | 'screen-audio';
            rtpParameters: Record<string, unknown>;
            appData?: Record<string, unknown>;
          },
        );
      case 'media.closeProducer':
        return this.handleCloseProducer(conn, payload as { producerId: string });
      case 'media.pauseProducer':
        return this.handlePauseProducer(conn, payload as { producerId: string });
      case 'media.resumeProducer':
        return this.handleResumeProducer(conn, payload as { producerId: string });
      case 'media.consume':
        return this.handleConsume(
          conn,
          payload as {
            producerId: string;
            transportId: string;
            rtpCapabilities: Record<string, unknown>;
          },
        );
      case 'media.resumeConsumer':
        return this.handleResumeConsumer(conn, payload as { consumerId: string });
      case 'media.pauseConsumer':
        return this.handlePauseConsumer(conn, payload as { consumerId: string });
      case 'media.closeConsumer' as ClientAction:
        return this.handleCloseConsumer(conn, payload as { consumerId: string });
      case 'media.setConsumerPreferredLayers':
        return this.handleSetConsumerPreferredLayers(
          conn,
          payload as { consumerId: string; spatialLayer: number; temporalLayer?: number },
        );
      case 'media.setConsumerPriority':
        return this.handleSetConsumerPriority(
          conn,
          payload as { consumerId: string; priority: number },
        );
      case 'media.requestConsumerKeyFrame':
        return this.handleRequestConsumerKeyFrame(conn, payload as { consumerId: string });
      case 'media.getProducerLoss':
        return this.handleGetProducerLoss(conn, payload as { producerIds: string[] });
      case 'media.setAudioOnly':
        return this.handleSetAudioOnly(
          conn,
          payload as { audioOnly: boolean; reason: AudioOnlyReason },
        );

      case 'chat.keyExchange':
        return this.handleChatKeyExchange(conn, payload as { clientPublicKey: string });
      case 'chat.requestUpload':
        return this.handleChatRequestUpload(
          conn,
          payload as { fileName: string; mimeType: string; size: number; sha256?: string },
        );
      case 'chat.send':
        return this.handleChatSend(
          conn,
          payload as {
            text?: string;
            attachmentIds?: string[];
            clientMessageId?: string;
            replyTo?: ChatReplyPreview;
            envelope?: {
              v: 1;
              alg: 'AES-256-GCM';
              kid: string;
              iv: string;
              ct: string;
              aad?: string;
            };
          },
        );
      case 'chat.typing':
        return this.handleChatTyping(conn, payload as { isTyping: boolean });
      case 'chat.getHistory':
        return this.handleChatGetHistory(
          conn,
          payload as { limit: number; before?: number },
        );
      case 'chat.requestDownload':
        return this.handleChatRequestDownload(conn, payload as { fileId: string });

      case 'plugin.send':
        return this.handlePluginSend(
          conn,
          payload as {
            pluginId: string;
            topic: string;
            targetPeerId?: string;
            payload?: unknown;
            envelope?: {
              v: 1;
              alg: 'AES-256-GCM';
              kid: string;
              iv: string;
              ct: string;
              aad?: string;
            };
          },
        );

      case 'recording.start':
        return this.handleRecordingStart(
          conn,
          payload as {
            audioOnly?: boolean;
            requireConsent?: boolean;
            title?: string;
            metadata?: Record<string, unknown>;
          },
        );
      case 'recording.stop':
        return this.handleRecordingStop(conn, payload as { recordingId?: string });
      case 'recording.respondConsent':
        return this.handleRecordingRespondConsent(
          conn,
          payload as { recordingId: string; decision: 'accepted' | 'declined' },
        );

      case 'room.lock':
        return this.handleRoomLock(conn, true);
      case 'room.unlock':
        return this.handleRoomLock(conn, false);
      case 'lobby.admit':
        return this.handleLobbyAdmit(conn, payload as { peerId: string });
      case 'lobby.reject':
        return this.handleLobbyReject(conn, payload as { peerId: string });
      case 'moderator.mutePeer':
        return this.handleModeratorMutePeer(conn, payload as { peerId: string });
      case 'moderator.stopPeerVideo':
        return this.handleModeratorStopPeerVideo(conn, payload as { peerId: string });
      case 'moderator.kickPeer':
        return this.handleModeratorKickPeer(conn, payload as { peerId: string });
      case 'moderator.closeRoom':
        return this.handleModeratorCloseRoom(conn);
    }
  }

  // --- Session Handlers ---

  private async handleSessionJoin(
    conn: ClientConnection,
    payload: {
      roomId: string;
      token: string;
      resumeSessionId?: string;
      clientPublicKey?: string;
    },
  ): Promise<RoomStateSnapshot> {
    if (payload.resumeSessionId) {
      return this.handleSessionResume(conn, {
        roomId: payload.roomId,
        sessionId: payload.resumeSessionId,
        token: payload.token,
        clientPublicKey: payload.clientPublicKey,
      });
    }

    if (this.cryptoManager.mode === 'required' && !payload.clientPublicKey) {
      throw new MeetProtocolError(
        'ENCRYPTION_REQUIRED',
        'clientPublicKey is required when server encryption mode is required',
      );
    }

    const authResult = await this.options.auth.authorizeJoin({
      roomId: payload.roomId,
      token: payload.token,
      isResume: false,
      remoteAddress: conn.remoteAddress,
      headers: conn.headers,
    });
    if (conn.closed) {
      throw new MeetProtocolError('UNAUTHORIZED', 'Connection closed during join');
    }

    if ('denied' in authResult) {
      // `fromHost`: these are the application's words, so clients show them as written
      throw new MeetProtocolError('UNAUTHORIZED', authResult.reason, { fromHost: true });
    }

    const isHostLobby = 'lobby' in authResult;
    const authorized: AuthorizedParticipant = isHostLobby
      ? authResult.participant
      : authResult;

    const now = Date.now();
    const peerId = authorized.peerId ?? `peer_${crypto.randomUUID().slice(0, 12)}`;
    const sessionId = `sess_${crypto.randomUUID().replace(/-/g, '')}`;
    const status: 'joined' | 'lobby' = isHostLobby ? 'lobby' : 'joined';

    // Never leak server-side opaqueMetadata to room peers (H4)
    const participant: ParticipantSnapshot = {
      peerId,
      participantId: authorized.participantId,
      displayName: authorized.displayName,
      ...(authorized.role ? { role: authorized.role } : {}),
      ...(authorized.avatarUrl ? { avatarUrl: authorized.avatarUrl } : {}),
      permissions: [...authorized.permissions],
      joinedAt: now,
      ...(authorized.publicMetadata ? { publicMetadata: authorized.publicMetadata } : {}),
    };

    let cryptoSession: ActiveCryptoSession | undefined;
    if (payload.clientPublicKey && this.cryptoManager.mode !== 'disabled') {
      cryptoSession = await this.cryptoManager.establishSession({
        roomId: payload.roomId,
        sessionId,
        clientPublicKey: payload.clientPublicKey,
      });
    }
    if (conn.closed) {
      throw new MeetProtocolError('UNAUTHORIZED', 'Connection closed during key exchange');
    }

    // Acquire lifecycle lock around room creation + participant binding so teardown cannot race (H9)
    const room = await this.withRoomLifecycleLock(payload.roomId, async () => {
      let existing = await this.stateStore.getRoom(payload.roomId);
      if (existing) {
        if (existing.closed) {
          throw new MeetProtocolError('ROOM_CLOSED', 'Room has been closed');
        }
        await this.pruneStaleParticipantsLocked(existing.roomId, peerId, now);
        await this.ensureRoomMediaLocked(existing, authorized.region);
      } else {
        let created: { nodeId: string; routerId: string; rtpCapabilities: Record<string, unknown> };
        try {
          created = await this.options.media.createRouter({
            roomId: payload.roomId,
            region: authorized.region,
          });
        } catch (err) {
          if (err instanceof MeetProtocolError && !this.isRecoverableMediaRouterError(err)) throw err;
          throw new MeetProtocolError(
            'MEDIA_WORKER_UNAVAILABLE',
            err instanceof Error ? err.message : 'Failed to allocate media router',
          );
        }
        existing = {
          roomId: payload.roomId,
          mediaNodeId: created.nodeId,
          routerId: created.routerId,
          locked: false,
          closed: false,
          createdAt: now,
          updatedAt: now,
        };
        await this.stateStore.setRoom(existing);
        if (this.options.events?.onRoomCreated) {
          void Promise.resolve(
            this.options.events.onRoomCreated({
              roomId: payload.roomId,
              mediaNodeId: existing.mediaNodeId,
              routerId: existing.routerId,
            }),
          ).catch(() => {});
        }
      }

      if (conn.closed) {
        throw new MeetProtocolError('UNAUTHORIZED', 'Connection closed during join');
      }

      if (
        !isHostLobby &&
        existing.locked &&
        !authorized.permissions.includes('room:lock') &&
        !authorized.permissions.includes('room:lobby')
      ) {
        throw new MeetProtocolError('ROOM_LOCKED', 'Room is locked');
      }

      if (!isHostLobby && this.options.maxParticipantsPerRoom !== undefined) {
        const existingParticipants = await this.stateStore.listParticipants(existing.roomId);
        // A participant switching devices takes over their own place
        const others = existingParticipants.filter((p) => p.peerId !== peerId);
        if (others.length >= this.options.maxParticipantsPerRoom) {
          throw new MeetProtocolError('ROOM_FULL', 'Room is full');
        }
      }

      // Evict any prior live session using the same peerId
      const existingPeerSessionId = await this.stateStore.getPeerSessionId(existing.roomId, peerId);
      if (existingPeerSessionId) {
        const priorSession = await this.stateStore.getSession(existingPeerSessionId);
        if (priorSession) {
          this.clearDisconnectTimer(priorSession.connectionId);
        }
        await this.stateStore.publishRoomEvent(existing.roomId, {
          roomId: existing.roomId,
          event: 'peer.updated',
          data: { peerId },
          control: {
            kind: 'evictSession',
            peerId,
            keepConnectionId: conn.connectionId,
            reason: 'Replaced by new connection',
          },
        });
        // Drop the old device's media and presence, so others never keep its frozen tile. Its
        // session record stays until it expires: that is how a late resume learns the reason.
        await this.releasePeerState(existing.roomId, peerId, 'replaced');
      }

      if (conn.closed) {
        throw new MeetProtocolError('UNAUTHORIZED', 'Connection closed during join');
      }

      if (conn.joinTimer) {
        clearTimeout(conn.joinTimer);
        conn.joinTimer = undefined;
      }

      // Bind local connection and subscribe BEFORE publishing events
      conn.roomId = existing.roomId;
      conn.sessionId = sessionId;
      conn.peerId = peerId;
      conn.participant = participant;
      conn.state = status;
      conn.cryptoSession = cryptoSession;
      conn.leftExplicitly = false;

      await this.attachLocalConnectionToRoom(existing.roomId, conn.connectionId);

      const sessionRecord: SessionRecord = {
        sessionId,
        roomId: existing.roomId,
        peerId,
        participantId: participant.participantId,
        status,
        participant,
        ...(authorized.opaqueMetadata ? { opaqueMetadata: authorized.opaqueMetadata } : {}),
        podId: this.podId,
        connectionId: conn.connectionId,
        connected: true,
        createdAt: now,
        lastSeenAt: now,
      };
      await Promise.all([
        this.stateStore.setSession(sessionRecord, undefined, true),
        status === 'joined'
          ? this.stateStore.upsertParticipant(existing.roomId, participant)
          : this.stateStore.upsertLobbyPeer(existing.roomId, participant),
      ]);

      return existing;
    });

    if (conn.closed) {
      conn.leftExplicitly = true;
      await this.detachLocalConnectionFromRoom(room.roomId, conn.connectionId);
      await this.cleanupParticipant(room.roomId, peerId, sessionId, 'disconnect');
      throw new MeetProtocolError('UNAUTHORIZED', 'Connection closed during join');
    }

    if (status === 'joined') {
      await this.stateStore.publishRoomEvent(room.roomId, {
        roomId: room.roomId,
        event: 'peer.joined',
        data: { peer: participant },
        excludePeerId: peerId,
      });
      await this.notifyLateJoinerIfRecordingRequiresConsent(room.roomId, peerId);
      void this.noticeLostRecording(room.roomId).catch(() => {});
      void this.ensureAutomaticRecording(room.roomId, 'joined');
      if (this.options.events?.onParticipantJoined) {
        void Promise.resolve(
          this.options.events.onParticipantJoined({
            roomId: room.roomId,
            participant,
            resumed: false,
          }),
        ).catch(() => {});
      }
    } else {
      await this.publishLobbyPeerWaiting(room.roomId, participant);
      this.notifyLobbyWaiting(room.roomId, participant, false);
    }

    this.emitAudit({
      type: 'session.join',
      roomId: room.roomId,
      peerId,
      participantId: participant.participantId,
      action: 'session.join',
      outcome: 'allowed',
      meta: { status },
    });

    return this.buildRoomStateSnapshot({ room, conn, status });
  }

  private async handleSessionResume(
    conn: ClientConnection,
    payload: {
      roomId: string;
      sessionId: string;
      token: string;
      clientPublicKey?: string;
    },
  ): Promise<RoomStateSnapshot> {
    if (this.cryptoManager.mode === 'required' && !payload.clientPublicKey) {
      throw new MeetProtocolError(
        'ENCRYPTION_REQUIRED',
        'clientPublicKey is required when server encryption mode is required',
      );
    }

    const knownSession = await this.stateStore.getSession(payload.sessionId);
    if (!knownSession || knownSession.roomId !== payload.roomId) {
      throw new MeetProtocolError('UNAUTHORIZED', 'Session not found or expired');
    }

    const room = await this.getActiveRoom(payload.roomId);

    const authResult = await this.options.auth.authorizeJoin({
      roomId: payload.roomId,
      token: payload.token,
      sessionId: payload.sessionId,
      isResume: true,
      remoteAddress: conn.remoteAddress,
      headers: conn.headers,
    });
    if (conn.closed) {
      throw new MeetProtocolError('UNAUTHORIZED', 'Connection closed during resume');
    }

    if ('denied' in authResult) {
      // `fromHost`: these are the application's words, so clients show them as written
      throw new MeetProtocolError('UNAUTHORIZED', authResult.reason, { fromHost: true });
    }

    const authorized: AuthorizedParticipant =
      'lobby' in authResult ? authResult.participant : authResult;

    if (authorized.participantId !== knownSession.participantId) {
      throw new MeetProtocolError(
        'FORBIDDEN',
        'Session does not belong to the authenticated participant',
      );
    }

    // Under the lock a join takes too: a device replaced while it resumes must not come back beside
    // the newer one
    const { existingSession, refreshedParticipant, wasAway } = await this.withRoomLifecycleLock(
      room.roomId,
      async () => {
        const existingSession = await this.stateStore.getSession(payload.sessionId);
        if (!existingSession) {
          throw new MeetProtocolError('UNAUTHORIZED', 'Session not found or expired');
        }
        // A replaced device that comes back online must not take the call from the newer one
        if (!(await this.isCurrentPeerSession(existingSession))) {
          throw new MeetProtocolError('UNAUTHORIZED', 'Session was replaced by a newer join', {
            reason: 'session_replaced',
          });
        }

        const refreshedParticipant: ParticipantSnapshot = {
          ...existingSession.participant,
          displayName: authorized.displayName,
          permissions: [...authorized.permissions],
          ...(authorized.role ? { role: authorized.role } : {}),
          ...(authorized.avatarUrl ? { avatarUrl: authorized.avatarUrl } : {}),
          ...(authorized.publicMetadata ? { publicMetadata: authorized.publicMetadata } : {}),
        };

        let cryptoSession: ActiveCryptoSession | undefined;
        if (payload.clientPublicKey && this.cryptoManager.mode !== 'disabled') {
          cryptoSession = await this.cryptoManager.establishSession({
            roomId: room.roomId,
            sessionId: existingSession.sessionId,
            clientPublicKey: payload.clientPublicKey,
          });
        }
        if (conn.closed) {
          throw new MeetProtocolError('UNAUTHORIZED', 'Connection closed during resume');
        }

        if (conn.joinTimer) {
          clearTimeout(conn.joinTimer);
          conn.joinTimer = undefined;
        }

        // Cancel any lingering disconnect grace timer for the previous connection on this pod
        this.clearDisconnectTimer(existingSession.connectionId);

        // Evict previous live connection on any pod if still open
        await this.stateStore.publishRoomEvent(room.roomId, {
          roomId: room.roomId,
          event: 'peer.updated',
          data: { peerId: existingSession.peerId },
          control: {
            kind: 'evictSession',
            peerId: existingSession.peerId,
            sessionId: existingSession.sessionId,
            keepConnectionId: conn.connectionId,
            reason: 'Session resumed on another connection',
          },
        });

        if (conn.closed) {
          throw new MeetProtocolError('UNAUTHORIZED', 'Connection closed during resume');
        }

        conn.roomId = room.roomId;
        conn.sessionId = existingSession.sessionId;
        conn.peerId = existingSession.peerId;
        conn.participant = refreshedParticipant;
        conn.state = existingSession.status;
        conn.cryptoSession = cryptoSession;
        conn.leftExplicitly = false;

        await this.attachLocalConnectionToRoom(room.roomId, conn.connectionId);

        const updatedSession: SessionRecord = {
          ...existingSession,
          participant: refreshedParticipant,
          ...(authorized.opaqueMetadata ? { opaqueMetadata: authorized.opaqueMetadata } : {}),
          podId: this.podId,
          connectionId: conn.connectionId,
          connected: true,
          lastSeenAt: Date.now(),
        };
        const wasAway =
          existingSession.status === 'joined' &&
          (await this.stateStore.getParticipant(room.roomId, existingSession.peerId))?.away === true;
        await Promise.all([
          this.stateStore.setSession(updatedSession),
          existingSession.status === 'joined'
            ? this.stateStore.upsertParticipant(room.roomId, refreshedParticipant)
            : this.stateStore.upsertLobbyPeer(room.roomId, refreshedParticipant),
        ]);
        return { existingSession, refreshedParticipant, wasAway };
      },
    );
    if (existingSession.status === 'lobby') {
      await this.publishLobbyPeerWaiting(room.roomId, refreshedParticipant);
    } else if (wasAway) {
      await this.publishPeerUpdated(room.roomId, refreshedParticipant);
    }

    if (conn.closed) {
      conn.leftExplicitly = true;
      await this.detachLocalConnectionFromRoom(room.roomId, conn.connectionId);
      throw new MeetProtocolError('UNAUTHORIZED', 'Connection closed during resume');
    }

    if (existingSession.status === 'lobby') {
      this.notifyLobbyWaiting(room.roomId, refreshedParticipant, true);
    } else if (this.options.events?.onParticipantJoined) {
      void Promise.resolve(
        this.options.events.onParticipantJoined({
          roomId: room.roomId,
          participant: refreshedParticipant,
          resumed: true,
        }),
      ).catch(() => {});
    }

    if (existingSession.status === 'joined') {
      void this.noticeLostRecording(room.roomId).catch(() => {});
      void this.ensureAutomaticRecording(room.roomId, 'joined');
    }

    this.emitAudit({
      type: 'session.resume',
      roomId: room.roomId,
      peerId: existingSession.peerId,
      participantId: refreshedParticipant.participantId,
      action: 'session.resume',
      outcome: 'allowed',
    });

    return this.buildRoomStateSnapshot({
      room,
      conn,
      status: existingSession.status,
    });
  }

  private async handleSessionHeartbeat(conn: ClientConnection): Promise<{ ok: true; serverTime: number }> {
    if (conn.sessionId) {
      const session = await this.stateStore.getSession(conn.sessionId);
      if (session) {
        session.lastSeenAt = Date.now();
        session.connected = true;
        await this.stateStore.setSession(session);
      }
    }
    return { ok: true, serverTime: Date.now() };
  }

  private async handleSessionLeave(conn: ClientConnection): Promise<{ left: true }> {
    const { roomId, peerId, sessionId } = conn;
    conn.leftExplicitly = true;
    this.clearDisconnectTimer(conn.connectionId);

    if (roomId) {
      await this.detachLocalConnectionFromRoom(roomId, conn.connectionId);
    }
    if (roomId && peerId && sessionId) {
      await this.cleanupParticipant(roomId, peerId, sessionId, 'leave');
    }

    conn.state = 'unauthenticated';
    conn.roomId = undefined;
    conn.sessionId = undefined;
    conn.peerId = undefined;
    conn.participant = undefined;
    conn.cryptoSession = undefined;

    return { left: true };
  }

  private async cleanupParticipant(
    roomId: string,
    peerId: string,
    sessionId: string,
    reason: string,
    lobbyReason: LobbyLeftReason = reason === 'leave' ? 'left' : 'connection_lost',
  ): Promise<void> {
    const recording = await this.releasePeerState(roomId, peerId, reason, sessionId, lobbyReason);

    // Re-evaluate pending recording consent if a peer left while consent was pending
    if (recording && recording.status === 'consent_pending') {
      await this.reevaluateRecordingConsentAfterLeave(roomId, peerId);
    }

    await this.teardownRoomIfEmpty(roomId);
  }

  /**
   * Closes a peer's media and removes their participant/lobby entry, telling the room. Does not
   * take the room lifecycle lock, so a join may call it while holding that lock.
   */
  private async releasePeerState(
    roomId: string,
    peerId: string,
    reason: string,
    sessionId?: string,
    lobbyReason?: LobbyLeftReason,
  ): Promise<RoomRecordingRecord | null> {
    // Batch all participant + media state reads in a single concurrent round-trip
    const [joinedParticipant, lobbyParticipant, producers, consumers, transports, recording] =
      await Promise.all([
        this.stateStore.getParticipant(roomId, peerId),
        this.stateStore.getLobbyPeer(roomId, peerId),
        this.stateStore.listProducers(roomId, peerId),
        this.stateStore.listConsumers(roomId, peerId),
        this.stateStore.listTransports(roomId, peerId),
        this.stateStore.getRecording(roomId),
      ]);

    const wasJoined = joinedParticipant !== null;
    const participant = joinedParticipant ?? lobbyParticipant;

    // Close media producers, consumers, and transports in parallel
    await Promise.all([
      ...producers.map(async (producer) => {
        try {
          await this.options.media.closeProducer({
            nodeId: producer.mediaNodeId,
            producerId: producer.producerId,
          });
        } catch {
          // Best-effort cleanup
        }
        if (recording && recording.status === 'recording' && this.options.recorder) {
          await this.dispatchRecorderCommand(recording, 'detach', {
            producer: {
              producerId: producer.producerId,
              peerId: producer.peerId,
              kind: producer.kind,
              source: producer.source,
            },
          }).catch(() => {});
        }
      }),
      ...consumers.map(async (consumer) => {
        try {
          await this.options.media.closeConsumer({
            nodeId: consumer.mediaNodeId,
            consumerId: consumer.consumerId,
          });
        } catch {
          // Best-effort cleanup
        }
      }),
      ...transports.map(async (transport) => {
        try {
          await this.options.media.closeTransport({
            nodeId: transport.mediaNodeId,
            transportId: transport.transportId,
          });
        } catch {
          // Best-effort cleanup
        }
      }),
    ]);

    const producerIds = producers.map((p) => p.producerId);
    const consumerIds = consumers.map((c) => c.consumerId);
    const transportIds = transports.map((t) => t.transportId);

    const deleteMediaTask =
      producerIds.length > 0 || consumerIds.length > 0 || transportIds.length > 0
        ? this.stateStore.deleteMediaObjectsBatch
          ? this.stateStore.deleteMediaObjectsBatch(roomId, {
              producerIds,
              consumerIds,
              transportIds,
            })
          : Promise.all([
              ...producerIds.map((id) => this.stateStore.deleteProducer(roomId, id)),
              ...consumerIds.map((id) => this.stateStore.deleteConsumer(roomId, id)),
              ...transportIds.map((id) => this.stateStore.deleteTransport(roomId, id)),
            ])
        : Promise.resolve();

    await Promise.all([
      deleteMediaTask,
      this.stateStore.removeParticipant(roomId, peerId),
      this.stateStore.removeLobbyPeer(roomId, peerId),
      ...(sessionId ? [this.stateStore.deleteSession(sessionId)] : []),
      ...producers.map((producer) =>
        this.stateStore.publishRoomEvent(roomId, {
          roomId,
          event: 'media.producerClosed',
          data: { producerId: producer.producerId, peerId },
        }),
      ),
    ]);

    if (wasJoined && participant) {
      await this.stateStore.publishRoomEvent(roomId, {
        roomId,
        event: 'peer.left',
        data: { peerId, participantId: participant.participantId, reason },
        // With Redis this can arrive after the same participant's newer device has joined
        excludePeerId: peerId,
      });
      if (this.options.events?.onParticipantLeft) {
        void Promise.resolve(
          this.options.events.onParticipantLeft({ roomId, participant, reason }),
        ).catch(() => {});
      }
    }

    if (!wasJoined && lobbyParticipant) {
      await this.publishLobbyPeerLeft(roomId, lobbyParticipant, reason, lobbyReason);
    }

    return recording;
  }

  private async teardownRoomIfEmpty(roomId: string): Promise<void> {
    // Tear down router & room state under lifecycle lock so concurrent joins cannot race (H9)
    await this.withRoomLifecycleLock(roomId, async () => {
      const [remainingParticipants, remainingLobby] = await Promise.all([
        this.stateStore.listParticipants(roomId),
        this.stateStore.listLobbyPeers(roomId),
      ]);

      if (remainingParticipants.length === 0 && remainingLobby.length === 0) {
        const room = await this.stateStore.getRoom(roomId);
        if (room && !room.closed) {
          const activeRec = await this.stateStore.getRecording(roomId);
          if (activeRec && ACTIVE_RECORDING_STATUSES.has(activeRec.status) && this.options.recorder) {
            if (activeRec.status === 'recording' || activeRec.status === 'starting') {
              await this.markRecordingStopping(activeRec);
              await this.dispatchRecorderCommand(activeRec, 'stop', { reason: 'room_closed' }).catch(
                () => {},
              );
            }
          }
          try {
            await this.options.media.closeRouter({
              nodeId: room.mediaNodeId,
              routerId: room.routerId,
            });
          } catch {
            // Best-effort cleanup
          }
          await this.stateStore.deleteRoom(roomId);
          this.lastActiveSpeakerByRoom.delete(roomId);
          if (this.options.events?.onRoomEnded) {
            void Promise.resolve(
              this.options.events.onRoomEnded({ roomId, reason: 'empty' }),
            ).catch(() => {});
          }
        }
      }
    }).catch(() => {
      // Best-effort teardown
    });
  }

  // --- Media Handlers (Strict Ownership Enforced) ---

  private async handleGetRouterRtpCapabilities(
    conn: ClientConnection,
  ): Promise<{ rtpCapabilities: Record<string, unknown> }> {
    const room = await this.getActiveRoom(conn.roomId!);
    try {
      const rtpCapabilities = await this.options.media.getRouterRtpCapabilities({
        nodeId: room.mediaNodeId,
        routerId: room.routerId,
      });
      return { rtpCapabilities };
    } catch (err) {
      if (!this.isRecoverableMediaRouterError(err)) {
        throw err;
      }
      const recoveredCaps = await this.withRoomLifecycleLock(room.roomId, async () => {
        const fresh = await this.stateStore.getRoom(room.roomId);
        if (!fresh || fresh.closed) {
          throw new MeetProtocolError('ROOM_CLOSED', 'Room has been closed');
        }
        if (fresh.mediaNodeId === room.mediaNodeId && fresh.routerId === room.routerId) {
          return this.recoverRoomRouterLocked(fresh);
        }
        return this.options.media.getRouterRtpCapabilities({
          nodeId: fresh.mediaNodeId,
          routerId: fresh.routerId,
        });
      });
      return { rtpCapabilities: recoveredCaps };
    }
  }

  private async handleSetRtpCapabilities(
    conn: ClientConnection,
    payload: { rtpCapabilities: Record<string, unknown> },
  ): Promise<{ ok: true }> {
    conn.rtpCapabilities = payload.rtpCapabilities;
    return { ok: true };
  }

  private async handleCreateTransport(
    conn: ClientConnection,
    payload: { direction: 'send' | 'recv'; forceTcp?: boolean },
  ) {
    const room = await this.getActiveRoom(conn.roomId!);
    const existingTransports = await this.stateStore.listTransports(room.roomId, conn.peerId!);
    const maxTransports = this.options.maxTransportsPerPeer ?? 4;
    if (existingTransports.length >= maxTransports) {
      throw new MeetProtocolError('RATE_LIMITED', 'Maximum transports per peer exceeded');
    }
    const transport = await this.options.media.createWebRtcTransport({
      nodeId: room.mediaNodeId,
      routerId: room.routerId,
      peerId: conn.peerId!,
      direction: payload.direction,
      forceTcp: payload.forceTcp,
    });

    await this.stateStore.setTransport({
      transportId: transport.id,
      roomId: room.roomId,
      peerId: conn.peerId!,
      mediaNodeId: room.mediaNodeId,
      routerId: room.routerId,
      direction: payload.direction,
      createdAt: Date.now(),
    });

    return transport;
  }

  private async handleConnectTransport(
    conn: ClientConnection,
    payload: { transportId: string; dtlsParameters: Record<string, unknown> },
  ): Promise<{ connected: true }> {
    const transport = await this.stateStore.getTransport(conn.roomId!, payload.transportId);
    if (!transport) {
      throw new MeetProtocolError('TRANSPORT_NOT_FOUND', 'Transport not found');
    }
    if (transport.peerId !== conn.peerId) {
      throw new MeetProtocolError('FORBIDDEN', 'Cannot connect another peer transport');
    }

    await this.options.media.connectWebRtcTransport({
      nodeId: transport.mediaNodeId,
      transportId: transport.transportId,
      dtlsParameters: payload.dtlsParameters,
    });
    return { connected: true };
  }

  private async handleRestartIce(
    conn: ClientConnection,
    payload: { transportId: string },
  ): Promise<{ iceParameters: Record<string, unknown> }> {
    const transport = await this.stateStore.getTransport(conn.roomId!, payload.transportId);
    if (!transport) {
      throw new MeetProtocolError('TRANSPORT_NOT_FOUND', 'Transport not found');
    }
    if (transport.peerId !== conn.peerId) {
      throw new MeetProtocolError('FORBIDDEN', 'Cannot restart ICE on another peer transport');
    }

    const iceParameters = await this.options.media.restartIce({
      nodeId: transport.mediaNodeId,
      transportId: transport.transportId,
    });
    return { iceParameters };
  }

  private async handleProduce(
    conn: ClientConnection,
    payload: {
      transportId: string;
      kind: 'audio' | 'video';
      source: 'mic' | 'webcam' | 'screen' | 'screen-audio';
      rtpParameters: Record<string, unknown>;
      appData?: Record<string, unknown>;
    },
  ): Promise<{ producerId: string }> {
    const roomId = conn.roomId!;
    const peerId = conn.peerId!;

    const transport = await this.stateStore.getTransport(roomId, payload.transportId);
    if (!transport) {
      throw new MeetProtocolError('TRANSPORT_NOT_FOUND', 'Transport not found');
    }
    if (transport.peerId !== peerId) {
      throw new MeetProtocolError('FORBIDDEN', 'Cannot produce on another peer transport');
    }
    if (transport.direction !== 'send') {
      throw new MeetProtocolError('INVALID_PAYLOAD', 'Cannot produce on a recv transport');
    }

    const existingProducers = await this.stateStore.listProducers(roomId, peerId);
    const maxProducers = this.options.maxProducersPerPeer ?? 6;
    if (existingProducers.length >= maxProducers) {
      throw new MeetProtocolError('RATE_LIMITED', 'Maximum producers per peer exceeded');
    }

    const { producerId } = await this.options.media.produce({
      nodeId: transport.mediaNodeId,
      transportId: transport.transportId,
      kind: payload.kind,
      source: payload.source,
      rtpParameters: payload.rtpParameters,
      appData: {
        ...(payload.appData ?? {}),
        peerId,
        source: payload.source,
      },
    });

    const record: ProducerRecord = {
      producerId,
      roomId,
      peerId,
      transportId: transport.transportId,
      mediaNodeId: transport.mediaNodeId,
      kind: payload.kind,
      source: payload.source,
      paused: false,
      createdAt: Date.now(),
    };
    await this.stateStore.setProducer(record);

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'media.newProducer',
      data: toProducerSummary(record),
      excludePeerId: peerId,
    });

    // Auto-attach newly produced media tracks to an active recording ONLY if peer consented (C1 + C4)
    const recording = await this.stateStore.getRecording(roomId);
    if (
      recording &&
      recording.status === 'recording' &&
      this.options.recorder &&
      (!recording.audioOnly || payload.kind === 'audio') &&
      (!recording.requireConsent || recording.consent?.responses[peerId] === 'accepted')
    ) {
      await this.dispatchRecorderCommand(recording, 'attach', {
        producer: {
          producerId,
          peerId,
          kind: payload.kind,
          source: payload.source,
        },
      }).catch(() => {});
    }

    return { producerId };
  }

  private assertCanModifyProducer(conn: ClientConnection, producer: ProducerRecord): void {
    const isOwner = producer.peerId === conn.peerId;
    const isModerator = conn.participant?.permissions.includes('room:moderate') ?? false;
    if (!isOwner && !isModerator) {
      throw new MeetProtocolError(
        'FORBIDDEN',
        'Cannot modify another peer producer without room:moderate permission',
      );
    }
  }

  private async handleCloseProducer(
    conn: ClientConnection,
    payload: { producerId: string },
  ): Promise<{ producerId: string; closed: true }> {
    const roomId = conn.roomId!;
    const producer = await this.stateStore.getProducer(roomId, payload.producerId);
    if (!producer) {
      throw new MeetProtocolError('PRODUCER_NOT_FOUND', 'Producer not found');
    }
    this.assertCanModifyProducer(conn, producer);

    await this.options.media.closeProducer({
      nodeId: producer.mediaNodeId,
      producerId: producer.producerId,
    });
    await this.stateStore.deleteProducer(roomId, producer.producerId);

    const recording = await this.stateStore.getRecording(roomId);
    if (recording && recording.status === 'recording' && this.options.recorder) {
      await this.dispatchRecorderCommand(recording, 'detach', {
        producer: {
          producerId: producer.producerId,
          peerId: producer.peerId,
          kind: producer.kind,
          source: producer.source,
        },
      }).catch(() => {});
    }

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'media.producerClosed',
      data: { producerId: producer.producerId, peerId: producer.peerId },
    });

    return { producerId: producer.producerId, closed: true };
  }

  private async handlePauseProducer(
    conn: ClientConnection,
    payload: { producerId: string },
  ): Promise<{ producerId: string; paused: true }> {
    const roomId = conn.roomId!;
    const producer = await this.stateStore.getProducer(roomId, payload.producerId);
    if (!producer) {
      throw new MeetProtocolError('PRODUCER_NOT_FOUND', 'Producer not found');
    }
    this.assertCanModifyProducer(conn, producer);

    await this.options.media.pauseProducer({
      nodeId: producer.mediaNodeId,
      producerId: producer.producerId,
    });
    producer.paused = true;
    await this.stateStore.setProducer(producer);

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'media.producerPaused',
      data: { producerId: producer.producerId, peerId: producer.peerId },
    });

    return { producerId: producer.producerId, paused: true };
  }

  private async handleResumeProducer(
    conn: ClientConnection,
    payload: { producerId: string },
  ): Promise<{ producerId: string; paused: false }> {
    const roomId = conn.roomId!;
    const producer = await this.stateStore.getProducer(roomId, payload.producerId);
    if (!producer) {
      throw new MeetProtocolError('PRODUCER_NOT_FOUND', 'Producer not found');
    }
    // Only the producer owner may resume their own mic/camera (moderators may pause/close, never unmute)
    if (producer.peerId !== conn.peerId) {
      throw new MeetProtocolError('FORBIDDEN', 'Only the producer owner may resume media');
    }

    await this.options.media.resumeProducer({
      nodeId: producer.mediaNodeId,
      producerId: producer.producerId,
    });
    producer.paused = false;
    await this.stateStore.setProducer(producer);

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'media.producerResumed',
      data: { producerId: producer.producerId, peerId: producer.peerId },
    });

    return { producerId: producer.producerId, paused: false };
  }

  private async handleConsume(
    conn: ClientConnection,
    payload: {
      producerId: string;
      transportId: string;
      rtpCapabilities: Record<string, unknown>;
    },
  ) {
    const roomId = conn.roomId!;
    const peerId = conn.peerId!;
    const room = await this.getActiveRoom(roomId);

    const transport = await this.stateStore.getTransport(roomId, payload.transportId);
    if (!transport) {
      throw new MeetProtocolError('TRANSPORT_NOT_FOUND', 'Transport not found');
    }
    if (transport.peerId !== peerId) {
      throw new MeetProtocolError('FORBIDDEN', 'Cannot consume on another peer transport');
    }
    if (transport.direction !== 'recv') {
      throw new MeetProtocolError('INVALID_PAYLOAD', 'Cannot consume on a send transport');
    }

    const producer = await this.stateStore.getProducer(roomId, payload.producerId);
    if (!producer) {
      throw new MeetProtocolError('PRODUCER_NOT_FOUND', 'Producer not found');
    }

    const existingConsumers = await this.stateStore.listConsumers(roomId, peerId);
    const maxConsumers = this.options.maxConsumersPerPeer ?? 64;
    if (existingConsumers.length >= maxConsumers) {
      throw new MeetProtocolError('RATE_LIMITED', 'Maximum consumers per peer exceeded');
    }

    const consumer = await this.options.media.consume({
      nodeId: room.mediaNodeId,
      routerId: room.routerId,
      transportId: transport.transportId,
      producerId: producer.producerId,
      rtpCapabilities: payload.rtpCapabilities,
      paused: true,
    });

    await this.stateStore.setConsumer({
      consumerId: consumer.id,
      roomId,
      peerId,
      transportId: transport.transportId,
      producerId: producer.producerId,
      mediaNodeId: room.mediaNodeId,
      kind: consumer.kind,
      paused: true,
      createdAt: Date.now(),
    });

    return {
      ...consumer,
      producerPeerId: producer.peerId,
      source: producer.source,
    };
  }

  private async getOwnedConsumer(conn: ClientConnection, consumerId: string) {
    const consumer = await this.stateStore.getConsumer(conn.roomId!, consumerId);
    if (!consumer) {
      throw new MeetProtocolError('CONSUMER_NOT_FOUND', 'Consumer not found');
    }
    if (consumer.peerId !== conn.peerId) {
      throw new MeetProtocolError('FORBIDDEN', 'Cannot control another peer consumer');
    }
    return consumer;
  }

  private async handleResumeConsumer(
    conn: ClientConnection,
    payload: { consumerId: string },
  ): Promise<{ ok: true }> {
    const consumer = await this.getOwnedConsumer(conn, payload.consumerId);
    await this.options.media.resumeConsumer({
      nodeId: consumer.mediaNodeId,
      consumerId: consumer.consumerId,
    });
    consumer.paused = false;
    await this.stateStore.setConsumer(consumer);
    return { ok: true };
  }

  private async handlePauseConsumer(
    conn: ClientConnection,
    payload: { consumerId: string },
  ): Promise<{ ok: true }> {
    const consumer = await this.getOwnedConsumer(conn, payload.consumerId);
    await this.options.media.pauseConsumer({
      nodeId: consumer.mediaNodeId,
      consumerId: consumer.consumerId,
    });
    consumer.paused = true;
    await this.stateStore.setConsumer(consumer);
    return { ok: true };
  }

  private async handleCloseConsumer(
    conn: ClientConnection,
    payload: { consumerId: string },
  ): Promise<{ consumerId: string; closed: true }> {
    const consumer = await this.getOwnedConsumer(conn, payload.consumerId);
    await this.options.media.closeConsumer({
      nodeId: consumer.mediaNodeId,
      consumerId: consumer.consumerId,
    });
    await this.stateStore.deleteConsumer(conn.roomId!, consumer.consumerId);
    return { consumerId: consumer.consumerId, closed: true };
  }

  private async handleSetConsumerPreferredLayers(
    conn: ClientConnection,
    payload: { consumerId: string; spatialLayer: number; temporalLayer?: number },
  ): Promise<{ ok: true }> {
    const consumer = await this.getOwnedConsumer(conn, payload.consumerId);
    await this.options.media.setConsumerPreferredLayers({
      nodeId: consumer.mediaNodeId,
      consumerId: consumer.consumerId,
      spatialLayer: payload.spatialLayer,
      temporalLayer: payload.temporalLayer,
    });
    return { ok: true };
  }

  private async handleSetConsumerPriority(
    conn: ClientConnection,
    payload: { consumerId: string; priority: number },
  ): Promise<{ ok: true }> {
    const consumer = await this.getOwnedConsumer(conn, payload.consumerId);
    await this.options.media.setConsumerPriority({
      nodeId: consumer.mediaNodeId,
      consumerId: consumer.consumerId,
      priority: payload.priority,
    });
    return { ok: true };
  }

  private async handleRequestConsumerKeyFrame(
    conn: ClientConnection,
    payload: { consumerId: string },
  ): Promise<{ ok: true }> {
    const consumer = await this.getOwnedConsumer(conn, payload.consumerId);
    await this.options.media.requestConsumerKeyFrame({
      nodeId: consumer.mediaNodeId,
      consumerId: consumer.consumerId,
    });
    return { ok: true };
  }

  // --- Chat, Envelope Crypto & S3 File Uploads ---

  /** Tells a client that sees packet loss whether it happened before the media server. */
  private async handleGetProducerLoss(
    conn: ClientConnection,
    payload: { producerIds: string[] },
  ): Promise<ProducerLossResult> {
    const { media } = this.options;
    const loss: Record<string, number> = {};
    if (media.getProducerLoss) {
      await Promise.all(
        payload.producerIds.map(async (producerId) => {
          const producer = await this.stateStore.getProducer(conn.roomId!, producerId);
          if (!producer) return;
          const pct = await media.getProducerLoss!({
            nodeId: producer.mediaNodeId,
            producerId,
          }).catch(() => null); // Unknown, such as from a media worker older than this server
          if (pct !== null) loss[producerId] = pct;
        }),
      );
    }
    return { loss };
  }

  private handleSetAudioOnly(
    conn: ClientConnection,
    payload: { audioOnly: boolean; reason: AudioOnlyReason },
  ): { audioOnly: boolean } {
    if (this.options.events?.onAudioOnlyChanged) {
      void Promise.resolve(
        this.options.events.onAudioOnlyChanged({
          roomId: conn.roomId!,
          participant: conn.participant!,
          audioOnly: payload.audioOnly,
          reason: payload.reason,
        }),
      ).catch(() => {});
    }
    return { audioOnly: payload.audioOnly };
  }

  private async handleChatKeyExchange(
    conn: ClientConnection,
    payload: { clientPublicKey: string },
  ): Promise<{ serverPublicKey: string; encryptionKeyId: string }> {
    const cryptoSession = await this.cryptoManager.establishSession({
      roomId: conn.roomId!,
      sessionId: conn.sessionId!,
      clientPublicKey: payload.clientPublicKey,
    });
    conn.cryptoSession = cryptoSession;
    return {
      serverPublicKey: cryptoSession.serverPublicKey,
      encryptionKeyId: cryptoSession.keyId,
    };
  }

  private async handleChatRequestUpload(
    conn: ClientConnection,
    payload: { fileName: string; mimeType: string; size: number; sha256?: string },
  ) {
    return this.chatService.requestUpload({
      roomId: conn.roomId!,
      participant: conn.participant!,
      fileName: payload.fileName,
      mimeType: payload.mimeType,
      size: payload.size,
      sha256: payload.sha256,
    });
  }

  private async handleChatSend(
    conn: ClientConnection,
    payload: {
      text?: string;
      attachmentIds?: string[];
      clientMessageId?: string;
      replyTo?: ChatReplyPreview;
      envelope?: {
        v: 1;
        alg: 'AES-256-GCM';
        kid: string;
        iv: string;
        ct: string;
        aad?: string;
      };
    },
  ) {
    const roomId = conn.roomId!;
    let text = payload.text;
    let attachmentIds = payload.attachmentIds;
    let clientMessageId = payload.clientMessageId;
    let replyTo = payload.replyTo;

    if (payload.envelope) {
      const decryptedRaw = await this.cryptoManager.decrypt<unknown>(
        conn.cryptoSession,
        payload.envelope,
        roomId,
      );
      const parsed = ChatPlaintextPayloadSchema.safeParse(decryptedRaw);
      if (!parsed.success) {
        throw new MeetProtocolError('INVALID_PAYLOAD', 'Decrypted chat payload is invalid');
      }
      text = parsed.data.text;
      attachmentIds = parsed.data.attachmentIds;
      clientMessageId = parsed.data.clientMessageId ?? clientMessageId;
      replyTo = parsed.data.replyTo ?? replyTo;
    } else if (this.cryptoManager.mode === 'required') {
      throw new MeetProtocolError(
        'ENCRYPTION_REQUIRED',
        'Encrypted envelope is required for chat messages',
      );
    }

    const message = await this.chatService.sendMessage({
      roomId,
      participant: conn.participant!,
      text,
      attachmentIds,
      replyTo,
      clientMessageId,
    });

    conn.lastTypingState = false;
    conn.lastTypingBroadcastAt = undefined;

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'chat.message',
      data: message,
      encryptMode: 'chat',
    });

    if (conn.cryptoSession && this.cryptoManager.mode !== 'disabled') {
      const envelope = await this.cryptoManager.encrypt(conn.cryptoSession, message);
      return {
        messageId: message.messageId,
        createdAt: message.createdAt,
        envelope,
      };
    }

    return {
      messageId: message.messageId,
      createdAt: message.createdAt,
      message,
    };
  }

  private async handleChatTyping(
    conn: ClientConnection,
    payload: { isTyping: boolean },
  ): Promise<{ ok: true; throttled?: boolean }> {
    const now = Date.now();
    if (
      conn.lastTypingState === payload.isTyping &&
      conn.lastTypingBroadcastAt !== undefined &&
      now - conn.lastTypingBroadcastAt < TYPING_THROTTLE_MS
    ) {
      return { ok: true, throttled: true };
    }

    conn.lastTypingState = payload.isTyping;
    conn.lastTypingBroadcastAt = now;

    const roomId = conn.roomId!;
    const participant = conn.participant!;

    // Ephemeral Pub/Sub broadcast only — NEVER persisted to chat history / DB / Redis keys
    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'chat.typing',
      data: {
        peerId: participant.peerId,
        participantId: participant.participantId,
        displayName: participant.displayName,
        isTyping: payload.isTyping,
        timestamp: now,
      },
      excludePeerId: participant.peerId,
      audience: 'joined',
    });

    return { ok: true };
  }

  private async handleChatGetHistory(
    conn: ClientConnection,
    payload: { limit: number; before?: number },
  ) {
    if (this.cryptoManager.mode === 'required' && !conn.cryptoSession) {
      throw new MeetProtocolError(
        'ENCRYPTION_REQUIRED',
        'Encryption key exchange is required before fetching chat history',
      );
    }

    const messages = await this.chatService.getHistory({
      roomId: conn.roomId!,
      limit: payload.limit,
      before: payload.before,
      participant: conn.participant!,
    });

    if (conn.cryptoSession && this.cryptoManager.mode !== 'disabled') {
      const envelope = await this.cryptoManager.encrypt(conn.cryptoSession, { messages });
      return { envelope };
    }

    return { messages };
  }

  private async handleChatRequestDownload(
    conn: ClientConnection,
    payload: { fileId: string },
  ) {
    return this.chatService.requestDownload({
      roomId: conn.roomId!,
      fileId: payload.fileId,
      participant: conn.participant!,
    });
  }

  // --- Namespaced Plugin Messaging ---

  private async handlePluginSend(
    conn: ClientConnection,
    payload: {
      pluginId: string;
      topic: string;
      targetPeerId?: string;
      payload?: unknown;
      envelope?: {
        v: 1;
        alg: 'AES-256-GCM';
        kid: string;
        iv: string;
        ct: string;
        aad?: string;
      };
    },
  ): Promise<{ sent: true; sentAt: number }> {
    const roomId = conn.roomId!;
    let decryptedPayload = payload.payload;

    if (payload.envelope) {
      decryptedPayload = await this.cryptoManager.decrypt<unknown>(
        conn.cryptoSession,
        payload.envelope,
        roomId,
      );
    } else if (this.cryptoManager.mode === 'required') {
      throw new MeetProtocolError(
        'ENCRYPTION_REQUIRED',
        'Encrypted envelope is required for plugin messages',
      );
    }

    if (payload.targetPeerId) {
      const target = await this.stateStore.getParticipant(roomId, payload.targetPeerId);
      if (!target) {
        throw new MeetProtocolError('PEER_NOT_FOUND', 'Target peer is not in the room');
      }
    }

    const sentAt = Date.now();
    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'plugin.message',
      data: {
        pluginId: payload.pluginId,
        topic: payload.topic,
        senderPeerId: conn.peerId!,
        senderParticipantId: conn.participant!.participantId,
        ...(payload.targetPeerId ? { targetPeerId: payload.targetPeerId } : {}),
        sentAt,
        payload: decryptedPayload,
      },
      targetPeerId: payload.targetPeerId,
      excludePeerId: payload.targetPeerId ? undefined : conn.peerId!,
      encryptMode: 'plugin',
    });

    return { sent: true, sentAt };
  }

  // --- Recording & Server-Enforced Consent Gate ---

  private async notifyLateJoinerIfRecordingRequiresConsent(
    roomId: string,
    peerId: string,
  ): Promise<void> {
    if (!this.options.recorder) return;
    try {
      // Checked before taking the lock, so a slow recorder start never delays the person joining
      const latest = await this.stateStore.getRecording(roomId);
      if (!latest?.requireConsent) return;
      await this.withRecordingLock(roomId, async () => {
        const record = await this.stateStore.getRecording(roomId);
        if (!record || !record.requireConsent) return;
        if (record.status !== 'consent_pending' && record.status !== 'recording') return;
        if (record.consent?.responses[peerId] === 'accepted') return;

        if (!record.requiredConsentPeerIds.includes(peerId)) {
          record.requiredConsentPeerIds.push(peerId);
        }
        if (record.consent) {
          record.consent.required = true;
        }
        record.updatedAt = Date.now();
        await this.stateStore.setRecording(record);

        await this.stateStore.publishRoomEvent(roomId, {
          roomId,
          event: 'recording.consentRequired',
          data: {
            recordingId: record.recordingId,
            requestedBy: record.requestedByPeerId,
            requestedByName: record.requestedByName,
            audioOnly: record.audioOnly,
            consent: record.consent,
          },
          targetPeerId: peerId,
        });
      });
    } catch {
      // Best-effort late-joiner consent notification
    }
  }

  private async withRecordingLock<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
    const lockKey = `recording:${roomId}`;
    const owner = `${this.podId}:${crypto.randomUUID()}`;
    let acquired = false;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      acquired = await this.stateStore.acquireLock(lockKey, owner, 15_000);
      if (acquired) break;
      await sleep(25 + Math.floor(Math.random() * 20));
    }
    if (!acquired) {
      throw new MeetProtocolError('INTERNAL_ERROR', 'Recording state lock contention');
    }
    try {
      return await fn();
    } finally {
      await this.stateStore.releaseLock(lockKey, owner);
    }
  }

  private async handleRecordingStart(
    conn: ClientConnection,
    payload: {
      audioOnly?: boolean;
      requireConsent?: boolean;
      title?: string;
      metadata?: Record<string, unknown>;
    },
  ) {
    if (!this.options.recorder) {
      throw new MeetProtocolError('RECORDING_NOT_CONFIGURED', 'Recording is not configured');
    }

    const roomId = conn.roomId!;
    const room = await this.getActiveRoom(roomId);

    return this.withRecordingLock(roomId, async () => {
      const existing = await this.stateStore.getRecording(roomId);
      // Recover automatically if a prior stop got stuck > 30s (H11)
      if (existing && ACTIVE_RECORDING_STATUSES.has(existing.status) && !isStuckStopping(existing)) {
        throw new MeetProtocolError('RECORDING_ALREADY_ACTIVE', 'Recording is already active');
      }
      return this.beginRecordingLocked(room, {
        requestedBy: conn.participant!,
        requireConsent:
          this.options.recording?.requireConsentByDefault ?? payload.requireConsent ?? true,
        audioOnly: payload.audioOnly ?? this.options.recording?.defaultAudioOnly ?? false,
        title: payload.title,
        metadata: payload.metadata,
        // In a room the server records, a restart by a participant is just as unstoppable
        automatic: existing?.automatic === true,
      });
    });
  }

  /** Creates the record and starts capturing, or asks for consent first. Needs the recording lock. */
  private async beginRecordingLocked(
    room: RoomRecord,
    params: {
      requestedBy: ParticipantSnapshot | null;
      requireConsent: boolean;
      audioOnly: boolean;
      title?: string;
      metadata?: Record<string, unknown>;
      automatic: boolean;
      retryOf?: RoomRecordingRecord;
    },
  ) {
    const { roomId } = room;
    const { requestedBy, requireConsent, audioOnly } = params;
    const participants = await this.stateStore.listParticipants(roomId);
    // Whoever agreed to the recording this one replaces isn't asked twice in one call
    const responses: Record<string, 'accepted' | 'declined'> = {};
    for (const { peerId } of participants) {
      if (params.retryOf?.consent?.responses[peerId] === 'accepted') responses[peerId] = 'accepted';
    }
    if (requestedBy) responses[requestedBy.peerId] = 'accepted';
    const askedPeerIds = participants.map((p) => p.peerId).filter((id) => !responses[id]);
    const mustAsk = requireConsent && askedPeerIds.length > 0;
    const recordingId = `rec_${crypto.randomUUID().replace(/-/g, '')}`;
    const now = Date.now();

    const consent: RecordingConsentState = {
      recordingId,
      required: mustAsk,
      requestedBy: requestedBy?.peerId ?? '',
      requestedAt: now,
      responses,
    };

    const record: RoomRecordingRecord = {
      recordingId,
      roomId,
      status: mustAsk ? 'consent_pending' : 'starting',
      ownerPodId: this.podId,
      requestedByPeerId: requestedBy?.peerId ?? '',
      requestedByParticipantId: requestedBy?.participantId ?? '',
      requestedByName: requestedBy?.displayName ?? '',
      audioOnly,
      requireConsent,
      ...(params.title ? { title: params.title } : {}),
      ...(params.metadata ? { metadata: params.metadata } : {}),
      ...(params.automatic ? { automatic: true } : {}),
      mediaNodeId: room.mediaNodeId,
      routerId: room.routerId,
      consent,
      requiredConsentPeerIds: askedPeerIds,
      startedAt: now,
      updatedAt: now,
    };

    if (mustAsk) {
      await this.stateStore.setRecording(record);
      await this.stateStore.publishRoomEvent(roomId, {
        roomId,
        event: 'recording.statusChanged',
        data: {
          recordingId,
          status: 'consent_pending',
          consent,
          ...(record.automatic ? { automatic: true } : {}),
        },
      });
      await this.stateStore.publishRoomEvent(roomId, {
        roomId,
        event: 'recording.consentRequired',
        data: {
          recordingId,
          requestedBy: record.requestedByPeerId,
          requestedByName: record.requestedByName,
          audioOnly,
          consent,
        },
        targetPeerIds: record.requiredConsentPeerIds,
      });
      return { recordingId, status: 'consent_pending' as const, consent };
    }

    await this.startRecorderForRecord(record, params.retryOf);
    return { recordingId, status: 'recording' as const, consent };
  }

  /**
   * Starts, takes over or restarts the room's automatic recording when it should be running.
   * Never throws: failures reach the application through `onRecordingInterrupted`.
   */
  private async ensureAutomaticRecording(
    roomId: string,
    trigger: 'admitted' | 'joined' | 'restart',
  ): Promise<void> {
    const setting = this.options.recording?.automatic;
    if (!setting || !this.options.recorder || this.closing) return;
    try {
      const before = await this.stateStore.getRecording(roomId);
      if (before?.automatic && ACTIVE_RECORDING_STATUSES.has(before.status)) return;

      // Once the room has started recording automatically, its settings are on the record
      let settings: AutomaticRecordingOptions | undefined;
      if (before?.automatic) {
        settings = before;
      } else {
        const participants = await this.stateStore.listParticipants(roomId);
        const everyoneIn =
          participants.length > 1 &&
          participants.some((p) => !p.permissions.includes('room:lobby'));
        if (trigger !== 'admitted' && !everyoneIn) return;
        const decided =
          typeof setting === 'function' ? await setting({ roomId, participants }) : setting;
        if (!decided) return;
        settings = decided === true ? {} : decided;
      }

      await this.withRecordingLock(roomId, async () => {
        const room = await this.stateStore.getRoom(roomId);
        if (!room || room.closed || room.mediaUnavailable || this.closing) return;
        const existing = await this.stateStore.getRecording(roomId);
        if (existing && ACTIVE_RECORDING_STATUSES.has(existing.status) && !isStuckStopping(existing)) {
          if (existing.automatic || existing.status === 'stopping') return;
          // Someone pressed Record before the patient came in: keep it, but nobody can stop it now
          existing.automatic = true;
          existing.updatedAt = Date.now();
          await this.stateStore.setRecording(existing);
          await this.stateStore.publishRoomEvent(roomId, {
            roomId,
            event: 'recording.statusChanged',
            data: {
              recordingId: existing.recordingId,
              status: existing.status,
              automatic: true,
              ...(existing.consent ? { consent: existing.consent } : {}),
            },
          });
          return;
        }
        if (existing?.automatic && existing.stopReason === 'consent_denied') return;

        await this.beginRecordingLocked(room, {
          requestedBy: null,
          requireConsent: this.options.recording?.requireConsentByDefault ?? true,
          audioOnly: settings.audioOnly ?? this.options.recording?.defaultAudioOnly ?? false,
          title: settings.title,
          metadata: settings.metadata,
          automatic: true,
          retryOf: existing?.automatic ? existing : undefined,
        });
      });
    } catch (err) {
      this.options.logger?.error?.('Automatic recording did not start', {
        roomId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleSilentRecordingTrack(track: SilentRecordingTrack): Promise<void> {
    const notify = this.options.events?.onRecordingTrackMissing;
    if (!notify) return;
    const { recordingId, roomId, peerId, kind, source } = track;
    try {
      const [record, participant] = await Promise.all([
        this.stateStore.getRecording(roomId),
        this.stateStore.getParticipant(roomId, peerId),
      ]);
      await notify({
        roomId,
        recordingId,
        automatic: record?.recordingId === recordingId && record.automatic === true,
        peerId,
        participant,
        kind,
        source,
      });
    } catch (err) {
      this.options.logger?.error?.('Could not report a track missing from the recording', {
        recordingId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private notifyRecordingInterrupted(
    record: RoomRecordingRecord,
    reason: 'start_failed' | RecordingStopReason,
    error?: string,
  ): void {
    if (!this.options.events?.onRecordingInterrupted) return;
    void Promise.resolve(
      this.options.events.onRecordingInterrupted({
        roomId: record.roomId,
        recordingId: record.recordingId,
        automatic: record.automatic === true,
        reason,
        ...(error ? { error } : {}),
      }),
    ).catch(() => {});
  }

  /** Marks a recording that stopped under a room that is still open, and tells room and host. */
  private async failInterruptedRecording(
    record: RoomRecordingRecord,
    stopReason: RecordingStopReason,
  ): Promise<void> {
    record.status = 'failed';
    record.stopReason = stopReason;
    record.updatedAt = Date.now();
    await this.stateStore.setRecording(record);
    await this.releaseRecordingOwnership(record.recordingId);
    await this.stateStore.publishRoomEvent(record.roomId, {
      roomId: record.roomId,
      event: 'recording.statusChanged',
      data: {
        recordingId: record.recordingId,
        status: 'failed',
        stopReason,
      },
    });
    this.notifyRecordingInterrupted(record, stopReason);
  }

  /** So the recorder's own "captured" report isn't taken for an early stop. */
  private async markRecordingStopping(record: RoomRecordingRecord): Promise<void> {
    record.status = 'stopping';
    record.updatedAt = Date.now();
    await this.stateStore.setRecording(record);
  }

  /** On shutdown the recorder sessions of this pod end: say so, and let another pod start anew. */
  private async handOverOwnedRecordings(): Promise<void> {
    await Promise.all(
      [...this.ownedRecordings].map(async ([recordingId, roomId]) => {
        try {
          const record = await this.stateStore.getRecording(roomId);
          await this.options.recorder?.stopRecording(recordingId, 'server_lost');
          if (
            record?.recordingId === recordingId &&
            (record.status === 'recording' || record.status === 'starting')
          ) {
            await this.failInterruptedRecording(record, 'server_lost');
          }
        } catch {
          // Best-effort: another pod notices through `ownerSeenAt`
        }
      }),
    );
    this.ownedRecordings.clear();
    this.recordingOwnedSince.clear();
  }

  private podGoneAfterMs(): number {
    return this.options.recordingOwnerTimeoutMs ?? 6_000;
  }

  /** Says this pod is alive, and looks for recordings whose pod isn't. */
  private async beat(): Promise<void> {
    if (this.closing || this.beatRunning) return;
    this.beatRunning = true;
    try {
      if (this.ownedRecordings.size > 0) {
        await this.stateStore.touchPod?.(this.podId, this.podGoneAfterMs());
      }
      await Promise.all([
        ...[...this.roomLocalConnections.keys()].map((roomId) =>
          this.noticeLostRecording(roomId).catch(() => {}),
        ),
        ...[...this.ownedRecordings].map(([recordingId, roomId]) =>
          this.stopRecordingTakenOver(recordingId, roomId).catch(() => {}),
        ),
      ]);
    } catch {
      // The state store is unreachable: the next beat tries again
    } finally {
      this.beatRunning = false;
    }
  }

  /** The room's recording is run by a pod that is gone: set it to failed and start a new one. */
  private async noticeLostRecording(roomId: string): Promise<void> {
    if (!this.options.recorder || this.closing) return;
    const record = await this.stateStore.getRecording(roomId);
    if (record?.status !== 'recording' && record?.status !== 'starting') return;
    if (await this.isRecordingLost(record)) await this.checkRoomRecording(roomId);
  }

  private async isRecordingLost(record: RoomRecordingRecord): Promise<boolean> {
    if (record.ownerPodId === this.podId) return !this.ownedRecordings.has(record.recordingId);
    // Set by every pod that says it is alive; without it the owner runs an older version
    if (record.ownerSeenAt === undefined || !record.ownerPodId) return false;
    if (this.stateStore.isPodAlive) return !(await this.stateStore.isPodAlive(record.ownerPodId));
    return Date.now() - record.ownerSeenAt > this.staleThresholdMs();
  }

  /**
   * This pod was cut off for so long that another one took the room's recording over. Ends the
   * recorder session here, so the room isn't recorded twice.
   */
  private async stopRecordingTakenOver(recordingId: string, roomId: string): Promise<void> {
    const ownedSince = this.recordingOwnedSince.get(recordingId) ?? Date.now();
    if (Date.now() - ownedSince < this.podGoneAfterMs()) return;
    const record = await this.stateStore.getRecording(roomId);
    if (!record) return;
    const takenOver =
      record.recordingId !== recordingId ||
      (record.status === 'failed' && record.stopReason === 'server_lost');
    if (takenOver) await this.stopOwnedRecording(recordingId, 'server_lost');
  }

  /**
   * Periodic check of one room's recording: keeps this pod's ownership fresh, notices a recording
   * whose pod died, and retries an automatic recording that isn't running.
   */
  private async checkRoomRecording(roomId: string): Promise<void> {
    if (!this.options.recorder || this.closing) return;
    const seen = await this.stateStore.getRecording(roomId);
    if (!seen) return;

    if (seen.status === 'recording' || seen.status === 'starting') {
      const owned = this.ownedRecordings.has(seen.recordingId);
      if (!owned && !(await this.isRecordingLost(seen))) return;

      await this.withRecordingLock(roomId, async () => {
        const record = await this.stateStore.getRecording(roomId);
        if (
          record?.recordingId !== seen.recordingId ||
          (record.status !== 'recording' && record.status !== 'starting')
        ) {
          return;
        }
        if (this.ownedRecordings.has(record.recordingId)) {
          record.ownerSeenAt = Date.now();
          await this.stateStore.setRecording(record);
        } else if (await this.isRecordingLost(record)) {
          await this.failInterruptedRecording(record, 'server_lost');
        }
      });
      if (owned) return;
    }

    if (seen.automatic) {
      await this.ensureAutomaticRecording(roomId, 'restart');
    }
  }

  private async handleRecordingRespondConsent(
    conn: ClientConnection,
    payload: { recordingId: string; decision: 'accepted' | 'declined' },
  ) {
    if (!this.options.recorder) {
      throw new MeetProtocolError('RECORDING_NOT_CONFIGURED', 'Recording is not configured');
    }

    const roomId = conn.roomId!;
    const peerId = conn.peerId!;

    return this.withRecordingLock(roomId, async () => {
      const record = await this.stateStore.getRecording(roomId);
      if (!record || record.recordingId !== payload.recordingId) {
        throw new MeetProtocolError('RECORDING_NOT_ACTIVE', 'No matching recording found');
      }
      if (
        (record.status !== 'consent_pending' && record.status !== 'recording') ||
        // Nobody was asked, so nobody can end the recording by declining
        !record.requireConsent ||
        !record.consent
      ) {
        if (record.status === 'failed') {
          throw new MeetProtocolError(
            'RECORDING_CONSENT_DENIED',
            'Recording consent was declined',
          );
        }
        throw new MeetProtocolError(
          'RECORDING_NOT_ACTIVE',
          'Recording is not awaiting consent',
        );
      }

      // Handle late-joiner consent during an active recording (C4)
      if (record.status === 'recording') {
        record.consent.responses[peerId] = payload.decision;
        record.updatedAt = Date.now();

        if (this.options.events?.onRecordingConsent) {
          void Promise.resolve(
            this.options.events.onRecordingConsent({
              roomId,
              recordingId: record.recordingId,
              peerId,
              participantId: conn.participant!.participantId,
              decision: payload.decision,
            }),
          ).catch(() => {});
        }

        if (payload.decision === 'declined') {
          record.status = 'stopping';
          record.stopReason = 'consent_denied';
          await this.stateStore.setRecording(record);
          await this.dispatchRecorderCommand(record, 'stop', { reason: 'consent_denied' }).catch(
            () => {},
          );
          record.status = 'failed';
          await this.stateStore.setRecording(record);
          this.notifyRecordingInterrupted(record, 'consent_denied');
          await this.stateStore.publishRoomEvent(roomId, {
            roomId,
            event: 'recording.statusChanged',
            data: {
              recordingId: record.recordingId,
              status: 'failed',
              stopReason: 'consent_denied',
              errorCode: 'RECORDING_CONSENT_DENIED',
              declinedBy: peerId,
              consent: record.consent,
            },
          });
          return {
            recordingId: record.recordingId,
            status: 'failed' as const,
            stopReason: 'consent_denied' as const,
            errorCode: 'RECORDING_CONSENT_DENIED' as const,
            consent: record.consent,
          };
        }

        // Accepted! Attach this late joiner's existing producers now
        await this.stateStore.setRecording(record);
        const peerProducers = await this.stateStore.listProducers(roomId, peerId);
        for (const p of peerProducers) {
          if (record.audioOnly && p.kind !== 'audio') continue;
          await this.dispatchRecorderCommand(record, 'attach', {
            producer: {
              producerId: p.producerId,
              peerId: p.peerId,
              kind: p.kind,
              source: p.source,
            },
          }).catch(() => {});
        }
        await this.stateStore.publishRoomEvent(roomId, {
          roomId,
          event: 'recording.statusChanged',
          data: {
            recordingId: record.recordingId,
            status: 'recording',
            consent: record.consent,
          },
        });
        return {
          recordingId: record.recordingId,
          status: 'recording' as const,
          consent: record.consent,
        };
      }

      record.consent.responses[peerId] = payload.decision;
      record.updatedAt = Date.now();

      if (this.options.events?.onRecordingConsent) {
        void Promise.resolve(
          this.options.events.onRecordingConsent({
            roomId,
            recordingId: record.recordingId,
            peerId,
            participantId: conn.participant!.participantId,
            decision: payload.decision,
          }),
        ).catch(() => {});
      }

      if (payload.decision === 'declined') {
        record.status = 'failed';
        record.stopReason = 'consent_denied';
        await this.stateStore.setRecording(record);
        await this.stateStore.publishRoomEvent(roomId, {
          roomId,
          event: 'recording.statusChanged',
          data: {
            recordingId: record.recordingId,
            status: 'failed',
            stopReason: 'consent_denied',
            errorCode: 'RECORDING_CONSENT_DENIED',
            declinedBy: peerId,
            consent: record.consent,
          },
        });
        return {
          recordingId: record.recordingId,
          status: 'failed' as const,
          stopReason: 'consent_denied' as const,
          errorCode: 'RECORDING_CONSENT_DENIED' as const,
          consent: record.consent,
        };
      }

      // Check if every currently-joined required peer has accepted
      const currentPeers = await this.stateStore.listParticipants(roomId);
      const currentPeerIds = new Set(currentPeers.map((p) => p.peerId));
      const pendingRequired = record.requiredConsentPeerIds.filter((pid) =>
        currentPeerIds.has(pid),
      );
      const allAccepted = pendingRequired.every(
        (pid) => record.consent?.responses[pid] === 'accepted',
      );

      if (!allAccepted) {
        await this.stateStore.setRecording(record);
        await this.stateStore.publishRoomEvent(roomId, {
          roomId,
          event: 'recording.statusChanged',
          data: {
            recordingId: record.recordingId,
            status: 'consent_pending',
            consent: record.consent,
          },
        });
        return {
          recordingId: record.recordingId,
          status: 'consent_pending' as const,
          consent: record.consent,
        };
      }

      await this.startRecorderForRecord(record);
      return {
        recordingId: record.recordingId,
        status: 'recording' as const,
        consent: record.consent,
      };
    });
  }

  private async reevaluateRecordingConsentAfterLeave(
    roomId: string,
    leftPeerId: string,
  ): Promise<void> {
    if (!this.options.recorder) return;
    try {
      await this.withRecordingLock(roomId, async () => {
        const record = await this.stateStore.getRecording(roomId);
        if (!record || record.status !== 'consent_pending' || !record.consent) return;

        record.requiredConsentPeerIds = record.requiredConsentPeerIds.filter(
          (pid) => pid !== leftPeerId,
        );
        const currentPeers = await this.stateStore.listParticipants(roomId);
        if (currentPeers.length === 0) {
          record.status = 'idle';
          await this.stateStore.setRecording(record);
          return;
        }
        const currentPeerIds = new Set(currentPeers.map((p) => p.peerId));
        const pendingRequired = record.requiredConsentPeerIds.filter((pid) =>
          currentPeerIds.has(pid),
        );
        const allAccepted = pendingRequired.every(
          (pid) => record.consent?.responses[pid] === 'accepted',
        );
        if (allAccepted) {
          await this.startRecorderForRecord(record);
        } else {
          await this.stateStore.setRecording(record);
        }
      });
    } catch {
      // Best-effort re-evaluation
    }
  }

  /**
   * `retryOf` is an automatic recording that already stopped: when starting again fails too, it is
   * put back and nothing is reported twice.
   */
  private async startRecorderForRecord(
    record: RoomRecordingRecord,
    retryOf?: RoomRecordingRecord,
  ): Promise<void> {
    const recorder = this.options.recorder!;
    record.status = 'starting';
    record.updatedAt = Date.now();
    await this.takeRecordingOwnership(record);
    await this.stateStore.setRecording(record);

    const [room, participants, producers] = await Promise.all([
      this.getActiveRoom(record.roomId),
      this.stateStore.listParticipants(record.roomId),
      this.stateStore.listProducers(record.roomId),
    ]);

    record.mediaNodeId = room.mediaNodeId;
    record.routerId = room.routerId;

    // Only attach producers from participants who have accepted consent when consent is required (C4)
    const consentedProducers = record.requireConsent
      ? producers.filter((p) => record.consent?.responses[p.peerId] === 'accepted')
      : producers;

    const filteredProducers = record.audioOnly
      ? consentedProducers.filter((p) => p.kind === 'audio')
      : consentedProducers;

    const prefixBase = (this.options.recording?.storageKeyPrefix ?? 'meet').replace(
      /^\/+|\/+$/g,
      '',
    );

    let alreadyReported = false;
    try {
      const { recorderId } = await recorder.startRecording(
        {
          recordingId: record.recordingId,
          roomId: record.roomId,
          mediaNodeId: room.mediaNodeId,
          routerId: room.routerId,
          prefix: `${prefixBase}/${record.roomId}/recordings/${record.recordingId}`,
          title: record.title,
          startedByName: record.requestedByName,
          audioOnly: record.audioOnly,
          metadata: record.metadata,
          peers: participants.map((p) => ({
            peerId: p.peerId,
            participantId: p.participantId,
            displayName: p.displayName,
            ...(p.role ? { role: p.role } : {}),
          })),
          producers: filteredProducers.map((p) => ({
            producerId: p.producerId,
            peerId: p.peerId,
            kind: p.kind,
            source: p.source,
          })),
        },
        this.options.media,
      );

      // The room can end, or move to another media worker, while the recorder is starting
      const [roomNow, recordNow] = await Promise.all([
        this.stateStore.getRoom(record.roomId),
        this.stateStore.getRecording(record.roomId),
      ]);
      const ended = !roomNow || roomNow.closed;
      const sameRecord = recordNow?.recordingId === record.recordingId;
      // `recording` is the recorder's own report, which can overtake its answer
      const stillWanted =
        sameRecord && (recordNow.status === 'starting' || recordNow.status === 'recording');
      if (ended || roomNow.routerId !== room.routerId || !stillWanted) {
        // Reported once, below: not also as an early stop when the recorder says it captured
        if (!ended && stillWanted) await this.markRecordingStopping(recordNow);
        await recorder
          .stopRecording(record.recordingId, ended ? 'room_closed' : 'media_node_lost')
          .catch(() => {});
        if (ended) {
          await this.releaseRecordingOwnership(record.recordingId);
          await this.stateStore.deleteRecording(record.roomId);
          throw new RoomEndedDuringStartError();
        }
        alreadyReported = sameRecord && recordNow.status === 'failed';
        throw new MeetProtocolError('INTERNAL_ERROR', 'Recording was interrupted while starting');
      }

      record.status = 'recording';
      record.recorderId = recorderId;
      record.updatedAt = Date.now();
      await this.stateStore.setRecording(record);
      // Clear cached active speaker so the recorder receives the current speaker on the next tick
      this.lastActiveSpeakerByRoom.delete(record.roomId);

      await this.stateStore.publishRoomEvent(record.roomId, {
        roomId: record.roomId,
        event: 'recording.statusChanged',
        data: {
          recordingId: record.recordingId,
          status: 'recording',
          ...(record.consent ? { consent: record.consent } : {}),
          ...(record.automatic ? { automatic: true } : {}),
        },
      });
      if (this.options.events?.onRecordingStarted) {
        void Promise.resolve(
          this.options.events.onRecordingStarted({
            roomId: record.roomId,
            recordingId: record.recordingId,
            automatic: record.automatic === true,
          }),
        ).catch(() => {});
      }
      await this.attachProducersMissedDuringStart(
        record,
        filteredProducers.map((p) => p.producerId),
      );
    } catch (err) {
      if (err instanceof RoomEndedDuringStartError) {
        throw new MeetProtocolError('ROOM_CLOSED', 'Room has been closed');
      }
      await this.releaseRecordingOwnership(record.recordingId);
      if (alreadyReported) throw err;
      if (retryOf) {
        await this.stateStore.setRecording({ ...retryOf, updatedAt: Date.now() });
        throw err;
      }
      const errorMessage = err instanceof Error ? err.message : 'Failed to start recording';
      record.status = 'failed';
      record.updatedAt = Date.now();
      await this.stateStore.setRecording(record);
      await this.stateStore.publishRoomEvent(record.roomId, {
        roomId: record.roomId,
        event: 'recording.statusChanged',
        data: {
          roomId: record.roomId,
          recordingId: record.recordingId,
          status: 'failed',
          failReason: errorMessage,
          error: errorMessage,
        },
      });
      if (this.options.events?.onRecordingFailed) {
        void Promise.resolve(
          this.options.events.onRecordingFailed({
            recordingId: record.recordingId,
            roomId: record.roomId,
            status: 'failed',
            prefix: `${prefixBase}/${record.roomId}/recordings/${record.recordingId}`,
            artifacts: [],
            failReason: errorMessage,
            error: errorMessage,
            startedAt: record.startedAt,
            completedAt: record.updatedAt,
          }),
        ).catch(() => {});
      }
      this.notifyRecordingInterrupted(record, 'start_failed', errorMessage);
      throw err instanceof MeetProtocolError
        ? err
        : new MeetProtocolError('INTERNAL_ERROR', 'Failed to start recording');
    }
  }

  /** Tracks published while the recorder was starting saw no active recording to attach to. */
  private async attachProducersMissedDuringStart(
    record: RoomRecordingRecord,
    attachedProducerIds: readonly string[],
  ): Promise<void> {
    const producers = await this.stateStore.listProducers(record.roomId);
    const missed = producers.filter(
      (p) =>
        !attachedProducerIds.includes(p.producerId) &&
        (!record.audioOnly || p.kind === 'audio') &&
        (!record.requireConsent || record.consent?.responses[p.peerId] === 'accepted'),
    );
    for (const p of missed) {
      await this.dispatchRecorderCommand(record, 'attach', {
        producer: { producerId: p.producerId, peerId: p.peerId, kind: p.kind, source: p.source },
      }).catch(() => {});
    }
  }

  private async handleRecordingStop(
    conn: ClientConnection,
    payload: { recordingId?: string },
  ) {
    if (!this.options.recorder) {
      throw new MeetProtocolError('RECORDING_NOT_CONFIGURED', 'Recording is not configured');
    }

    const roomId = conn.roomId!;
    return this.withRecordingLock(roomId, async () => {
      const record = await this.stateStore.getRecording(roomId);
      if (
        !record ||
        !['consent_pending', 'starting', 'recording'].includes(record.status) ||
        (payload.recordingId && payload.recordingId !== record.recordingId)
      ) {
        throw new MeetProtocolError('RECORDING_NOT_ACTIVE', 'No active recording to stop');
      }
      if (record.automatic) {
        throw new MeetProtocolError(
          'RECORDING_AUTOMATIC',
          'This room is recorded automatically until it ends',
        );
      }

      if (record.status === 'consent_pending') {
        record.status = 'idle';
        record.updatedAt = Date.now();
        await this.stateStore.setRecording(record);
        await this.stateStore.publishRoomEvent(roomId, {
          roomId,
          event: 'recording.statusChanged',
          data: {
            recordingId: record.recordingId,
            status: 'idle',
            stopReason: 'user',
          },
        });
        return { recordingId: record.recordingId, status: 'idle' as const };
      }

      record.status = 'stopping';
      record.updatedAt = Date.now();
      await this.stateStore.setRecording(record);
      await this.stateStore.publishRoomEvent(roomId, {
        roomId,
        event: 'recording.statusChanged',
        data: {
          recordingId: record.recordingId,
          status: 'stopping',
        },
      });

      try {
        await this.dispatchRecorderCommand(record, 'stop', { reason: 'user' });
      } catch (err) {
        // Recover cleanly on stop failure so recording is never blocked for 24h (H11)
        const errorMessage = err instanceof Error ? err.message : 'recorder_lost';
        record.status = 'failed';
        record.updatedAt = Date.now();
        await this.stateStore.setRecording(record);
        await this.stateStore.publishRoomEvent(roomId, {
          roomId,
          event: 'recording.statusChanged',
          data: {
            roomId,
            recordingId: record.recordingId,
            status: 'failed',
            stopReason: 'recorder_lost',
            failReason: errorMessage,
            error: errorMessage,
          },
        });
        if (this.options.events?.onRecordingFailed) {
          void Promise.resolve(
            this.options.events.onRecordingFailed({
              recordingId: record.recordingId,
              roomId,
              status: 'failed',
              prefix: '',
              artifacts: [],
              stopReason: 'recorder_lost',
              failReason: errorMessage,
              error: errorMessage,
              startedAt: record.startedAt,
              completedAt: record.updatedAt,
            }),
          ).catch(() => {});
        }
        throw err instanceof MeetProtocolError
          ? err
          : new MeetProtocolError('INTERNAL_ERROR', 'Failed to stop recording');
      }
      return { recordingId: record.recordingId, status: 'stopping' as const };
    });
  }

  private async handleRecordingArtifact(rawArtifact: RecordingArtifact): Promise<void> {
    if (this.closing) return;
    if (!ACTIVE_RECORDING_STATUSES.has(rawArtifact.status)) {
      await this.releaseRecordingOwnership(rawArtifact.recordingId);
    }

    // Cluster-wide deduplication so only ONE pod processes each (recordingId, status) artifact (H5)
    const dedupKey = `artifact:${rawArtifact.recordingId}:${rawArtifact.status}`;
    const claimed = await this.stateStore.acquireLock(dedupKey, this.podId, 60_000);
    if (!claimed) return;

    let resolvedRoomId = rawArtifact.roomId?.trim();
    if ((!resolvedRoomId || resolvedRoomId === 'unknown') && this.stateStore.getRecordingRoomId) {
      const mappedRoomId = await this.stateStore.getRecordingRoomId(rawArtifact.recordingId);
      if (mappedRoomId) {
        resolvedRoomId = mappedRoomId;
      }
    }
    const artifact: RecordingArtifact =
      resolvedRoomId && resolvedRoomId !== rawArtifact.roomId
        ? { ...rawArtifact, roomId: resolvedRoomId }
        : rawArtifact;

    const [current, artifactRoom] = await Promise.all([
      this.stateStore.getRecording(artifact.roomId),
      this.stateStore.getRoom(artifact.roomId),
    ]);
    let stoppedEarly = false;
    if (current && current.recordingId === artifact.recordingId) {
      // That it runs is known from starting it, and may be outdated by now: it could be stopping
      const saysItRuns = artifact.status === 'starting' || artifact.status === 'recording';
      if (saysItRuns && ACTIVE_RECORDING_STATUSES.has(current.status)) return;
      stoppedEarly =
        (current.status === 'recording' || current.status === 'starting') &&
        !ACTIVE_RECORDING_STATUSES.has(artifact.status) &&
        !!artifactRoom &&
        !artifactRoom.closed;
      current.status = artifact.status;
      if (artifact.stopReason) current.stopReason = artifact.stopReason;
      current.updatedAt = Date.now();
      await this.stateStore.setRecording(current);
    }

    const errorMessage =
      artifact.status === 'failed'
        ? (artifact.failReason ?? artifact.stopReason ?? 'recording_failed')
        : artifact.failReason;

    // A newer recording is running: a report about the earlier one must not end it on screens
    const superseded =
      current !== null &&
      current.recordingId !== artifact.recordingId &&
      ACTIVE_RECORDING_STATUSES.has(current.status);
    if (!superseded) {
      await this.stateStore.publishRoomEvent(artifact.roomId, {
        roomId: artifact.roomId,
        event: 'recording.statusChanged',
        data: {
          roomId: artifact.roomId,
          recordingId: artifact.recordingId,
          status: artifact.status,
          ...(artifact.stopReason ? { stopReason: artifact.stopReason } : {}),
          ...(errorMessage ? { failReason: errorMessage, error: errorMessage } : {}),
        },
      });
    }

    if (current && stoppedEarly) {
      this.notifyRecordingInterrupted(
        current,
        artifact.stopReason ?? 'recorder_lost',
        errorMessage,
      );
      if (current.automatic) {
        void this.ensureAutomaticRecording(artifact.roomId, 'restart');
      }
    }

    if (artifact.status === 'failed') {
      if (this.options.events?.onRecordingFailed) {
        const failedArtifact: RecordingArtifact & { readonly error: string } = {
          ...artifact,
          failReason: errorMessage ?? 'recording_failed',
          error: errorMessage ?? 'recording_failed',
        };
        void Promise.resolve(this.options.events.onRecordingFailed(failedArtifact)).catch(() => {});
      }
      return;
    }

    if (artifact.status === 'ready') {
      if (this.options.events?.onRecordingReady) {
        void Promise.resolve(this.options.events.onRecordingReady(artifact)).catch(() => {});
      }

      if (
        this.options.recording?.autoTranscribe &&
        this.options.transcription &&
        this.options.storage
      ) {
        try {
          const doc = await this.options.transcription.transcribeRecording({
            artifact,
            storage: this.options.storage,
            languageHint: this.options.recording.languageHint,
          });
          await this.handleTranscriptReady(doc);
        } catch {
          this.options.logger?.error?.('Auto-transcription failed', {
            recordingId: artifact.recordingId,
            roomId: artifact.roomId,
          });
        }
      }
    }
  }

  private async handleTranscriptReady(doc: TranscriptDocument): Promise<void> {
    if (this.closing) return;
    if (this.notifiedTranscripts.has(doc.recordingId)) return;
    const claimed = await this.stateStore.acquireLock(
      `transcript:${doc.recordingId}`,
      this.podId,
      300_000,
    );
    if (!claimed) return;
    if (this.notifiedTranscripts.size >= 2000) {
      const oldest = this.notifiedTranscripts.values().next().value;
      if (oldest) this.notifiedTranscripts.delete(oldest);
    }
    this.notifiedTranscripts.add(doc.recordingId);

    await this.stateStore.publishRoomEvent(doc.roomId, {
      roomId: doc.roomId,
      event: 'transcription.ready',
      data: {
        recordingId: doc.recordingId,
        roomId: doc.roomId,
        provider: doc.provider,
        language: doc.language,
        generatedAt: doc.generatedAt,
        storageKey: doc.storageKey,
      },
    });

    if (this.options.events?.onTranscriptReady) {
      void Promise.resolve(this.options.events.onTranscriptReady(doc)).catch(() => {});
    }
  }

  // --- Media Worker Failover ---

  private async sweepStaleParticipants(): Promise<void> {
    if (this.closing || this.staleSweepRunning) return;
    this.staleSweepRunning = true;
    try {
      const activeRoomIds = Array.from(this.roomLocalConnections.keys());
      for (const roomId of activeRoomIds) {
        if (this.closing) break;
        try {
          await this.withRoomLifecycleLock(roomId, async () => {
            if (this.closing) return;
            await this.pruneStaleParticipantsLocked(roomId, '', Date.now());
          });
        } catch {
          // Best-effort sweep per room; never disrupt active calls
        }
      }
      // Not awaited: with the recorder down each attempt takes seconds, and rooms are independent
      for (const roomId of new Set([...activeRoomIds, ...this.ownedRecordings.values()])) {
        void this.checkRoomRecording(roomId).catch(() => {});
      }
    } finally {
      this.staleSweepRunning = false;
    }
  }

  private staleThresholdMs(): number {
    return (
      this.options.staleSessionThresholdMs ??
      Math.max(90_000, (this.options.disconnectGraceMs ?? 60_000) * 2)
    );
  }

  /**
   * Sweeps ghost participants left behind in Redis if a prior API pod crashed or restarted
   * before its in-memory disconnect timer fired. Only removes peers that have no live local
   * socket on this pod AND whose session record is missing or stale beyond the heartbeat window.
   * Must be called under the room lifecycle lock.
   */
  private async pruneStaleParticipantsLocked(
    roomId: string,
    excludePeerId: string,
    now: number,
  ): Promise<number> {
    const staleThresholdMs = this.staleThresholdMs();
    const [participants, lobbyPeers] = await Promise.all([
      this.stateStore.listParticipants(roomId),
      this.stateStore.listLobbyPeers(roomId),
    ]);
    if (participants.length === 0 && lobbyPeers.length === 0) return 0;

    const liveLocalPeers = new Set<string>();
    const localIds = this.roomLocalConnections.get(roomId);
    if (localIds) {
      for (const connId of localIds) {
        const c = this.connections.get(connId);
        if (c && !c.closed && c.peerId) {
          liveLocalPeers.add(c.peerId);
        }
      }
    }

    const stalePeers: Array<{ peerId: string; sessionId: string | null }> = [];
    for (const p of participants) {
      if (p.peerId === excludePeerId || liveLocalPeers.has(p.peerId)) continue;
      const sessId = await this.stateStore.getPeerSessionId(roomId, p.peerId);
      const sess = sessId ? await this.stateStore.getSession(sessId) : null;
      if (!sess || now - sess.lastSeenAt > staleThresholdMs) {
        stalePeers.push({ peerId: p.peerId, sessionId: sessId });
      }
    }

    for (const p of lobbyPeers) {
      if (p.peerId === excludePeerId || liveLocalPeers.has(p.peerId)) continue;
      const sessId = await this.stateStore.getPeerSessionId(roomId, p.peerId);
      const sess = sessId ? await this.stateStore.getSession(sessId) : null;
      if (sess && now - sess.lastSeenAt <= staleThresholdMs) continue;
      await this.stateStore.removeLobbyPeer(roomId, p.peerId);
      if (sessId) await this.stateStore.deleteSession(sessId);
      await this.publishLobbyPeerLeft(roomId, p, 'timeout', 'connection_lost');
    }

    if (stalePeers.length === 0) return 0;

    const [transports, producers, consumers] = await Promise.all([
      this.stateStore.listTransports(roomId),
      this.stateStore.listProducers(roomId),
      this.stateStore.listConsumers(roomId),
    ]);

    const stalePeerIds = new Set(stalePeers.map((s) => s.peerId));
    const staleTransportIds = transports
      .filter((t) => stalePeerIds.has(t.peerId))
      .map((t) => t.transportId);
    const staleProducerIds = producers
      .filter((p) => stalePeerIds.has(p.peerId))
      .map((p) => p.producerId);
    const staleConsumerIds = consumers
      .filter((c) => stalePeerIds.has(c.peerId))
      .map((c) => c.consumerId);

    if (
      staleTransportIds.length > 0 ||
      staleProducerIds.length > 0 ||
      staleConsumerIds.length > 0
    ) {
      if (this.stateStore.deleteMediaObjectsBatch) {
        await this.stateStore.deleteMediaObjectsBatch(roomId, {
          transportIds: staleTransportIds,
          producerIds: staleProducerIds,
          consumerIds: staleConsumerIds,
        });
      } else {
        await Promise.all([
          ...staleTransportIds.map((id) => this.stateStore.deleteTransport(roomId, id)),
          ...staleProducerIds.map((id) => this.stateStore.deleteProducer(roomId, id)),
          ...staleConsumerIds.map((id) => this.stateStore.deleteConsumer(roomId, id)),
        ]);
      }
    }

    for (const { peerId, sessionId } of stalePeers) {
      await this.stateStore.removeParticipant(roomId, peerId);
      if (sessionId) {
        await this.stateStore.deleteSession(sessionId);
      }
      await this.stateStore.publishRoomEvent(roomId, {
        roomId,
        event: 'peer.left',
        data: { peerId, reason: 'timeout' },
      });
    }

    return stalePeers.length;
  }

  private isRecoverableMediaRouterError(err: unknown): boolean {
    return (
      err instanceof MeetProtocolError &&
      (err.code === 'MEDIA_WORKER_TIMEOUT' ||
        err.code === 'MEDIA_WORKER_UNAVAILABLE' ||
        err.code === 'MEDIA_WORKER_ERROR')
    );
  }

  /**
   * Checks that the room's media server still has the room before anyone is let into the call, and
   * moves the room to another one if it hasn't. Throws `MEDIA_WORKER_UNAVAILABLE` when none can
   * take it. Must be called under the room lock.
   */
  private async ensureRoomMediaLocked(room: RoomRecord, region?: string): Promise<void> {
    if (!room.mediaUnavailable) {
      const answer = await this.probeRoomRouter(room);
      if (answer === 'ready') return;
      if (answer === 'silent') {
        let listed = true;
        try {
          const nodes = await this.options.media.listHealthyNodes();
          listed = nodes.some((node) => node.nodeId === room.mediaNodeId);
        } catch {
          // Unknown: treat it as listed, so a call that may be running isn't moved
        }
        if (listed) {
          // Too busy to answer, or gone moments ago. Moving the room could cut a running call, and
          // once the server is known to be gone the room is moved anyway.
          throw new MeetProtocolError(
            'MEDIA_WORKER_UNAVAILABLE',
            'The media server of this room does not answer',
          );
        }
      }
    }
    try {
      await this.recoverRoomRouterLocked(room, region);
    } catch (err) {
      if (err instanceof MeetProtocolError && !this.isRecoverableMediaRouterError(err)) throw err;
      throw new MeetProtocolError('MEDIA_WORKER_UNAVAILABLE', 'No media server is available');
    }
  }

  /** `gone`: the media server answers but doesn't have the room, e.g. after its restart. */
  private async probeRoomRouter(room: RoomRecord): Promise<'ready' | 'gone' | 'silent'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.options.media
          .getRouterRtpCapabilities({ nodeId: room.mediaNodeId, routerId: room.routerId })
          .then(() => 'ready' as const)
          .catch((err: unknown) =>
            err instanceof MeetProtocolError &&
            (err.code === 'MEDIA_WORKER_TIMEOUT' || err.code === 'MEDIA_WORKER_UNAVAILABLE')
              ? ('silent' as const)
              : ('gone' as const),
          ),
        new Promise<'silent'>((resolve) => {
          timer = setTimeout(() => resolve('silent'), ROUTER_PROBE_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Re-allocates a room's mediasoup router onto a healthy media worker and clears stale
   * transports/producers/consumers belonging to the dead node. Must be called under room lock.
   */
  private async recoverRoomRouterLocked(
    room: RoomRecord,
    region?: string,
  ): Promise<Record<string, unknown>> {
    const oldNodeId = room.mediaNodeId;
    const oldRouterId = room.routerId;
    const roomId = room.roomId;

    void this.options.media.closeRouter({ nodeId: oldNodeId, routerId: oldRouterId }).catch(() => {});

    let next: { nodeId: string; routerId: string; rtpCapabilities: Record<string, unknown> };
    try {
      next = await this.options.media.createRouter({ roomId, region });
    } catch (err) {
      if (err instanceof MeetProtocolError) throw err;
      throw new MeetProtocolError(
        'MEDIA_WORKER_UNAVAILABLE',
        err instanceof Error ? err.message : 'Failed to recover media router',
      );
    }

    room.mediaNodeId = next.nodeId;
    room.routerId = next.routerId;
    room.mediaUnavailable = false;
    room.updatedAt = Date.now();
    await this.stateStore.setRoom(room);

    const [transports, producers, consumers, recording] = await Promise.all([
      this.stateStore.listTransports(roomId),
      this.stateStore.listProducers(roomId),
      this.stateStore.listConsumers(roomId),
      this.stateStore.getRecording(roomId),
    ]);

    const staleTransportIds = transports
      .filter((t) => t.mediaNodeId === oldNodeId)
      .map((t) => t.transportId);
    const staleProducerIds = producers
      .filter((p) => p.mediaNodeId === oldNodeId)
      .map((p) => p.producerId);
    const staleConsumerIds = consumers
      .filter((c) => c.mediaNodeId === oldNodeId)
      .map((c) => c.consumerId);

    if (
      staleTransportIds.length > 0 ||
      staleProducerIds.length > 0 ||
      staleConsumerIds.length > 0
    ) {
      if (this.stateStore.deleteMediaObjectsBatch) {
        await this.stateStore.deleteMediaObjectsBatch(roomId, {
          transportIds: staleTransportIds,
          producerIds: staleProducerIds,
          consumerIds: staleConsumerIds,
        });
      } else {
        await Promise.all([
          ...staleTransportIds.map((id) => this.stateStore.deleteTransport(roomId, id)),
          ...staleProducerIds.map((id) => this.stateStore.deleteProducer(roomId, id)),
          ...staleConsumerIds.map((id) => this.stateStore.deleteConsumer(roomId, id)),
        ]);
      }
    }

    await this.interruptRecordingOnLostNode(recording, oldNodeId);

    if (staleTransportIds.length > 0 || staleProducerIds.length > 0 || staleConsumerIds.length > 0) {
      await this.stateStore.publishRoomEvent(roomId, {
        roomId,
        event: 'media.workerFailover',
        data: {
          oldNodeId,
          newNodeId: next.nodeId,
          newRouterId: next.routerId,
          routerRtpCapabilities: next.rtpCapabilities,
          producers: [],
        },
      });
    }

    if (recording?.automatic) {
      void this.ensureAutomaticRecording(roomId, 'restart');
    }

    return next.rtpCapabilities;
  }

  private async interruptRecordingOnLostNode(
    recording: RoomRecordingRecord | null,
    lostNodeId: string,
  ): Promise<void> {
    if (!recording || !ACTIVE_RECORDING_STATUSES.has(recording.status)) return;
    if (recording.mediaNodeId !== lostNodeId) return;
    await this.failInterruptedRecording(recording, 'media_node_lost');
  }

  private async handleMediaNodeLost(nodeId: string): Promise<void> {
    if (this.closing) return;

    // Every pod cleans up its OWN local active recorder sessions attached to the lost node (C1)
    if (this.options.recorder) {
      try {
        await this.options.recorder.handleMediaNodeLost(nodeId);
      } catch {
        // Best-effort recorder cleanup
      }
    }

    const affectedRoomIds = await this.stateStore.listRoomIdsByMediaNode(nodeId);
    for (const roomId of affectedRoomIds) {
      const lockKey = `failover:room:${roomId}`;
      const owner = `${this.podId}:${crypto.randomUUID()}`;
      const acquired = await this.stateStore.acquireLock(lockKey, owner, 15_000);
      if (!acquired) continue;

      try {
        const room = await this.stateStore.getRoom(roomId);
        if (!room || room.closed || room.mediaNodeId !== nodeId) continue;

        const oldRouterId = room.routerId;
        // Best-effort close on old node in case it was a transient network partition (H12)
        void this.options.media.closeRouter({ nodeId, routerId: oldRouterId }).catch(() => {});

        let next: { nodeId: string; routerId: string; rtpCapabilities: Record<string, unknown> };
        try {
          next = await this.options.media.createRouter({ roomId });
        } catch {
          room.mediaUnavailable = true;
          room.updatedAt = Date.now();
          await this.stateStore.setRoom(room);
          await this.interruptRecordingOnLostNode(
            await this.stateStore.getRecording(roomId),
            nodeId,
          );
          await this.stateStore.publishRoomEvent(roomId, {
            roomId,
            event: 'media.workerFailover',
            data: {
              oldNodeId: nodeId,
              mediaUnavailable: true,
            },
          });
          continue;
        }

        room.mediaNodeId = next.nodeId;
        room.routerId = next.routerId;
        room.mediaUnavailable = false;
        room.updatedAt = Date.now();
        await this.stateStore.setRoom(room);

        // Clear stale media objects tied to the dead media node
        const [transports, producers, consumers, recording] = await Promise.all([
          this.stateStore.listTransports(roomId),
          this.stateStore.listProducers(roomId),
          this.stateStore.listConsumers(roomId),
          this.stateStore.getRecording(roomId),
        ]);

        const staleTransportIds = transports
          .filter((t) => t.mediaNodeId === nodeId)
          .map((t) => t.transportId);
        const staleProducerIds = producers
          .filter((p) => p.mediaNodeId === nodeId)
          .map((p) => p.producerId);
        const staleConsumerIds = consumers
          .filter((c) => c.mediaNodeId === nodeId)
          .map((c) => c.consumerId);

        if (
          staleTransportIds.length > 0 ||
          staleProducerIds.length > 0 ||
          staleConsumerIds.length > 0
        ) {
          if (this.stateStore.deleteMediaObjectsBatch) {
            await this.stateStore.deleteMediaObjectsBatch(roomId, {
              transportIds: staleTransportIds,
              producerIds: staleProducerIds,
              consumerIds: staleConsumerIds,
            });
          } else {
            await Promise.all([
              ...staleTransportIds.map((id) => this.stateStore.deleteTransport(roomId, id)),
              ...staleProducerIds.map((id) => this.stateStore.deleteProducer(roomId, id)),
              ...staleConsumerIds.map((id) => this.stateStore.deleteConsumer(roomId, id)),
            ]);
          }
        }

        await this.interruptRecordingOnLostNode(recording, nodeId);

        // Canonical WorkerFailoverEventSchema payload (H3)
        await this.stateStore.publishRoomEvent(roomId, {
          roomId,
          event: 'media.workerFailover',
          data: {
            oldNodeId: nodeId,
            newNodeId: next.nodeId,
            newRouterId: next.routerId,
            routerRtpCapabilities: next.rtpCapabilities,
            producers: [],
          },
        });
        if (recording?.automatic) {
          void this.ensureAutomaticRecording(roomId, 'restart');
        }
      } catch {
        this.options.logger?.error?.('Media worker failover failed for room', {
          roomId,
          mediaNodeId: nodeId,
        });
      } finally {
        await this.stateStore.releaseLock(lockKey, owner);
      }
    }
  }

  // --- Moderation & Lobby Handlers ---

  private async handleRoomLock(
    conn: ClientConnection,
    locked: boolean,
  ): Promise<{ locked: boolean }> {
    const room = await this.getActiveRoom(conn.roomId!);
    room.locked = locked;
    room.updatedAt = Date.now();
    await this.stateStore.setRoom(room);

    await this.stateStore.publishRoomEvent(room.roomId, {
      roomId: room.roomId,
      event: 'room.lockChanged',
      data: { roomId: room.roomId, locked, byPeerId: conn.peerId! },
      audience: 'all',
    });

    return { locked };
  }

  private async handleLobbyAdmit(
    conn: ClientConnection,
    payload: { peerId: string },
  ): Promise<{ admitted: true; peerId: string }> {
    const roomId = conn.roomId!;
    const lobbyPeer = await this.stateStore.getLobbyPeer(roomId, payload.peerId);
    if (!lobbyPeer) {
      throw new MeetProtocolError('PEER_NOT_FOUND', 'Lobby peer not found');
    }
    if (lobbyPeer.away) {
      throw new MeetProtocolError('PEER_AWAY', 'This person has lost their connection');
    }
    await this.withRoomLifecycleLock(roomId, async () => {
      const room = await this.getActiveRoom(roomId);
      await this.ensureRoomMediaLocked(room);
    });

    await this.stateStore.removeLobbyPeer(roomId, payload.peerId);
    await this.stateStore.upsertParticipant(roomId, lobbyPeer);

    const targetSessionId = await this.stateStore.getPeerSessionId(roomId, payload.peerId);
    if (targetSessionId) {
      const targetSession = await this.stateStore.getSession(targetSessionId);
      if (targetSession) {
        targetSession.status = 'joined';
        targetSession.lastSeenAt = Date.now();
        await this.stateStore.setSession(targetSession);
      }
    }

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'peer.joined',
      data: { peer: lobbyPeer },
      excludePeerId: payload.peerId,
    });

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'lobby.peerAdmitted',
      data: { peerId: payload.peerId, byPeerId: conn.peerId! },
      targetPeerId: payload.peerId,
      audience: 'all',
      control: { kind: 'admitLobby', peerId: payload.peerId },
    });

    await this.notifyLateJoinerIfRecordingRequiresConsent(roomId, payload.peerId);
    void this.ensureAutomaticRecording(roomId, 'admitted');

    if (this.options.events?.onParticipantJoined) {
      void Promise.resolve(
        this.options.events.onParticipantJoined({
          roomId,
          participant: lobbyPeer,
          resumed: false,
        }),
      ).catch(() => {});
    }

    return { admitted: true, peerId: payload.peerId };
  }

  private async handleLobbyReject(
    conn: ClientConnection,
    payload: { peerId: string },
  ): Promise<{ rejected: true; peerId: string }> {
    const roomId = conn.roomId!;
    const lobbyPeer = await this.stateStore.getLobbyPeer(roomId, payload.peerId);
    if (!lobbyPeer) {
      throw new MeetProtocolError('PEER_NOT_FOUND', 'Lobby peer not found');
    }

    await this.stateStore.removeLobbyPeer(roomId, payload.peerId);
    const targetSessionId = await this.stateStore.getPeerSessionId(roomId, payload.peerId);
    if (targetSessionId) {
      await this.stateStore.deleteSession(targetSessionId);
    }

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'lobby.peerRejected',
      data: { peerId: payload.peerId, byPeerId: conn.peerId! },
      targetPeerId: payload.peerId,
      audience: 'all',
      control: { kind: 'rejectLobby', peerId: payload.peerId },
    });
    await this.publishLobbyPeerLeft(roomId, lobbyPeer, 'rejected', 'rejected');

    return { rejected: true, peerId: payload.peerId };
  }

  private async handleModeratorMutePeer(
    conn: ClientConnection,
    payload: { peerId: string },
  ): Promise<{ peerId: string; pausedProducerIds: string[] }> {
    const roomId = conn.roomId!;
    const target = await this.stateStore.getParticipant(roomId, payload.peerId);
    if (!target) {
      throw new MeetProtocolError('PEER_NOT_FOUND', 'Target peer not found');
    }

    const producers = await this.stateStore.listProducers(roomId, payload.peerId);
    const audioProducers = producers.filter((p) => p.kind === 'audio');
    const pausedProducerIds: string[] = [];

    for (const producer of audioProducers) {
      await this.options.media.pauseProducer({
        nodeId: producer.mediaNodeId,
        producerId: producer.producerId,
      });
      producer.paused = true;
      await this.stateStore.setProducer(producer);
      pausedProducerIds.push(producer.producerId);

      await this.stateStore.publishRoomEvent(roomId, {
        roomId,
        event: 'media.producerPaused',
        data: { producerId: producer.producerId, peerId: payload.peerId },
      });
    }

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'moderator.muted',
      data: { byPeerId: conn.peerId!, producerIds: pausedProducerIds },
      targetPeerId: payload.peerId,
    });

    return { peerId: payload.peerId, pausedProducerIds };
  }

  private async handleModeratorStopPeerVideo(
    conn: ClientConnection,
    payload: { peerId: string },
  ): Promise<{ peerId: string; closedProducerIds: string[] }> {
    const roomId = conn.roomId!;
    const target = await this.stateStore.getParticipant(roomId, payload.peerId);
    if (!target) {
      throw new MeetProtocolError('PEER_NOT_FOUND', 'Target peer not found');
    }

    const producers = await this.stateStore.listProducers(roomId, payload.peerId);
    const videoProducers = producers.filter((p) => p.kind === 'video');
    const recording = await this.stateStore.getRecording(roomId);
    const closedProducerIds: string[] = [];

    for (const producer of videoProducers) {
      await this.options.media.closeProducer({
        nodeId: producer.mediaNodeId,
        producerId: producer.producerId,
      });
      await this.stateStore.deleteProducer(roomId, producer.producerId);
      closedProducerIds.push(producer.producerId);

      if (recording && recording.status === 'recording' && this.options.recorder) {
        await this.dispatchRecorderCommand(recording, 'detach', {
          producer: {
            producerId: producer.producerId,
            peerId: producer.peerId,
            kind: producer.kind,
            source: producer.source,
          },
        }).catch(() => {});
      }

      await this.stateStore.publishRoomEvent(roomId, {
        roomId,
        event: 'media.producerClosed',
        data: { producerId: producer.producerId, peerId: payload.peerId },
      });
    }

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'moderator.videoStopped',
      data: { byPeerId: conn.peerId!, producerIds: closedProducerIds },
      targetPeerId: payload.peerId,
    });

    return { peerId: payload.peerId, closedProducerIds };
  }

  private async handleModeratorKickPeer(
    conn: ClientConnection,
    payload: { peerId: string },
  ): Promise<{ kicked: true; peerId: string }> {
    const roomId = conn.roomId!;
    const target = await this.stateStore.getParticipant(roomId, payload.peerId);
    if (!target) {
      throw new MeetProtocolError('PEER_NOT_FOUND', 'Target peer not found');
    }

    const targetSessionId = await this.stateStore.getPeerSessionId(roomId, payload.peerId);

    // Notify target peer and disconnect them on whichever pod hosts their socket
    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'moderator.kicked',
      data: { byPeerId: conn.peerId!, peerId: payload.peerId },
      targetPeerId: payload.peerId,
      control: { kind: 'kick', peerId: payload.peerId, reason: 'Kicked by moderator' },
    });

    await this.cleanupParticipant(
      roomId,
      payload.peerId,
      targetSessionId ?? `missing_${payload.peerId}`,
      'kicked',
    );

    return { kicked: true, peerId: payload.peerId };
  }

  private async handleModeratorCloseRoom(
    conn: ClientConnection,
  ): Promise<{ closed: true; roomId: string }> {
    const roomId = conn.roomId!;
    await this.getActiveRoom(roomId);
    await this.endRoom(roomId, {
      endedReason: 'moderator_closed',
      eventData: { byPeerId: conn.peerId! },
      socketReason: 'Room closed by moderator',
    });
    return { closed: true, roomId };
  }

  /**
   * Ends a room for everyone from the application, such as when the session's time is up. Works on
   * any pod. `closed` is false when the room isn't open (nobody joined, or it already ended). For
   * five minutes nobody can join the ended room; after that, `authorizeJoin` decides.
   */
  async closeRoom(roomId: string, options?: CloseRoomOptions): Promise<{ closed: boolean }> {
    const closed = await this.endRoom(roomId, {
      endedReason: options?.reason ?? 'application_closed',
      eventData: options?.reason ? { reason: options.reason } : {},
      socketReason: 'Room closed by the application',
    });
    return { closed };
  }

  private async endRoom(
    roomId: string,
    how: { endedReason: string; eventData: Record<string, unknown>; socketReason: string },
  ): Promise<boolean> {
    // Under the lifecycle lock, so nobody slips in while it closes and it only ends once
    const room = await this.withRoomLifecycleLock(roomId, async () => {
      const current = await this.stateStore.getRoom(roomId);
      if (!current || current.closed) return null;
      current.closed = true;
      current.updatedAt = Date.now();
      await this.stateStore.setRoom(current);
      return current;
    });
    if (!room) return false;

    const recording = await this.stateStore.getRecording(roomId);
    if (recording && ACTIVE_RECORDING_STATUSES.has(recording.status) && this.options.recorder) {
      if (recording.status === 'recording' || recording.status === 'starting') {
        await this.markRecordingStopping(recording);
        await this.dispatchRecorderCommand(recording, 'stop', { reason: 'room_closed' }).catch(
          () => {},
        );
      }
    }

    try {
      await this.options.media.closeRouter({
        nodeId: room.mediaNodeId,
        routerId: room.routerId,
      });
    } catch {
      // Best-effort cleanup
    }

    const [participants, lobbyPeers] = await Promise.all([
      this.stateStore.listParticipants(roomId),
      this.stateStore.listLobbyPeers(roomId),
    ]);
    await Promise.all(
      [...participants, ...lobbyPeers].map(async (peer) => {
        const sid = await this.stateStore.getPeerSessionId(roomId, peer.peerId);
        if (sid) {
          await this.stateStore.deleteSession(sid);
        }
      }),
    );

    await this.stateStore.publishRoomEvent(roomId, {
      roomId,
      event: 'room.closed',
      data: { roomId, ...how.eventData },
      audience: 'all',
      control: { kind: 'closeRoom', reason: how.socketReason },
    });

    // Purge ephemeral participants, media, chat, and verified files, then write a 5-min closed tombstone (H10)
    await this.stateStore.deleteRoom(roomId);
    this.lastActiveSpeakerByRoom.delete(roomId);
    await this.stateStore.setRoom(room, 300);

    if (this.options.events?.onRoomEnded) {
      void Promise.resolve(
        this.options.events.onRoomEnded({ roomId, reason: how.endedReason }),
      ).catch(() => {});
    }

    return true;
  }
}
