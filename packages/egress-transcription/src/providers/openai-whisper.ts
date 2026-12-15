import type { SttProvider, SttTrackInput } from '@scriptechn/meet-protocol';

export interface OpenAIWhisperSttConfig {
  /** API key sent as Bearer token (or Azure `api-key` when `useAzureApiKeyHeader: true`). NEVER logged. */
  apiKey: string;
  /** Model name (defaults to 'whisper-1') */
  model?: string;
  /**
   * Base URL for OpenAI-compatible transcription API.
   * Defaults to 'https://api.openai.com'.
   * Supports Azure OpenAI (e.g. 'https://{resource}.openai.azure.com/openai/deployments/{deployment}')
   * or self-hosted Whisper servers (e.g. 'http://whisper.internal:8000').
   */
  baseUrl?: string;
  /** Explicit full transcription path override (defaults to '/v1/audio/transcriptions', or '/audio/transcriptions' for Azure deployment baseUrls) */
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

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  return 'webm';
}

function logprobToConfidence(avgLogprob?: number): number | undefined {
  if (typeof avgLogprob !== 'number' || !Number.isFinite(avgLogprob)) return undefined;
  return Math.min(1, Math.max(0, Number(Math.exp(avgLogprob).toFixed(4))));
}

/**
 * OpenAI Whisper (`/v1/audio/transcriptions` with `verbose_json` segment timestamps)
 * `SttProvider`. Also supports Azure OpenAI and local OpenAI-compatible Whisper servers
 * via custom `baseUrl`.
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

  constructor(config: OpenAIWhisperSttConfig) {
    if (!config.apiKey?.trim()) {
      throw new Error('OpenAIWhisperSttProvider requires an apiKey');
    }
    this.apiKey = config.apiKey;
    this.model = config.model ?? 'whisper-1';
    this.useAzureApiKeyHeader = Boolean(config.useAzureApiKeyHeader);
    this.prompt = config.prompt;
    this.extraHeaders = { ...(config.headers ?? {}) };
    this.timeoutMs = config.timeoutMs ?? 120_000;
    this.fetchImpl = config.fetchImpl ?? fetch;

    const base = (config.baseUrl ?? 'https://api.openai.com').replace(/\/+$/, '');
    const defaultPath = base.includes('/openai/deployments/')
      ? '/audio/transcriptions'
      : '/v1/audio/transcriptions';
    const path = (config.path ?? defaultPath).startsWith('/')
      ? (config.path ?? defaultPath)
      : `/${config.path}`;
    const url = new URL(`${base}${path}`);
    if (config.apiVersion) {
      url.searchParams.set('api-version', config.apiVersion);
    }
    this.endpointUrl = url.toString();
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
    const ext = extensionForMime(input.mimeType);
    const bytesCopy = new Uint8Array(input.audioBytes.byteLength);
    bytesCopy.set(input.audioBytes);
    const blob = new Blob([bytesCopy], { type: input.mimeType });

    const form = new FormData();
    form.append('file', blob, `${input.peerId}.${ext}`);
    form.append('model', this.model);
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    if (input.languageHint) {
      form.append('language', input.languageHint);
    }
    if (this.prompt) {
      form.append('prompt', this.prompt);
    }

    const headers: Record<string, string> = {
      ...this.extraHeaders,
      ...(this.useAzureApiKeyHeader
        ? { 'api-key': this.apiKey }
        : { Authorization: `Bearer ${this.apiKey}` }),
    };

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
  config: OpenAIWhisperSttConfig,
): OpenAIWhisperSttProvider {
  return new OpenAIWhisperSttProvider(config);
}
