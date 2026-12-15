import type { SttProvider, SttTrackInput } from '@scriptechn/meet-protocol';

export interface OpenAIWhisperSttConfig {
  /**
   * Optional API key sent as `Authorization: Bearer <apiKey>` (or Azure `api-key`
   * when `useAzureApiKeyHeader: true`). Omit or leave empty for unauthenticated
   * self-hosted Whisper servers (e.g. `faster-whisper-server` / `speaches`). NEVER logged.
   */
  apiKey?: string;
  /** Model name (defaults to 'whisper-1'; supports 'Systran/faster-whisper-tiny', 'gpt-4o-transcribe', etc.) */
  model?: string;
  /**
   * Base URL for OpenAI-compatible transcription API.
   * Defaults to 'https://api.openai.com/v1'.
   * Supports self-hosted Whisper servers (e.g. 'http://whisper:8000/v1' or 'http://whisper:8000')
   * and Azure OpenAI (e.g. 'https://{resource}.openai.azure.com/openai/deployments/{deployment}').
   */
  baseUrl?: string;
  /** Explicit path override (defaults to '/audio/transcriptions' when baseUrl ends in '/v1' or Azure deployment, else '/v1/audio/transcriptions') */
  path?: string;
  /** Optional query string (e.g. Azure 'api-version=2024-06-01') */
  apiVersion?: string;
  /** Send `api-key` header instead of `Authorization: Bearer` (for Azure OpenAI) */
  useAzureApiKeyHeader?: boolean;
  /** Optional transcription prompt hint */
  prompt?: string;
  /** Optional extra headers */
  headers?: Record<string, string>;
  /** Request timeout in ms (default 120_000) */
  timeoutMs?: number;
  /** Optional custom fetch implementation (useful for tests/proxies) */
  fetchImpl?: typeof fetch;
}

interface WhisperVerboseSegment {
  start?: number;
  end?: number;
  text?: string;
  avg_logprob?: number;
}

interface WhisperVerboseResponse {
  text?: string;
  language?: string;
  duration?: number;
  segments?: WhisperVerboseSegment[];
}

function normalizeAudioFormat(mimeType: string): { ext: string; normalizedMime: string } {
  const lower = (mimeType || '').toLowerCase().trim();
  if (lower.includes('webm')) {
    return { ext: 'webm', normalizedMime: 'audio/webm' };
  }
  if (lower.includes('ogg')) {
    return { ext: 'ogg', normalizedMime: 'audio/ogg' };
  }
  if (lower.includes('opus')) {
    return { ext: 'opus', normalizedMime: 'audio/opus' };
  }
  if (lower.includes('wav')) {
    return { ext: 'wav', normalizedMime: 'audio/wav' };
  }
  if (lower.includes('mpeg') || lower.includes('mp3')) {
    return { ext: 'mp3', normalizedMime: 'audio/mpeg' };
  }
  if (lower.includes('mp4') || lower.includes('m4a')) {
    return { ext: 'm4a', normalizedMime: 'audio/mp4' };
  }
  return { ext: 'webm', normalizedMime: 'audio/webm' };
}

function resolveTranscriptionsEndpoint(config: OpenAIWhisperSttConfig): string {
  const base = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const defaultPath =
    base.endsWith('/v1') || base.includes('/openai/deployments/')
      ? '/audio/transcriptions'
      : '/v1/audio/transcriptions';
  const rawPath = config.path ?? defaultPath;
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const url = new URL(`${base}${path}`);
  if (config.apiVersion) {
    url.searchParams.set('api-version', config.apiVersion);
  }
  return url.toString();
}

function logprobToConfidence(avgLogprob?: number): number | undefined {
  if (typeof avgLogprob !== 'number' || !Number.isFinite(avgLogprob)) return undefined;
  return Math.min(1, Math.max(0, Number(Math.exp(avgLogprob).toFixed(4))));
}

/**
 * OpenAI-compatible Whisper (`/v1/audio/transcriptions`) `SttProvider`.
 * Works with OpenAI Cloud (`whisper-1`, `gpt-4o-transcribe`), Azure OpenAI,
 * and self-hosted OpenAI-compatible Whisper servers (`faster-whisper-server` / `speaches`)
 * via custom `baseUrl` and optional `apiKey`.
 */
export class OpenAIWhisperSttProvider implements SttProvider {
  readonly name = 'openai-whisper';

  private readonly apiKey: string;
  private readonly model: string;
  private readonly endpointUrl: string;
  private readonly useAzureApiKeyHeader: boolean;
  private readonly prompt?: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: OpenAIWhisperSttConfig = {}) {
    this.apiKey = config.apiKey?.trim() ?? '';
    this.model = config.model?.trim() || 'whisper-1';
    this.useAzureApiKeyHeader = Boolean(config.useAzureApiKeyHeader);
    this.prompt = config.prompt;
    this.extraHeaders = { ...(config.headers ?? {}) };
    this.timeoutMs = config.timeoutMs ?? 120_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.endpointUrl = resolveTranscriptionsEndpoint(config);
  }

  async transcribeTrack(input: SttTrackInput): Promise<
    Array<{
      startMs: number;
      endMs: number;
      text: string;
      confidence?: number;
      language?: string;
    }>
  > {
    const { ext, normalizedMime } = normalizeAudioFormat(input.mimeType);
    const safePeer = input.peerId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'track';
    const bytesCopy = new Uint8Array(input.audioBytes.byteLength);
    bytesCopy.set(input.audioBytes);
    const blob = new Blob([bytesCopy], { type: normalizedMime });

    const form = new FormData();
    form.append('file', blob, `${safePeer}.${ext}`);
    form.append('model', this.model);

    const supportsVerboseJson = !this.model.toLowerCase().startsWith('gpt-4o');
    if (supportsVerboseJson) {
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'segment');
    } else {
      form.append('response_format', 'json');
    }

    const normalizedHint = input.languageHint?.trim();
    if (normalizedHint && normalizedHint.toLowerCase() !== 'auto') {
      form.append('language', normalizedHint);
    }
    if (this.prompt) {
      form.append('prompt', this.prompt);
    }

    const headers: Record<string, string> = {
      ...this.extraHeaders,
    };
    if (this.apiKey) {
      if (this.useAzureApiKeyHeader) {
        headers['api-key'] = this.apiKey;
      } else {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers,
        body: form,
        signal: controller.signal,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new Error(
          `OpenAI Whisper transcription failed (HTTP ${response.status}): ${bodyText.slice(0, 300)}`,
        );
      }

      const data = (await response.json()) as WhisperVerboseResponse;
      const detectedLang = data.language ?? input.languageHint;

      if (Array.isArray(data.segments) && data.segments.length > 0) {
        return data.segments
          .filter((s) => typeof s.text === 'string' && s.text.trim().length > 0)
          .map((seg) => {
            const startMs = Math.max(0, Math.round((seg.start ?? 0) * 1000));
            const endMs = Math.max(startMs, Math.round((seg.end ?? seg.start ?? 0) * 1000));
            const confidence = logprobToConfidence(seg.avg_logprob);
            return {
              startMs,
              endMs,
              text: seg.text!.trim(),
              ...(confidence !== undefined ? { confidence } : {}),
              ...(detectedLang ? { language: detectedLang } : {}),
            };
          });
      }

      if (typeof data.text === 'string' && data.text.trim().length > 0) {
        return [
          {
            startMs: 0,
            endMs: Math.max(0, Math.round((data.duration ?? 0) * 1000)),
            text: data.text.trim(),
            ...(detectedLang ? { language: detectedLang } : {}),
          },
        ];
      }

      return [];
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createOpenAIWhisperSttProvider(
  config: OpenAIWhisperSttConfig = {},
): OpenAIWhisperSttProvider {
  return new OpenAIWhisperSttProvider(config);
}
