import {
  MeetProtocolError,
  WireEventFrameSchema,
  WireResponseFrameSchema,
  type ClientAction,
  type ServerEventName,
  type WireRequestFrame,
} from '@scriptechn/meet-protocol';

export type SignalingConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'closed';

export type SignalingEventHandler = (event: ServerEventName, data: unknown) => void;
/** Why the socket closed. Present only on transitions caused by a WebSocket close frame. */
export interface SignalingCloseInfo {
  readonly code: number;
  readonly reason?: string;
}

/** Close code the meeting server sends when a newer join or resume took over this session. */
export const SESSION_REPLACED_CLOSE_CODE = 4002;

export type SignalingStateHandler = (
  state: SignalingConnectionState,
  closeInfo?: SignalingCloseInfo,
) => void;

export type SignalingErrorCode =
  | 'REQUEST_TIMEOUT'
  | 'TRANSPORT_CLOSED'
  | 'CONNECTION_FAILED'
  | 'RECONNECT_EXHAUSTED';

export class SignalingError extends Error {
  readonly code: SignalingErrorCode;

  constructor(code: SignalingErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'SignalingError';
    this.code = code;
  }
}

/**
 * Minimal portable signaling transport interface so host apps can plug
 * custom transports (e.g., multiplexed WS, custom auth relay) while
 * `WebSocketSignalingTransport` serves as the default `/meet-ws` client.
 */
export interface SignalingTransport {
  readonly state: SignalingConnectionState;
  connect(): Promise<void>;
  request<T = unknown>(action: ClientAction, data?: unknown, timeoutMs?: number): Promise<T>;
  onEvent(handler: SignalingEventHandler): () => void;
  onStateChange(handler: SignalingStateHandler): () => void;
  close(code?: number, reason?: string): void;
}

/**
 * Minimal WebSocket surface supported identically by Browsers, React Native,
 * Node 22+, Bun, `ws`, and unit-test mocks.
 */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketConstructor = new (
  url: string,
  protocols?: string | string[],
) => WebSocketLike;

export interface WebSocketSignalingTransportOptions {
  /** Base or full signaling URL (http/https normalized to ws/wss; defaults path to `/meet-ws`). */
  url: string;
  /** Optional explicit WebSocket path override (defaults to `/meet-ws` when URL has no path). */
  path?: string;
  protocols?: string | string[];
  /** Injectable WebSocket constructor for React Native, Node, or tests. */
  WebSocket?: WebSocketConstructor;
  /** Default RPC request timeout in milliseconds (default: 10_000). */
  defaultRequestTimeoutMs?: number;
  /** Enable jittered exponential backoff auto-reconnect (default: true). */
  autoReconnect?: boolean;
  /** Initial reconnect delay in milliseconds (default: 1_000). */
  reconnectBaseDelayMs?: number;
  /** Cap for exponential reconnect backoff in milliseconds (default: 8_000). */
  reconnectMaxDelayMs?: number;
  /** Total reconnect window in milliseconds before giving up (default: 60_000). */
  reconnectMaxWindowMs?: number;
  /** Jitter ratio in [0, 1] applied symmetrically around backoff delay (default: 0.25). */
  reconnectJitterRatio?: number;
  /** Optional RNG injection for deterministic backoff testing. */
  random?: () => number;
  /** Optional clock injection for deterministic testing. */
  now?: () => number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  action: ClientAction;
}

const WS_OPEN = 1;
/** A reconnect that has not opened by then is tried again: a dead network just stays silent. */
const RECONNECT_OPEN_TIMEOUT_MS = 10_000;

export function normalizeSignalingUrl(rawUrl: string, pathOverride?: string): string {
  const normalizedProtocol = rawUrl
    .replace(/^http:\/\//i, 'ws://')
    .replace(/^https:\/\//i, 'wss://');

  try {
    const parsed = new URL(normalizedProtocol);
    if (pathOverride) {
      parsed.pathname = pathOverride.startsWith('/') ? pathOverride : `/${pathOverride}`;
    } else if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/meet-ws';
    }
    return parsed.toString();
  } catch {
    return normalizedProtocol;
  }
}

export function computeReconnectDelayMs(params: {
  attempt: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  random?: () => number;
}): number {
  const exp = Math.min(params.baseDelayMs * Math.pow(2, params.attempt), params.maxDelayMs);
  const clampedJitter = Math.max(0, Math.min(1, params.jitterRatio));
  if (clampedJitter === 0) {
    return Math.round(exp);
  }
  const rng = params.random ?? Math.random;
  const factor = 1 + (rng() * 2 - 1) * clampedJitter;
  return Math.max(0, Math.round(exp * factor));
}

function decodeMessageData(raw: unknown): string | null {
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(raw));
  }
  if (ArrayBuffer.isView(raw)) {
    return new TextDecoder().decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  }
  return null;
}

export class WebSocketSignalingTransport implements SignalingTransport {
  readonly url: string;
  private readonly protocols?: string | string[];
  private readonly wsCtor: WebSocketConstructor;
  private readonly defaultRequestTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly reconnectMaxWindowMs: number;
  private readonly reconnectJitterRatio: number;
  private readonly random: () => number;
  private readonly now: () => number;

  private _state: SignalingConnectionState = 'disconnected';
  private socket: WebSocketLike | null = null;
  private connectPromise: Promise<void> | null = null;
  private resolveConnect: (() => void) | null = null;
  private rejectConnect: ((err: unknown) => void) | null = null;

  private reqCounter = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<SignalingEventHandler>();
  private readonly stateListeners = new Set<SignalingStateHandler>();

  private manuallyClosed = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private reconnectStartedAt: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private messagesHeard = 0;

  constructor(options: WebSocketSignalingTransportOptions) {
    this.url = normalizeSignalingUrl(options.url, options.path);
    this.protocols = options.protocols;
    const ctor = options.WebSocket ?? (globalThis.WebSocket as unknown as WebSocketConstructor | undefined);
    if (!ctor) {
      throw new Error(
        'No WebSocket implementation found. Pass `WebSocket` in WebSocketSignalingTransportOptions.',
      );
    }
    this.wsCtor = ctor;
    this.defaultRequestTimeoutMs = options.defaultRequestTimeoutMs ?? 10_000;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 8_000;
    this.reconnectMaxWindowMs = options.reconnectMaxWindowMs ?? 60_000;
    this.reconnectJitterRatio = options.reconnectJitterRatio ?? 0.25;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
  }

  get state(): SignalingConnectionState {
    return this._state;
  }

  private setState(next: SignalingConnectionState, closeInfo?: SignalingCloseInfo): void {
    if (this._state === next) {
      return;
    }
    this._state = next;
    if (typeof globalThis.addEventListener === 'function') {
      if (next === 'connected') {
        globalThis.addEventListener('pagehide', this.onPageHide);
      } else if (next === 'closed' || next === 'disconnected') {
        globalThis.removeEventListener('pagehide', this.onPageHide);
      }
    }
    for (const listener of [...this.stateListeners]) {
      try {
        listener(next, closeInfo);
      } catch {
        // Never allow a state subscriber error to break transport transitions
      }
    }
  }

  /**
   * A page left with the browser's back button may stay in memory with its socket open, so the server
   * would go on counting its person as present. If they come back, the close event wakes with the
   * page and it reconnects as after any drop.
   */
  private readonly onPageHide = (event: Event): void => {
    if ((event as PageTransitionEvent).persisted) this.socket?.close(1000, 'page_hidden');
  };

  connect(): Promise<void> {
    if (this._state === 'connected' && this.socket && this.socket.readyState === WS_OPEN) {
      return Promise.resolve();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.manuallyClosed = false;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.reconnectStartedAt = null;
    this.setState('connecting');

    this.connectPromise = new Promise<void>((resolve, reject) => {
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
      this.openSocket(false);
    });

    return this.connectPromise;
  }

  private openSocket(isReconnect: boolean): void {
    this.detachCurrentSocket(false);

    let ws: WebSocketLike;
    try {
      ws = this.protocols ? new this.wsCtor(this.url, this.protocols) : new this.wsCtor(this.url);
    } catch (err) {
      if (isReconnect) {
        this.scheduleReconnect();
      } else {
        this.failInitialConnect(
          new SignalingError(
            'CONNECTION_FAILED',
            err instanceof Error ? err.message : 'Failed to construct WebSocket',
          ),
        );
      }
      return;
    }

    this.socket = ws;
    if (isReconnect) {
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.dropSilentSocket(ws);
      }, RECONNECT_OPEN_TIMEOUT_MS);
    }

    ws.onopen = () => {
      if (this.socket !== ws || this.manuallyClosed) {
        return;
      }
      this.hasConnectedOnce = true;
      this.reconnectAttempt = 0;
      this.reconnectStartedAt = null;
      this.clearReconnectTimer();
      this.setState('connected');

      const resolve = this.resolveConnect;
      this.connectPromise = null;
      this.resolveConnect = null;
      this.rejectConnect = null;
      resolve?.();
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) {
        return;
      }
      this.handleRawMessage(event.data);
    };

    ws.onerror = () => {
      // Standard WebSocket fires `onclose` after `onerror`; we handle transitions in `onclose`.
    };

    ws.onclose = (event) => {
      if (this.socket !== ws) {
        return;
      }
      this.detachCurrentSocket(false);
      this.rejectAllPending(
        new SignalingError(
          'TRANSPORT_CLOSED',
          `WebSocket closed (code=${event?.code ?? 1006}${event?.reason ? `, reason=${event.reason}` : ''})`,
        ),
      );

      if (this.manuallyClosed) {
        this.setState('closed');
        return;
      }

      // Treat application-level terminal close codes (kicked, room closed, lobby rejected, replaced, auth timeout) as terminal
      const code = event?.code ?? 1006;
      if (code >= 4000 && code <= 4099) {
        this.setState('closed', { code, ...(event?.reason ? { reason: event.reason } : {}) });
        return;
      }

      if (!this.hasConnectedOnce && !isReconnect) {
        this.failInitialConnect(
          new SignalingError(
            'CONNECTION_FAILED',
            `WebSocket closed before opening (code=${event?.code ?? 1006})`,
          ),
        );
        return;
      }

      if (this.autoReconnect) {
        this.scheduleReconnect();
      } else {
        this.setState('disconnected');
      }
    };
  }

  /** The network stopped without closing the socket, which may stay "open" for minutes. */
  private dropSilentSocket(ws: WebSocketLike | null): void {
    if (!ws || this.socket !== ws || this.manuallyClosed || !this.autoReconnect) return;
    this.detachCurrentSocket(true, 1000, 'silent');
    this.rejectAllPending(new SignalingError('TRANSPORT_CLOSED', 'The connection went silent'));
    this.scheduleReconnect();
  }

  private failInitialConnect(err: Error): void {
    const reject = this.rejectConnect;
    this.connectPromise = null;
    this.resolveConnect = null;
    this.rejectConnect = null;
    this.setState('disconnected');
    reject?.(err);
  }

  private scheduleReconnect(): void {
    if (this.manuallyClosed) {
      return;
    }
    const currentNow = this.now();
    if (this.reconnectStartedAt === null) {
      this.reconnectStartedAt = currentNow;
      this.reconnectAttempt = 0;
    }

    const elapsed = currentNow - this.reconnectStartedAt;
    if (elapsed >= this.reconnectMaxWindowMs) {
      this.clearReconnectTimer();
      this.reconnectStartedAt = null;
      this.reconnectAttempt = 0;
      this.setState('disconnected');
      return;
    }

    const delayMs = computeReconnectDelayMs({
      attempt: this.reconnectAttempt,
      baseDelayMs: this.reconnectBaseDelayMs,
      maxDelayMs: this.reconnectMaxDelayMs,
      jitterRatio: this.reconnectJitterRatio,
      random: this.random,
    });
    this.reconnectAttempt += 1;

    this.setState('reconnecting');
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manuallyClosed) {
        return;
      }
      if (
        this.reconnectStartedAt !== null &&
        this.now() - this.reconnectStartedAt >= this.reconnectMaxWindowMs
      ) {
        this.reconnectStartedAt = null;
        this.reconnectAttempt = 0;
        this.setState('disconnected');
        return;
      }
      this.openSocket(true);
    }, delayMs);
  }

  private handleRawMessage(raw: unknown): void {
    this.messagesHeard += 1;
    const text = decodeMessageData(raw);
    if (!text) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      return;
    }

    const frameType = (parsed as Record<string, unknown>).type;

    if (frameType === 'res') {
      const result = WireResponseFrameSchema.safeParse(parsed);
      if (!result.success) {
        return;
      }
      const res = result.data;
      const entry = this.pending.get(res.id);
      if (!entry) {
        return;
      }
      clearTimeout(entry.timer);
      this.pending.delete(res.id);

      if (res.ok) {
        entry.resolve(res.data);
      } else {
        const err = res.error;
        entry.reject(
          new MeetProtocolError(
            err?.code ?? 'INTERNAL_ERROR',
            err?.message ?? `Request "${entry.action}" failed`,
            err?.details,
          ),
        );
      }
      return;
    }

    if (frameType === 'evt') {
      const result = WireEventFrameSchema.safeParse(parsed);
      if (!result.success) {
        return;
      }
      const { event, data } = result.data;
      for (const listener of [...this.eventListeners]) {
        try {
          listener(event, data);
        } catch {
          // Isolate event handler errors from signaling loop
        }
      }
    }
  }

  request<T = unknown>(action: ClientAction, data: unknown = {}, timeoutMs?: number): Promise<T> {
    if (!this.socket || this._state !== 'connected' || this.socket.readyState !== WS_OPEN) {
      return Promise.reject(
        new SignalingError('TRANSPORT_CLOSED', `Cannot send "${action}" while transport is ${this._state}`),
      );
    }

    const id = `req_${++this.reqCounter}_${Math.random().toString(36).slice(2, 8)}`;
    const frame: WireRequestFrame = {
      type: 'req',
      id,
      action,
      data,
    };

    const effectiveTimeout = timeoutMs ?? this.defaultRequestTimeoutMs;
    const { socket, messagesHeard } = this;
    // The server answers in order, so a slow request before this one also delays its answer
    const provesSilence = action === 'session.heartbeat' && this.pending.size === 0;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new SignalingError(
            'REQUEST_TIMEOUT',
            `Signaling request "${action}" timed out after ${effectiveTimeout}ms`,
          ),
        );
        if (provesSilence && this.messagesHeard === messagesHeard) this.dropSilentSocket(socket);
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        action,
      });

      try {
        this.socket!.send(JSON.stringify(frame));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new SignalingError(
            'TRANSPORT_CLOSED',
            err instanceof Error ? err.message : `Failed to send "${action}"`,
          ),
        );
      }
    });
  }

  onEvent(handler: SignalingEventHandler): () => void {
    this.eventListeners.add(handler);
    return () => {
      this.eventListeners.delete(handler);
    };
  }

  onStateChange(handler: SignalingStateHandler): () => void {
    this.stateListeners.add(handler);
    return () => {
      this.stateListeners.delete(handler);
    };
  }

  close(code = 1000, reason = 'client_close'): void {
    this.manuallyClosed = true;
    this.hasConnectedOnce = false;
    this.clearReconnectTimer();
    this.reconnectStartedAt = null;
    this.reconnectAttempt = 0;

    if (this.rejectConnect) {
      const reject = this.rejectConnect;
      this.connectPromise = null;
      this.resolveConnect = null;
      this.rejectConnect = null;
      reject(new SignalingError('TRANSPORT_CLOSED', 'Transport closed while connecting'));
    }

    this.rejectAllPending(new SignalingError('TRANSPORT_CLOSED', 'Transport closed by client'));
    this.detachCurrentSocket(true, code, reason);
    this.setState('closed');
  }

  /**
   * Releases all event and state listeners in addition to closing the socket.
   * Ensures zero leaked listeners across sequential meeting sessions.
   */
  dispose(): void {
    this.close();
    this.eventListeners.clear();
    this.stateListeners.clear();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private detachCurrentSocket(closeSocket: boolean, code?: number, reason?: string): void {
    const ws = this.socket;
    this.socket = null;
    if (!ws) {
      return;
    }
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    if (closeSocket) {
      try {
        ws.close(code, reason);
      } catch {
        // Ignore close errors on already-closed sockets
      }
    }
  }
}
