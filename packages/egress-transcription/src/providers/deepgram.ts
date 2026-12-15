import type { SttProvider, SttTrackInput } from '@scriptechn/meet-protocol';

export type DeepgramModel =
  | 'nova-3-medical'
  | 'nova-2-medical'
  | 'nova-3'
  | 'nova-2'
  | (string & {});

export interface DeepgramSttConfig {
  /** Deepgram API key sent as `Authorization: Token <apiKey>`. NEVER logged. */
  apiKey: string;
  /** Deepgram model (defaults to 'nova-3-medical'; also supports 'nova-2-medical', 'nova-3', etc.) */
  model?: DeepgramModel;
  /** Base URL (defaults to 'https://api.deepgram.com') */
  baseUrl?: string;
  /** Enable smart formatting (default true) */
  smartFormat?: boolean;
  /** Enable punctuation (default true) */
  punctuate?: boolean;
  /** Request utterance segmentation (default true) */
  utterances?: boolean;
  /** Optional extra headers */
  headers?: Record<string, string>;
  /** Request timeout in ms (default 120_000) */
  timeoutMs?: number;
  /** Optional custom fetch implementation */
  fetchImpl?: typeof fetch;
}

interface DeepgramUtterance {
  start?: number;
  end?: number;
  transcript?: string;
  confidence?: number;
}

interface DeepgramWord {
  start?: number;
  end?: number;
  word?: string;
}

interface DeepgramResponse {
  results?: {
    utterances?: DeepgramUtterance[];
    channels?: Array<{
      detected_language?: string;
      alternatives?: Array<{
        transcript?: string;
        confidence?: number;
        words?: DeepgramWord[];
      }>;
    }>;
  };
}

/**
 * Deepgram `/v1/listen` `SttProvider` supporting medical models (`nova-3-medical`,
 * `nova-2-medical`) with utterance-level timestamps and confidence scores.
 */
export class DeepgramSttProvider implements SttProvider {
  readonly name = 'deepgram';

  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly smartFormat: boolean;
  private readonly punctuate: boolean;
  private readonly utterances: boolean;
  private readonly extraHeaders: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: DeepgramSttConfig) {
    if (!config.apiKey?.trim()) {
      throw new Error('DeepgramSttProvider requires an apiKey');
    }
    this.apiKey = config.apiKey;
    this.model = config.model ?? 'nova-3-medical';
    this.baseUrl = (config.baseUrl ?? 'https://api.deepgram.com').replace(/\/+$/, '');
    this.smartFormat = config.smartFormat ?? true;
    this.punctuate = config.punctuate ?? true;
    this.utterances = config.utterances ?? true;
    this.extraHeaders = { ...(config.headers ?? {}) };
    this.timeoutMs = config.timeoutMs ?? 120_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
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
    const url = new URL(`${this.baseUrl}/v1/listen`);
    url.searchParams.set('model', this.model);
    url.searchParams.set('smart_format', String(this.smartFormat));
    url.searchParams.set('punctuate', String(this.punctuate));
    url.searchParams.set('utterances', String(this.utterances));
    const normalizedHint = input.languageHint?.trim();
    if (normalizedHint && normalizedHint.toLowerCase() !== 'auto') {
      url.searchParams.set('language', normalizedHint);
    } else {
      url.searchParams.set('detect_language', 'true');
    }

    const headers: Record<string, string> = {
      ...this.extraHeaders,
      Authorization: `Token ${this.apiKey}`,
      'Content-Type': input.mimeType || 'audio/webm',
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      const bodyBytes = new Uint8Array(input.audioBytes.byteLength);
      bodyBytes.set(input.audioBytes);

      const response = await this.fetchImpl(url.toString(), {
        method: 'POST',
        headers,
        body: bodyBytes,
        signal: controller.signal,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new Error(
          `Deepgram transcription failed (HTTP ${response.status}): ${bodyText.slice(0, 300)}`,
        );
      }

      const data = (await response.json()) as DeepgramResponse;
      const channel = data.results?.channels?.[0];
      const detectedLang = channel?.detected_language ?? input.languageHint;
      const utterances = data.results?.utterances;

      if (Array.isArray(utterances) && utterances.length > 0) {
        return utterances
          .filter((u) => typeof u.transcript === 'string' && u.transcript.trim().length > 0)
          .map((u) => {
            const startMs = Math.max(0, Math.round((u.start ?? 0) * 1000));
            const endMs = Math.max(startMs, Math.round((u.end ?? u.start ?? 0) * 1000));
            return {
              startMs,
              endMs,
              text: u.transcript!.trim(),
              ...(typeof u.confidence === 'number' ? { confidence: u.confidence } : {}),
              ...(detectedLang ? { language: detectedLang } : {}),
            };
          });
      }

      const alt = channel?.alternatives?.[0];
      if (alt?.transcript && alt.transcript.trim().length > 0) {
        const words = alt.words ?? [];
        const firstStart = words[0]?.start ?? 0;
        const lastEnd = words[words.length - 1]?.end ?? firstStart;
        return [
          {
            startMs: Math.max(0, Math.round(firstStart * 1000)),
            endMs: Math.max(0, Math.round(lastEnd * 1000)),
            text: alt.transcript.trim(),
            ...(typeof alt.confidence === 'number' ? { confidence: alt.confidence } : {}),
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

export function createDeepgramSttProvider(config: DeepgramSttConfig): DeepgramSttProvider {
  return new DeepgramSttProvider(config);
}
