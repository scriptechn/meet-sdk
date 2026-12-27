import type { AudioOnlyReason } from '@scriptechn/meet-protocol';
import type { NetworkQualityLevel } from './network-adaptation.js';

export interface AudioOnlyState {
  /** True while the call sends and receives no video, whatever the camera button says. */
  readonly active: boolean;
  /** `network`: the SDK switched by itself; `user`: `setAudioOnly(true)` was called. */
  readonly reason: AudioOnlyReason | null;
}

export interface AudioOnlyChange {
  readonly audioOnly: boolean;
  /** What caused this change: `network` when the SDK did it by itself, both ways. */
  readonly reason: AudioOnlyReason;
}

export interface AudioOnlySample {
  /** Settled level, after the controller's own hysteresis. */
  readonly level: NetworkQualityLevel;
  /** What this one measurement says. */
  readonly sampleLevel: NetworkQualityLevel;
  /** Only the outgoing bandwidth estimate is low; loss, delay and scores are fine. */
  readonly bitrateOnly: boolean;
  /** Some video is flowing that could be stopped. */
  readonly hasVideo: boolean;
}

/**
 * - `enter`: stop all video. `exit`: bring it back.
 * - `probe`: let video flow without showing it, to see whether the network carries it.
 *   `abandon`: it doesn't, stop it again.
 * - `widen`: send one more layer. An estimate can't grow past what is being sent, so with only the
 *   lowest layer on, a recovered network would still look poor.
 */
export type AudioOnlyAction = 'enter' | 'exit' | 'probe' | 'abandon' | 'widen';

/** Measurements in a row at `poor` before video stops (~10 s at the default 2.5 s cadence). */
export const AUDIO_ONLY_AFTER_POOR_TICKS = 4;
/** The same when only the bandwidth estimate is low, which leaves it time to grow (~17 s). */
export const AUDIO_ONLY_AFTER_LOW_ESTIMATE_TICKS = 7;
export const PROBE_AFTER_CLEAN_TICKS = 3;
export const PROBE_MIN_TICKS = 5;
export const PROBE_MAX_TICKS = 10;
export const MIN_PROBE_WAIT_TICKS = 3;
/** Longest wait between two probes (~2 min). */
export const MAX_PROBE_WAIT_TICKS = 48;
/** Video that lasted this long (~1 min) clears the longer waits earlier failures built up. */
export const STABLE_VIDEO_TICKS = 24;

/**
 * Decides when a call drops to audio only on a weak network, and when video comes back. Fed once
 * per network measurement; owns no media, so it can be tested on its own.
 */
export class AudioOnlyPolicy {
  private mode: 'video' | 'audio' | 'probing' = 'video';
  /** Poor measurements since the last better one, by what made them poor. */
  private congestedTicks = 0;
  private lowEstimateTicks = 0;
  private cleanTicks = 0;
  private modeTicks = 0;
  private waitTicks = MIN_PROBE_WAIT_TICKS;
  /** Measurements left during which the person's own choice of video stands. */
  private overrideTicks = 0;

  constructor(private readonly recover: 'auto' | 'manual' = 'auto') {}

  get isProbing(): boolean {
    return this.mode === 'probing';
  }

  reset(): void {
    this.setMode('video');
    this.waitTicks = MIN_PROBE_WAIT_TICKS;
    this.overrideTicks = 0;
  }

  /** The person asked for video back: leave it on for a minute, however weak the network. */
  overrideToVideo(): void {
    this.setMode('video');
    this.overrideTicks = STABLE_VIDEO_TICKS;
  }

  tick(sample: AudioOnlySample): AudioOnlyAction | null {
    const poor = sample.sampleLevel === 'poor';
    this.modeTicks += 1;
    this.cleanTicks = poor ? 0 : this.cleanTicks + 1;

    if (this.mode === 'video') {
      if (this.modeTicks === STABLE_VIDEO_TICKS) this.waitTicks = MIN_PROBE_WAIT_TICKS;
      this.countPoorTicks(sample, poor && sample.level === 'poor');
      if (this.overrideTicks > 0) {
        this.overrideTicks -= 1;
        return null;
      }
      if (!sample.hasVideo) return null;
      if (
        this.congestedTicks >= AUDIO_ONLY_AFTER_POOR_TICKS ||
        this.lowEstimateTicks >= AUDIO_ONLY_AFTER_LOW_ESTIMATE_TICKS
      ) {
        this.setMode('audio');
        return 'enter';
      }
      return this.lowEstimateTicks === 1 ? 'widen' : null;
    }

    if (this.mode === 'audio') {
      if (
        this.recover === 'manual' ||
        this.cleanTicks < PROBE_AFTER_CLEAN_TICKS ||
        this.modeTicks < this.waitTicks
      ) {
        return null;
      }
      this.setMode('probing');
      return 'probe';
    }

    this.countPoorTicks(sample, poor);
    if (this.modeTicks >= PROBE_MIN_TICKS && this.cleanTicks >= 2) {
      // Counts against the next wait until video has proved stable
      this.lengthenWait();
      this.setMode('video');
      return 'exit';
    }
    if (this.congestedTicks >= 2 || this.modeTicks >= PROBE_MAX_TICKS) {
      this.lengthenWait();
      this.setMode('audio');
      return 'abandon';
    }
    return null;
  }

  private countPoorTicks(sample: AudioOnlySample, poor: boolean): void {
    this.lowEstimateTicks = poor && sample.bitrateOnly ? this.lowEstimateTicks + 1 : 0;
    if (!poor) this.congestedTicks = 0;
    else if (!sample.bitrateOnly) this.congestedTicks += 1;
  }

  private lengthenWait(): void {
    this.waitTicks = Math.min(MAX_PROBE_WAIT_TICKS, this.waitTicks * 2);
  }

  private setMode(mode: 'video' | 'audio' | 'probing'): void {
    this.mode = mode;
    this.modeTicks = 0;
    this.congestedTicks = 0;
    this.lowEstimateTicks = 0;
    this.cleanTicks = 0;
  }
}
