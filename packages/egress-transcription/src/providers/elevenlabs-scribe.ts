import type { SttProvider, SttTrackInput } from '@scriptechn/meet-protocol';

export type ElevenLabsScribeModel = 'scribe_v2' | 'scribe_v1' | (string & {});

export interface ElevenLabsScribeSttConfig {
  /** ElevenLabs API key sent via `xi-api-key` header. NEVER logged. */
  apiKey: string;
  /** ElevenLabs Scribe model ID (defaults to `'scribe_v2'`). */
  modelId?: ElevenLabsScribeModel;
  /** Base URL for ElevenLabs API (defaults to `'https://api.elevenlabs.io'`). */
  baseUrl?: string;
  /**
   * Optional clinical/medication terms list to boost recognition accuracy.
   * Sent as repeated `keyterms` multipart form fields.
   */
  keyterms?: readonly string[];
  /** Whether to tag non-speech audio events (defaults to `false`). */
  tagAudioEvents?: boolean;
  /** Optional extra headers. */
  headers?: Record<string, string>;
  /** Request timeout in ms (defaults to `120_000`). */
  timeoutMs?: number;
  /** Optional custom fetch implementation (useful for tests/proxies). */
  fetchImpl?: typeof fetch;
}

interface ElevenLabsWordToken {
  text?: string;
  start?: number;
  end?: number;
  type?: string;
  logprob?: number;
}

interface ElevenLabsScribeResponse {
  language_code?: string;
  language_probability?: number;
  text?: string;
  words?: ElevenLabsWordToken[];
}

const MAX_PAUSE_SECONDS = 1.2;
const MAX_WORDS_PER_SEGMENT = 22;
const SENTENCE_END_PATTERN = /[.!?؟]+["'»”)\]]*$/;
const STANDALONE_PUNCT_PATTERN = /^[,.:;!?؟،؛)\]]+$/;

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

function resolveSpeechToTextEndpoint(baseUrl?: string): string {
  const base = (baseUrl?.trim() || 'https://api.elevenlabs.io').replace(/\/+$/, '');
  if (base.endsWith('/v1/speech-to-text')) {
    return base;
  }
  if (base.endsWith('/v1')) {
    return `${base}/speech-to-text`;
  }
  return `${base}/v1/speech-to-text`;
}

function groupElevenLabsWords(
  words: readonly ElevenLabsWordToken[],
  language?: string,
): Array<{
  startMs: number;
  endMs: number;
  text: string;
  confidence?: number;
  language?: string;
}> {
  const segments: Array<{
    startMs: number;
    endMs: number;
    text: string;
    confidence?: number;
    language?: string;
  }> = [];

  const hasExplicitSpacing = words.some((w) => w.type?.toLowerCase() === 'spacing');

  let parts: string[] = [];
  let pendingSpacing = '';
  let wordCount = 0;
  let segStartSec: number | undefined;
  let segEndSec: number | undefined;
  let lastWordEndSec: number | undefined;
  let wordProbs: number[] = [];

  const flush = (): void => {
    const text = parts.join('').replace(/\s+/g, ' ').trim();
    if (text.length > 0) {
      const startMs = Math.max(0, Math.round((segStartSec ?? 0) * 1000));
      const endMs = Math.max(startMs, Math.round((segEndSec ?? segStartSec ?? 0) * 1000));
      let confidence: number | undefined;
      if (wordProbs.length > 0) {
        const meanProb = wordProbs.reduce((acc, val) => acc + val, 0) / wordProbs.length;
        confidence = Math.min(1, Math.max(0, Number(meanProb.toFixed(4))));
      }
      segments.push({
        startMs,
        endMs,
        text,
        ...(confidence !== undefined ? { confidence } : {}),
        ...(language ? { language } : {}),
      });
    }
    parts = [];
    pendingSpacing = '';
    wordCount = 0;
    segStartSec = undefined;
    segEndSec = undefined;
    lastWordEndSec = undefined;
    wordProbs = [];
  };

  for (const token of words) {
    const rawText = typeof token.text === 'string' ? token.text : '';
    const tokenType = token.type?.toLowerCase();

    if (tokenType === 'audio_event') {
      continue;
    }

    if (
      tokenType === 'spacing' ||
      (!tokenType && rawText.length > 0 && rawText.trim().length === 0)
    ) {
      if (parts.length > 0) {
        pendingSpacing += rawText;
      }
      continue;
    }

    const trimmed = rawText.trim();
    if (!trimmed) {
      continue;
    }

    const tokenStart =
      typeof token.start === 'number' && Number.isFinite(token.start) ? token.start : undefined;
    const tokenEnd =
      typeof token.end === 'number' && Number.isFinite(token.end) ? token.end : tokenStart;

    const isStandalonePunct = STANDALONE_PUNCT_PATTERN.test(trimmed);

    // Split before starting this token on pauses > 1.2s or long utterances (> 22 words)
    if (parts.length > 0 && !isStandalonePunct) {
      const pauseExceeded =
        lastWordEndSec !== undefined &&
        tokenStart !== undefined &&
        tokenStart - lastWordEndSec > MAX_PAUSE_SECONDS;
      const wordLimitReached = wordCount >= MAX_WORDS_PER_SEGMENT;
      if (pauseExceeded || wordLimitReached) {
        flush();
      }
    }

    if (parts.length > 0) {
      if (pendingSpacing) {
        parts.push(pendingSpacing);
      } else if (
        !hasExplicitSpacing &&
        !isStandalonePunct &&
        !/\s$/.test(parts[parts.length - 1]!) &&
        !/^\s/.test(rawText)
      ) {
        parts.push(' ');
      }
    }
    pendingSpacing = '';

    parts.push(rawText);
    if (!isStandalonePunct) {
      wordCount += 1;
    }

    if (segStartSec === undefined) {
      segStartSec = tokenStart ?? tokenEnd;
    }
    if (tokenEnd !== undefined) {
      segEndSec = segEndSec === undefined ? tokenEnd : Math.max(segEndSec, tokenEnd);
      lastWordEndSec = tokenEnd;
    } else if (tokenStart !== undefined) {
      segEndSec = segEndSec === undefined ? tokenStart : Math.max(segEndSec, tokenStart);
      lastWordEndSec = tokenStart;
    }

    if (typeof token.logprob === 'number' && Number.isFinite(token.logprob)) {
      wordProbs.push(Math.exp(token.logprob));
    }

    if (SENTENCE_END_PATTERN.test(trimmed)) {
      flush();
    }
  }

  flush();
  return segments;
}

/**
 * ElevenLabs Scribe (`/v1/speech-to-text`, default `scribe_v2`) `SttProvider`
 * supporting 90+ languages (including Arabic + medical consultations),
 * word-level timestamp grouping, and optional clinical `keyterms` boosting.
 */
export class ElevenLabsScribeSttProvider implements SttProvider {
  readonly name = 'elevenlabs-scribe';

  private readonly apiKey: string;
  private readonly modelId: string;
  private readonly endpointUrl: string;
  private readonly keyterms: readonly string[];
  private readonly tagAudioEvents: boolean;
  private readonly extraHeaders: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ElevenLabsScribeSttConfig) {
    const trimmedKey = config.apiKey?.trim();
    if (!trimmedKey) {
      throw new Error('ElevenLabsScribeSttProvider requires an apiKey');
    }
    this.apiKey = trimmedKey;
    this.modelId = config.modelId?.trim() || 'scribe_v2';
    this.endpointUrl = resolveSpeechToTextEndpoint(config.baseUrl);
    this.keyterms = (config.keyterms ?? [])
      .map((term) => term.trim())
      .filter((term) => term.length > 0);
    this.tagAudioEvents = config.tagAudioEvents ?? false;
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
    const { ext, normalizedMime } = normalizeAudioFormat(input.mimeType);
    const safePeer = input.peerId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'track';
    const bytesCopy = new Uint8Array(input.audioBytes.byteLength);
    bytesCopy.set(input.audioBytes);
    const blob = new Blob([bytesCopy], { type: normalizedMime });

    const form = new FormData();
    form.append('file', blob, `${safePeer}.${ext}`);
    form.append('model_id', this.modelId);
    form.append('timestamps_granularity', 'word');
    form.append('tag_audio_events', String(this.tagAudioEvents));

    const normalizedHint = input.languageHint?.trim();
    const explicitLanguageHint =
      normalizedHint && normalizedHint.toLowerCase() !== 'auto' ? normalizedHint : undefined;
    if (explicitLanguageHint) {
      form.append('language_code', explicitLanguageHint);
    }

    for (const term of this.keyterms) {
      form.append('keyterms', term);
    }

    const headers: Record<string, string> = {
      ...this.extraHeaders,
      'xi-api-key': this.apiKey,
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
          `ElevenLabs Scribe transcription failed (HTTP ${response.status}): ${bodyText.slice(0, 300)}`,
        );
      }

      const data = (await response.json()) as ElevenLabsScribeResponse;
      const detectedLang = data.language_code?.trim() || explicitLanguageHint;

      if (Array.isArray(data.words) && data.words.length > 0) {
        const grouped = groupElevenLabsWords(data.words, detectedLang);
        if (grouped.length > 0) {
          return grouped;
        }
      }

      if (typeof data.text === 'string' && data.text.trim().length > 0) {
        return [
          {
            startMs: 0,
            endMs: 0,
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

export function createElevenLabsScribeSttProvider(
  config: ElevenLabsScribeSttConfig,
): ElevenLabsScribeSttProvider {
  return new ElevenLabsScribeSttProvider(config);
}
