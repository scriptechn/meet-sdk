import { z } from 'zod';

export const MeetErrorCodeSchema = z.enum([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'INVALID_PAYLOAD',
  'UNKNOWN_ACTION',
  'ROOM_NOT_FOUND',
  'ROOM_LOCKED',
  'ROOM_FULL',
  'ROOM_CLOSED',
  'PEER_NOT_FOUND',
  'PEER_AWAY',
  'TRANSPORT_NOT_FOUND',
  'PRODUCER_NOT_FOUND',
  'CONSUMER_NOT_FOUND',
  'MEDIA_WORKER_UNAVAILABLE',
  'MEDIA_WORKER_TIMEOUT',
  'MEDIA_WORKER_ERROR',
  'STORAGE_NOT_CONFIGURED',
  'FILE_POLICY_VIOLATION',
  'FILE_NOT_VERIFIED',
  'FILE_NOT_FOUND',
  'ENCRYPTION_REQUIRED',
  'DECRYPTION_FAILED',
  'RECORDING_NOT_CONFIGURED',
  'RECORDING_ALREADY_ACTIVE',
  'RECORDING_NOT_ACTIVE',
  'RECORDING_CONSENT_DENIED',
  'RECORDING_AUTOMATIC',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
]);

export type MeetErrorCode = z.infer<typeof MeetErrorCodeSchema>;

export class MeetProtocolError extends Error {
  readonly code: MeetErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: MeetErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? code);
    this.name = 'MeetProtocolError';
    this.code = code;
    this.details = details;
  }

  toWire(): { code: MeetErrorCode; message: string; details?: Record<string, unknown> } {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}
