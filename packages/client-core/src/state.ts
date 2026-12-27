import type {
  ChatMessage,
  MediaKind,
  MediaSource,
  MeetErrorCode,
  ParticipantSnapshot,
  RecordingConsentState,
  RecordingStatus,
  RecordingStopReason,
} from '@scriptechn/meet-protocol';
import type { AudioOnlyState } from './audio-only.js';
import type { MediaStreamLike, MediaTrackLike } from './media-adapter.js';
import {
  createInitialNetworkQuality,
  type NetworkQualitySnapshot,
} from './network-adaptation.js';

export type MeetingConnectionState =
  | 'idle'
  | 'prejoin'
  | 'lobby'
  | 'joining'
  | 'connected'
  | 'reconnecting'
  | 'held'
  | 'ended';

export interface RemoteTrackStream {
  readonly consumerId: string;
  readonly producerId: string;
  readonly peerId: string;
  readonly kind: MediaKind;
  readonly source: MediaSource;
  readonly track: MediaTrackLike;
  /** Cached MediaStream created once per consumer — never recreated per render. */
  readonly stream: MediaStreamLike;
  readonly paused: boolean;
  readonly producerPaused: boolean;
  readonly currentLayers?: {
    readonly spatialLayer: number;
    readonly temporalLayer?: number;
  };
}

export interface PeerRemoteStreams {
  readonly peerId: string;
  readonly audio?: RemoteTrackStream;
  readonly video?: RemoteTrackStream;
  readonly screen?: RemoteTrackStream;
  readonly screenAudio?: RemoteTrackStream;
}

export interface LocalTracksState {
  readonly mic: MediaTrackLike | null;
  readonly webcam: MediaTrackLike | null;
  readonly screen: MediaTrackLike | null;
  readonly screenAudio: MediaTrackLike | null;
}

export interface LocalStreamsState {
  readonly webcam: MediaStreamLike | null;
  readonly screen: MediaStreamLike | null;
}

export interface ConsumerScore {
  readonly consumerId: string;
  readonly peerId?: string;
  readonly score: number;
  readonly producerScore?: number;
  readonly producerScores?: readonly number[];
}

export interface MeetingRecordingState {
  readonly status: RecordingStatus;
  readonly recordingId?: string;
  readonly consent?: RecordingConsentState;
  readonly stopReason?: RecordingStopReason;
  readonly failReason?: string;
  /** The server records this room and only its end stops it: offer no stop control. */
  readonly automatic?: boolean;
}

export type UploadStatus = 'pending' | 'uploading' | 'uploaded' | 'cancelled' | 'failed';

export interface FileUploadEntry {
  readonly uploadId: string;
  readonly fileId?: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly size: number;
  /** Upload progress from 0 to 1. */
  readonly progress: number;
  readonly loadedBytes: number;
  readonly status: UploadStatus;
  /** Developer-facing English. For the person, use `failure` with your own words. */
  readonly error?: string;
  /** What was thrown, e.g. an `UploadRejectedError` with the upload route's answer. */
  readonly failure?: unknown;
  readonly cancel: () => void;
}

export interface TypingPeerEntry {
  readonly peerId: string;
  readonly displayName: string;
  readonly updatedAt: number;
}

export interface MeetingErrorState {
  readonly code: MeetErrorCode | string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export interface MeetClientState {
  readonly roomId: string | null;
  readonly sessionId: string | null;
  readonly connectionState: MeetingConnectionState;
  readonly locked: boolean;
  readonly me: ParticipantSnapshot | null;
  readonly participants: Readonly<Record<string, ParticipantSnapshot>>;
  readonly lobbyPeers: Readonly<Record<string, ParticipantSnapshot>>;
  /** Cached remote track streams keyed by consumerId. */
  readonly remoteStreams: Readonly<Record<string, RemoteTrackStream>>;
  /** Cached peer-grouped remote streams keyed by peerId. */
  readonly remoteStreamsByPeer: Readonly<Record<string, PeerRemoteStreams>>;
  readonly localTracks: LocalTracksState;
  readonly localStreams: LocalStreamsState;
  readonly micMuted: boolean;
  readonly camOff: boolean;
  readonly screenSharing: boolean;
  readonly noiseSuppressionEnabled: boolean;
  readonly activeSpeakerPeerId: string | null;
  readonly audioLevels: Readonly<Record<string, number>>;
  readonly consumerScores: Readonly<Record<string, ConsumerScore>>;
  readonly networkQuality: NetworkQualitySnapshot;
  readonly audioOnly: AudioOnlyState;
  readonly recording: MeetingRecordingState;
  readonly messages: readonly ChatMessage[];
  readonly typingPeers: Readonly<Record<string, TypingPeerEntry>>;
  readonly uploads: Readonly<Record<string, FileUploadEntry>>;
  readonly error: MeetingErrorState | null;
  readonly encryptionActive: boolean;
  readonly endedReason: string | null;
}

export const ALLOWED_CONNECTION_TRANSITIONS: Readonly<
  Record<MeetingConnectionState, readonly MeetingConnectionState[]>
> = {
  idle: ['prejoin', 'joining', 'ended'],
  prejoin: ['idle', 'joining', 'ended'],
  joining: ['lobby', 'connected', 'reconnecting', 'ended', 'idle'],
  lobby: ['connected', 'reconnecting', 'ended'],
  connected: ['reconnecting', 'held', 'ended', 'lobby'],
  reconnecting: ['connected', 'lobby', 'held', 'ended'],
  held: ['connected', 'reconnecting', 'ended'],
  ended: ['idle', 'prejoin', 'joining'],
};

export function createInitialMeetState(): MeetClientState {
  return {
    roomId: null,
    sessionId: null,
    connectionState: 'idle',
    locked: false,
    me: null,
    participants: {},
    lobbyPeers: {},
    remoteStreams: {},
    remoteStreamsByPeer: {},
    localTracks: {
      mic: null,
      webcam: null,
      screen: null,
      screenAudio: null,
    },
    localStreams: {
      webcam: null,
      screen: null,
    },
    micMuted: true,
    camOff: true,
    screenSharing: false,
    noiseSuppressionEnabled: false,
    activeSpeakerPeerId: null,
    audioLevels: {},
    consumerScores: {},
    networkQuality: createInitialNetworkQuality(),
    audioOnly: { active: false, reason: null },
    recording: {
      status: 'idle',
    },
    messages: [],
    typingPeers: {},
    uploads: {},
    error: null,
    encryptionActive: false,
    endedReason: null,
  };
}

/**
 * Rebuilds `remoteStreamsByPeer` incrementally, preserving referential identity
 * for peers whose tracks did not change.
 */
export function syncPeerRemoteStreams(
  prevByPeer: Readonly<Record<string, PeerRemoteStreams>>,
  remoteStreams: Readonly<Record<string, RemoteTrackStream>>,
): Readonly<Record<string, PeerRemoteStreams>> {
  const grouped = new Map<
    string,
    {
      audio?: RemoteTrackStream;
      video?: RemoteTrackStream;
      screen?: RemoteTrackStream;
      screenAudio?: RemoteTrackStream;
    }
  >();

  for (const entry of Object.values(remoteStreams)) {
    let bucket = grouped.get(entry.peerId);
    if (!bucket) {
      bucket = {};
      grouped.set(entry.peerId, bucket);
    }
    if (entry.source === 'mic') {
      bucket.audio = entry;
    } else if (entry.source === 'webcam') {
      bucket.video = entry;
    } else if (entry.source === 'screen') {
      bucket.screen = entry;
    } else if (entry.source === 'screen-audio') {
      bucket.screenAudio = entry;
    } else if (entry.kind === 'audio') {
      bucket.audio = entry;
    } else {
      bucket.video = entry;
    }
  }

  let changed = Object.keys(prevByPeer).length !== grouped.size;
  const next: Record<string, PeerRemoteStreams> = {};

  for (const [peerId, bucket] of grouped) {
    const existing = prevByPeer[peerId];
    if (
      existing &&
      existing.audio === bucket.audio &&
      existing.video === bucket.video &&
      existing.screen === bucket.screen &&
      existing.screenAudio === bucket.screenAudio
    ) {
      next[peerId] = existing;
    } else {
      changed = true;
      next[peerId] = {
        peerId,
        ...(bucket.audio ? { audio: bucket.audio } : {}),
        ...(bucket.video ? { video: bucket.video } : {}),
        ...(bucket.screen ? { screen: bucket.screen } : {}),
        ...(bucket.screenAudio ? { screenAudio: bucket.screenAudio } : {}),
      };
    }
  }

  return changed ? next : prevByPeer;
}

export type StateListener = () => void;

/**
 * Observable immutable state store compatible with React's `useSyncExternalStore`.
 */
export class MeetStateStore {
  private snapshot: MeetClientState;
  private readonly listeners = new Set<StateListener>();

  constructor(initialState?: MeetClientState) {
    this.snapshot = initialState ?? createInitialMeetState();
  }

  readonly getSnapshot = (): MeetClientState => this.snapshot;

  readonly subscribe = (listener: StateListener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  setState(
    updater: Partial<MeetClientState> | ((prev: MeetClientState) => MeetClientState),
  ): MeetClientState {
    const prev = this.snapshot;

    if (typeof updater === 'function') {
      const next = updater(prev);
      if (next === prev || Object.is(prev, next)) {
        return prev;
      }
      this.snapshot = next;
    } else {
      // Check shallow key identity BEFORE allocating a new snapshot object
      let mutated = false;
      for (const key in updater) {
        if (
          Object.prototype.hasOwnProperty.call(updater, key) &&
          !Object.is(
            prev[key as keyof MeetClientState],
            updater[key as keyof MeetClientState],
          )
        ) {
          mutated = true;
          break;
        }
      }
      if (!mutated) {
        return prev;
      }
      this.snapshot = { ...prev, ...updater } as MeetClientState;
    }

    const listenerCount = this.listeners.size;
    if (listenerCount === 0) {
      return this.snapshot;
    }
    if (listenerCount === 1) {
      const only = this.listeners.values().next().value;
      try {
        only?.();
      } catch {
        // Never allow a UI subscriber error to break client state updates
      }
      return this.snapshot;
    }
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Never allow a UI subscriber error to break client state updates
      }
    }
    return this.snapshot;
  }

  reset(): void {
    this.setState(() => createInitialMeetState());
  }

  clearListeners(): void {
    this.listeners.clear();
  }
}
