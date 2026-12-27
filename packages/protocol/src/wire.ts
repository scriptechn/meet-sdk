import { z } from 'zod';
import { ClientActionSchema, PermissionSchema } from './permissions.js';
import { MeetErrorCodeSchema } from './errors.js';
import { AttachmentDescriptorSchema } from './storage.js';
import { EncryptedEnvelopeSchema } from './crypto.js';
import { RecordingConsentStateSchema, RecordingStatusSchema } from './egress.js';

export const RoomIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, 'roomId may only contain letters, digits, ., _, and -');

export const MediaSourceSchema = z.enum(['mic', 'webcam', 'screen', 'screen-audio']);
export type MediaSource = z.infer<typeof MediaSourceSchema>;

export const MediaKindSchema = z.enum(['audio', 'video']);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export const IceServerSchema = z.object({
  urls: z.union([z.string(), z.array(z.string())]),
  username: z.string().optional(),
  credential: z.string().optional(),
});
export type IceServer = z.infer<typeof IceServerSchema>;

export const ParticipantSnapshotSchema = z.object({
  peerId: z.string(),
  participantId: z.string(),
  displayName: z.string(),
  role: z.string().optional(),
  avatarUrl: z.string().optional(),
  permissions: z.array(PermissionSchema),
  joinedAt: z.number().int(),
  /** Non-sensitive host display metadata safe to broadcast to all room participants. Never put PHI/MRNs here. */
  publicMetadata: z.record(z.unknown()).optional(),
  /** Set on a waiting-room entry whose connection dropped: they may come back, but can't be let in now. */
  away: z.boolean().optional(),
});
export type ParticipantSnapshot = z.infer<typeof ParticipantSnapshotSchema>;

export const ProducerSummarySchema = z.object({
  producerId: z.string(),
  peerId: z.string(),
  kind: MediaKindSchema,
  source: MediaSourceSchema,
  paused: z.boolean(),
});
export type ProducerSummary = z.infer<typeof ProducerSummarySchema>;

export const ChatReplyPreviewSchema = z.object({
  messageId: z.string().min(1).max(128),
  senderDisplayName: z.string().min(1).max(128),
  textPreview: z.string().max(240).optional(),
  attachmentCount: z.number().int().min(0).max(20).optional(),
  /** File name, when the quoted message has exactly one attachment. */
  attachmentName: z.string().min(1).max(255).optional(),
});
export type ChatReplyPreview = z.infer<typeof ChatReplyPreviewSchema>;

export const ChatMessageSchema = z.object({
  messageId: z.string(),
  roomId: z.string(),
  senderPeerId: z.string(),
  senderParticipantId: z.string(),
  senderDisplayName: z.string(),
  text: z.string().max(10_000).optional(),
  attachments: z.array(AttachmentDescriptorSchema).max(10).default([]),
  replyTo: ChatReplyPreviewSchema.optional(),
  createdAt: z.number().int(),
  clientMessageId: z.string().max(128).optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const WireRequestFrameSchema = z.object({
  type: z.literal('req'),
  id: z.string().min(1).max(128),
  action: ClientActionSchema,
  data: z.unknown().default({}),
});
export type WireRequestFrame = z.infer<typeof WireRequestFrameSchema>;

export const WireResponseFrameSchema = z.object({
  type: z.literal('res'),
  id: z.string(),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z
    .object({
      code: MeetErrorCodeSchema,
      message: z.string(),
      details: z.record(z.unknown()).optional(),
    })
    .optional(),
});
export type WireResponseFrame = z.infer<typeof WireResponseFrameSchema>;

export const ServerEventNameSchema = z.enum([
  'room.state',
  'peer.joined',
  'peer.left',
  'peer.updated',
  'lobby.peerWaiting',
  'lobby.peerAdmitted',
  'lobby.peerRejected',
  'lobby.peerLeft',
  'room.lockChanged',
  'room.closed',
  'media.newProducer',
  'media.producerClosed',
  'media.producerPaused',
  'media.producerResumed',
  'media.producerScore',
  'media.consumerClosed',
  'media.consumerPaused',
  'media.consumerResumed',
  'media.consumerLayersChanged',
  'media.consumerScore',
  'media.activeSpeaker',
  'media.workerFailover',
  'moderator.muted',
  'moderator.videoStopped',
  'moderator.kicked',
  'chat.message',
  'chat.typing',
  'plugin.message',
  'recording.consentRequired',
  'recording.statusChanged',
  'transcription.ready',
]);
export type ServerEventName = z.infer<typeof ServerEventNameSchema>;

export const WireEventFrameSchema = z.object({
  type: z.literal('evt'),
  event: ServerEventNameSchema,
  data: z.unknown(),
});
export type WireEventFrame = z.infer<typeof WireEventFrameSchema>;

// --- Request Payload Schemas ---

export const SessionJoinPayloadSchema = z.object({
  roomId: RoomIdSchema,
  token: z.string().min(1).max(4096),
  resumeSessionId: z.string().max(128).optional(),
  clientPublicKey: z.string().max(256).optional(), // ECDH P-256 raw base64url for envelope crypto
});

export const SessionResumePayloadSchema = z.object({
  roomId: RoomIdSchema,
  sessionId: z.string().min(1).max(128),
  token: z.string().min(1).max(4096),
  clientPublicKey: z.string().max(256).optional(),
});

export const CreateTransportPayloadSchema = z.object({
  direction: z.enum(['send', 'recv']),
  forceTcp: z.boolean().optional(),
});

export const ConnectTransportPayloadSchema = z.object({
  transportId: z.string().min(1),
  dtlsParameters: z.record(z.unknown()),
});

export const RestartIcePayloadSchema = z.object({
  transportId: z.string().min(1),
});

export const ProducePayloadSchema = z
  .object({
    transportId: z.string().min(1),
    kind: MediaKindSchema,
    source: MediaSourceSchema,
    rtpParameters: z.record(z.unknown()),
    appData: z.record(z.unknown()).optional(),
  })
  .refine(
    (val) =>
      (val.source === 'mic' || val.source === 'screen-audio')
        ? val.kind === 'audio'
        : val.kind === 'video',
    { message: 'Media kind must match source (mic/screen-audio -> audio, webcam/screen -> video)' },
  );

export const ProducerIdPayloadSchema = z.object({
  producerId: z.string().min(1),
});

export const SetRtpCapabilitiesPayloadSchema = z.object({
  rtpCapabilities: z.record(z.unknown()),
});

export const ConsumePayloadSchema = z.object({
  producerId: z.string().min(1),
  transportId: z.string().min(1),
  rtpCapabilities: z.record(z.unknown()),
});

export const ConsumerIdPayloadSchema = z.object({
  consumerId: z.string().min(1),
});

export const SetConsumerPreferredLayersPayloadSchema = z.object({
  consumerId: z.string().min(1),
  spatialLayer: z.number().int().min(0).max(4),
  temporalLayer: z.number().int().min(0).max(4).optional(),
});

export const SetConsumerPriorityPayloadSchema = z.object({
  consumerId: z.string().min(1),
  priority: z.number().int().min(1).max(255),
});

export const AudioOnlyReasonSchema = z.enum(['network', 'user']);
/** `network`: the SDK switched by itself; `user`: the person or the host app asked for it. */
export type AudioOnlyReason = z.infer<typeof AudioOnlyReasonSchema>;

export const SetAudioOnlyPayloadSchema = z.object({
  audioOnly: z.boolean(),
  reason: AudioOnlyReasonSchema,
});
export type SetAudioOnlyPayload = z.infer<typeof SetAudioOnlyPayloadSchema>;

export const GetProducerLossPayloadSchema = z.object({
  producerIds: z.array(z.string().min(1).max(128)).min(1).max(32),
});

/** Percent of each producer's packets that don't reach the media server. Unknown ones are left out. */
export interface ProducerLossResult {
  readonly loss: Readonly<Record<string, number>>;
}

export const ChatKeyExchangePayloadSchema = z.object({
  clientPublicKey: z.string().min(1).max(256),
});

export const ChatRequestUploadPayloadSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  size: z.number().int().positive(),
  sha256: z.string().length(64).optional(),
});

export const ChatPlaintextPayloadSchema = z.object({
  text: z.string().max(10_000).optional(),
  attachmentIds: z.array(z.string().min(1).max(128)).max(10).optional(),
  clientMessageId: z.string().max(128).optional(),
  replyTo: ChatReplyPreviewSchema.optional(),
});
export type ChatPlaintextPayload = z.infer<typeof ChatPlaintextPayloadSchema>;

export const ChatSendPayloadSchema = z.object({
  text: z.string().max(10_000).optional(),
  attachmentIds: z.array(z.string().min(1).max(128)).max(10).optional(),
  clientMessageId: z.string().max(128).optional(),
  replyTo: ChatReplyPreviewSchema.optional(),
  envelope: EncryptedEnvelopeSchema.optional(),
});

export const ChatTypingPayloadSchema = z.object({
  isTyping: z.boolean(),
});
export type ChatTypingPayload = z.infer<typeof ChatTypingPayloadSchema>;

export const ChatGetHistoryPayloadSchema = z.object({
  limit: z.number().int().min(1).max(200).default(100),
  before: z.number().int().optional(),
});

export const ChatRequestDownloadPayloadSchema = z.object({
  fileId: z.string().min(1).max(128),
});

export const PluginSendPayloadSchema = z.object({
  pluginId: z.string().min(1).max(128),
  topic: z.string().min(1).max(128),
  targetPeerId: z.string().min(1).max(128).optional(),
  payload: z.unknown().optional(),
  envelope: EncryptedEnvelopeSchema.optional(),
});

export const RecordingStartPayloadSchema = z.object({
  audioOnly: z.boolean().optional(),
  requireConsent: z.boolean().optional(),
  title: z.string().max(200).optional(),
  metadata: z.record(z.unknown()).optional(),
});

export const RecordingConsentPayloadSchema = z.object({
  recordingId: z.string().min(1),
  decision: z.enum(['accepted', 'declined']),
});

export const TargetPeerPayloadSchema = z.object({
  peerId: z.string().min(1),
});

export const RoomStateSnapshotSchema = z.object({
  roomId: z.string(),
  sessionId: z.string(),
  peerId: z.string(),
  status: z.enum(['joined', 'lobby']),
  locked: z.boolean(),
  me: ParticipantSnapshotSchema,
  participants: z.array(ParticipantSnapshotSchema),
  lobbyPeers: z.array(ParticipantSnapshotSchema),
  producers: z.array(ProducerSummarySchema),
  iceServers: z.array(IceServerSchema),
  recording: z.object({
    status: RecordingStatusSchema,
    recordingId: z.string().optional(),
    consent: RecordingConsentStateSchema.optional(),
    /** The server started it and only the room's end stops it: offer no stop control. */
    automatic: z.boolean().optional(),
  }),
  serverPublicKey: z.string().optional(),
  encryptionKeyId: z.string().optional(),
});
export type RoomStateSnapshot = z.infer<typeof RoomStateSnapshotSchema>;

// --- Canonical Server -> Client Event Payload Schemas (shared by server & client-core) ---

export const PeerJoinedEventSchema = z.object({
  peer: ParticipantSnapshotSchema,
});
export type PeerJoinedEvent = z.infer<typeof PeerJoinedEventSchema>;

export const PeerLeftEventSchema = z.object({
  peerId: z.string(),
  reason: z.string().optional(),
});
export type PeerLeftEvent = z.infer<typeof PeerLeftEventSchema>;

export const LobbyPeerWaitingEventSchema = z.object({
  peer: ParticipantSnapshotSchema,
});
export type LobbyPeerWaitingEvent = z.infer<typeof LobbyPeerWaitingEventSchema>;

export const LobbyPeerLeftEventSchema = z.object({
  peerId: z.string(),
  reason: z.string().optional(),
});
export type LobbyPeerLeftEvent = z.infer<typeof LobbyPeerLeftEventSchema>;

export const LobbyPeerAdmittedEventSchema = z.object({
  peerId: z.string(),
  snapshot: RoomStateSnapshotSchema.optional(),
});
export type LobbyPeerAdmittedEvent = z.infer<typeof LobbyPeerAdmittedEventSchema>;

export const WorkerFailoverEventSchema = z.object({
  oldNodeId: z.string().optional(),
  newNodeId: z.string().optional(),
  newRouterId: z.string().optional(),
  routerRtpCapabilities: z.record(z.unknown()).optional(),
  iceServers: z.array(IceServerSchema).optional(),
  producers: z.array(ProducerSummarySchema).optional(),
  mediaUnavailable: z.boolean().optional(),
});
export type WorkerFailoverEvent = z.infer<typeof WorkerFailoverEventSchema>;

export const ActiveSpeakerEventSchema = z.object({
  peerId: z.string().nullable(),
  volume: z.number().optional(),
  levels: z.record(z.number().min(0).max(1)).optional(),
});
export type ActiveSpeakerEvent = z.infer<typeof ActiveSpeakerEventSchema>;

export const ChatTypingEventSchema = z.object({
  peerId: z.string(),
  participantId: z.string().optional(),
  displayName: z.string(),
  isTyping: z.boolean(),
  timestamp: z.number(),
});
export type ChatTypingEvent = z.infer<typeof ChatTypingEventSchema>;

// --- Media Worker Redis RPC Protocol (Control Plane <-> Media Worker) ---

export const MediaNodeHeartbeatSchema = z.object({
  nodeId: z.string(),
  region: z.string(),
  announcedIp: z.string(),
  status: z.enum(['ready', 'draining']),
  cpuLoad: z.number().min(0).max(1),
  workerCount: z.number().int().positive(),
  activeRouters: z.number().int().nonnegative(),
  activeTransports: z.number().int().nonnegative(),
  updatedAt: z.number().int(),
});
export type MediaNodeHeartbeat = z.infer<typeof MediaNodeHeartbeatSchema>;

export type MediaWorkerRpcAction =
  | 'createRouter'
  | 'closeRouter'
  | 'getRouterRtpCapabilities'
  | 'createWebRtcTransport'
  | 'connectWebRtcTransport'
  | 'restartIce'
  | 'closeTransport'
  | 'produce'
  | 'closeProducer'
  | 'pauseProducer'
  | 'resumeProducer'
  | 'getProducerLoss'
  | 'getConsumerActivity'
  | 'consume'
  | 'closeConsumer'
  | 'pauseConsumer'
  | 'resumeConsumer'
  | 'setConsumerPreferredLayers'
  | 'setConsumerPriority'
  | 'requestConsumerKeyFrame'
  | 'createPlainTransport'
  | 'connectPlainTransport'
  | 'pipeProducerToRouter';

export interface MediaWorkerRpcRequest {
  id: string;
  replyTo: string;
  action: MediaWorkerRpcAction;
  data: Record<string, unknown>;
  sentAt: number;
}

export interface MediaWorkerRpcResponse {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}
