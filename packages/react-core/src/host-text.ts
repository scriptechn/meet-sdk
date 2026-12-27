import {
  UploadRejectedError,
  isHostWorded,
  isMeetSdkError,
  type MeetingErrorState,
} from '@scriptechn/meet-client-core';
import { PluginGuardRejectedError } from './plugins.js';

/** How the host app writes what the SDK's screens show, in its own language and digits. */
export interface MeetFormatters {
  /** Time of a chat message, from its timestamp in milliseconds. */
  readonly time?: (timestamp: number) => string;
  /** Size of a chat file, from its size in bytes. */
  readonly fileSize?: (bytes: number) => string;
  /**
   * Why a chat file was refused, from the upload route's answer: `status`, `body`, and `data` when
   * the body is JSON. Return `undefined` to show the general upload label.
   */
  readonly uploadError?: (error: UploadRejectedError) => string | undefined;
}

/**
 * Text for something that failed. An error the host app threw keeps its message; a failure of the
 * SDK's own shows `label`, because its message is English meant for developers.
 */
export function describeFailure(err: unknown, label: string): string {
  if (err instanceof PluginGuardRejectedError) return err.reason;
  if (isMeetSdkError(err)) return label;
  return err instanceof Error && err.message ? err.message : label;
}

/**
 * `describeFailure` for a file upload, with the host's words for a file its upload route refused,
 * and `refusedLabel` for one the meeting server's upload policy refused: trying again won't help.
 */
export function describeUploadFailure(
  err: unknown,
  label: string,
  refusedLabel: string,
  formatters: MeetFormatters,
): string {
  if (err instanceof UploadRejectedError) return formatters.uploadError?.(err) || label;
  const refused = isMeetSdkError(err) && (err as { code?: unknown }).code === 'FILE_POLICY_VIOLATION';
  return describeFailure(err, refused ? refusedLabel : label);
}

/** Text for `useMeeting().error`: the host server's own words, or `label` for the SDK's. */
export function describeMeetingError(error: MeetingErrorState, label: string): string {
  return isHostWorded(error) && error.message ? error.message : label;
}
