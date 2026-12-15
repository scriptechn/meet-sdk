import type { SttProvider, SttTrackInput } from '@scriptechn/meet-protocol';

export interface MockSttSegment {
  startMs: number;
  endMs: number;
  text: string;
  confidence?: number;
  language?: string;
}

export interface MockSttProviderOptions {
  /** Map keyed by `peerId` or `participantId` returning scripted segments (relative to track start) */
  segmentsByPeer?: Record<string, MockSttSegment[]>;
  /** Optional dynamic callback for custom test scenarios (e.g., concurrency timing) */
  handler?: (input: SttTrackInput) => Promise<MockSttSegment[]> | MockSttSegment[];
  /** Optional artificial delay per track in ms */
  delayMs?: number;
}

/**
 * Deterministic in-memory `SttProvider` for unit tests and local demos without external STT API keys.
 */
export class MockSttProvider implements SttProvider {
  readonly name = 'mock';
  readonly calls: SttTrackInput[] = [];

  private readonly segmentsByPeer: Record<string, MockSttSegment[]>;
  private readonly handler?: MockSttProviderOptions['handler'];
  private readonly delayMs: number;

  constructor(options: MockSttProviderOptions = {}) {
    this.segmentsByPeer = options.segmentsByPeer ?? {};
    this.handler = options.handler;
    this.delayMs = options.delayMs ?? 0;
  }

  async transcribeTrack(input: SttTrackInput): Promise<MockSttSegment[]> {
    this.calls.push(input);
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    if (this.handler) {
      return this.handler(input);
    }
    const scripted =
      this.segmentsByPeer[input.peerId] ?? this.segmentsByPeer[input.participantId];
    if (scripted) {
      return scripted.map((s) => ({ ...s }));
    }
    return [
      {
        startMs: 0,
        endMs: 1500,
        text: `Sample speech from ${input.displayName}`,
        confidence: 0.99,
        language: input.languageHint ?? 'en',
      },
    ];
  }
}

export function createMockSttProvider(options?: MockSttProviderOptions): MockSttProvider {
  return new MockSttProvider(options);
}
