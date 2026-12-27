/** Codes for failures inside the client itself, next to the server's `MeetErrorCode`. */
export type MeetClientErrorCode =
  | 'CLIENT_DESTROYED'
  | 'NOT_JOINED'
  | 'MEDIA_UNAVAILABLE'
  | 'SCREEN_SHARE_UNSUPPORTED'
  | 'UPLOAD_FAILED'
  | 'INVALID_DOWNLOAD_URL'
  | 'ENCRYPTION_KEY_MISSING'
  | 'INVALID_RESPONSE';

export class MeetClientError extends Error {
  readonly code: MeetClientErrorCode;

  constructor(code: MeetClientErrorCode, message: string) {
    super(message);
    this.name = 'MeetClientError';
    this.code = code;
  }
}

/**
 * The storage or the host's upload route answered a file upload with an error. `status` and `body`
 * are its answer as sent; `data` is the body parsed as JSON, when it is JSON.
 */
export class UploadRejectedError extends Error {
  readonly code = 'UPLOAD_REJECTED';
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`File upload refused with HTTP ${status}`);
    this.name = 'UploadRejectedError';
    this.status = status;
    this.body = body;
  }

  get data(): unknown {
    try {
      return JSON.parse(this.body) as unknown;
    } catch {
      return undefined;
    }
  }
}

const SDK_ERROR_NAMES: ReadonlySet<string> = new Set([
  'MeetProtocolError',
  'SignalingError',
  'MeetClientError',
  'UploadRejectedError',
  'UploadCancelledError',
  'MediaCaptureTimeoutError',
]);

/** Errors of the browser, the phone or mediasoup that surfaced through a client method. */
const surfacedErrors = new WeakSet<object>();

/** Marks what an SDK operation throws, so an error of the host's own can be told apart. */
export async function asSdkOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    if (typeof err === 'object' && err !== null) surfacedErrors.add(err);
    throw err;
  }
}

/** The words came from the host's server (`authorizeJoin` denied with a reason), not the SDK. */
export function isHostWorded(error: { readonly details?: Record<string, unknown> }): boolean {
  return error.details?.fromHost === true;
}

/**
 * True for a failure of the SDK's own (its server, its client, or the browser or phone underneath).
 * Its `message` is English meant for developers: show your own text, chosen by `code` if you like.
 * False for errors the host app throws, whose message is the host's.
 */
export function isMeetSdkError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { name, code, details } = err as {
    name?: unknown;
    code?: unknown;
    details?: Record<string, unknown>;
  };
  if (isHostWorded({ details })) return false;
  if (surfacedErrors.has(err)) return true;
  return typeof code === 'string' && typeof name === 'string' && SDK_ERROR_NAMES.has(name);
}
