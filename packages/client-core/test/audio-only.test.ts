import { describe, expect, test } from 'bun:test';
import {
  AUDIO_ONLY_AFTER_LOW_ESTIMATE_TICKS,
  AUDIO_ONLY_AFTER_POOR_TICKS,
  AudioOnlyPolicy,
  MAX_PROBE_WAIT_TICKS,
  type AudioOnlySample,
} from '../src/audio-only.js';
import { extractTransportStats } from '../src/index.js';

const GOOD: AudioOnlySample = { level: 'good', sampleLevel: 'good', bitrateOnly: false, hasVideo: true };
const POOR: AudioOnlySample = { level: 'poor', sampleLevel: 'poor', bitrateOnly: false, hasVideo: true };
const LOW_ESTIMATE: AudioOnlySample = { ...POOR, bitrateOnly: true };

function run(policy: AudioOnlyPolicy, sample: AudioOnlySample, count: number) {
  return Array.from({ length: count }, () => policy.tick(sample));
}

function toAudioOnly(policy: AudioOnlyPolicy): void {
  expect(run(policy, POOR, AUDIO_ONLY_AFTER_POOR_TICKS).at(-1)).toBe('enter');
}

describe('AudioOnlyPolicy', () => {
  test('only a lasting poor level stops video, and only when there is some', () => {
    const policy = new AudioOnlyPolicy();
    for (let i = 0; i < 10; i += 1) {
      expect(run(policy, POOR, AUDIO_ONLY_AFTER_POOR_TICKS - 1)).not.toContain('enter');
      policy.tick(GOOD);
    }
    expect(run(policy, { ...POOR, hasVideo: false }, 30)).not.toContain('enter');
  });

  test('a low estimate alone gets one more layer to grow with, and more time', () => {
    const policy = new AudioOnlyPolicy();
    const actions = run(policy, LOW_ESTIMATE, AUDIO_ONLY_AFTER_LOW_ESTIMATE_TICKS);
    expect(actions[0]).toBe('widen');
    expect(actions.slice(1, -1).every((a) => a === null)).toBe(true);
    expect(actions.at(-1)).toBe('enter');
  });

  test('congestion that comes and goes with a low estimate still stops video', () => {
    const policy = new AudioOnlyPolicy();
    const actions = Array.from({ length: 10 }, (_, i) => policy.tick(i % 2 ? LOW_ESTIMATE : POOR));
    expect(actions).toContain('enter');
  });

  test('failed probes are spaced further and further apart, up to a limit', () => {
    const policy = new AudioOnlyPolicy();
    toAudioOnly(policy);
    const waits: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      let wait = 0;
      do {
        wait += 1;
      } while (policy.tick(GOOD) !== 'probe');
      waits.push(wait);
      expect(run(policy, POOR, 2).at(-1)).toBe('abandon');
    }
    expect(waits).toEqual([3, 6, 12, 24, 48, 48, 48]);
    expect(waits.at(-1)).toBe(MAX_PROBE_WAIT_TICKS);
  });

  test('a probe that never gets clean ends', () => {
    const policy = new AudioOnlyPolicy();
    toAudioOnly(policy);
    while (policy.tick(GOOD) !== 'probe') {}
    const actions = run(policy, LOW_ESTIMATE, 10);
    expect(actions.at(-1)).toBe('abandon');
    expect(policy.isProbing).toBe(false);
  });
});

test("a stopped stream's last loss report no longer counts", () => {
  const counters = new Map();
  const report = (videoSent: number) =>
    new Map<string, Record<string, unknown>>([
      ['oa', { type: 'outbound-rtp', ssrc: 1, packetsSent: videoSent * 7 + counters.size }],
      ['ov', { type: 'outbound-rtp', ssrc: 2, packetsSent: videoSent }],
      ['ra', { type: 'remote-inbound-rtp', id: 'ra', ssrc: 1, fractionLost: 0 }],
      ['rv', { type: 'remote-inbound-rtp', id: 'rv', ssrc: 2, fractionLost: 0.4 }],
    ]);
  expect(extractTransportStats(report(100), counters).packetLossPct).toBe(40);
  expect(extractTransportStats(report(100), counters).packetLossPct).toBe(0);
  expect(extractTransportStats(report(200), counters).packetLossPct).toBe(40);
});
