import type {
  MediaProducerLike,
  MediaTransportLike,
  RtcStatsReportLike,
  RtpSenderEncodingLike,
  RtpSenderParametersLike,
} from './media-adapter.js';

export type NetworkQualityLevel = 'good' | 'constrained' | 'poor';

export interface NetworkQualitySnapshot {
  readonly level: NetworkQualityLevel;
  readonly uplinkScore: number | null;
  readonly downlinkScore: number | null;
  readonly rttMs: number | null;
  readonly packetLossPct: number | null;
  readonly availableOutgoingBitrateKbps: number | null;
  readonly activeSimulcastLayers: number;
  readonly lowDataMode: boolean;
  readonly updatedAt: number;
}

export interface NetworkAdaptationSample {
  readonly uplinkScore?: number | null;
  readonly downlinkScore?: number | null;
  readonly rttMs?: number | null;
  readonly packetLossPct?: number | null;
  readonly availableOutgoingBitrateKbps?: number | null;
  readonly now?: number;
}

export interface PacketCounterSample {
  readonly packetsLost: number;
  readonly packetsTotal: number;
}

export interface LossSample {
  readonly ssrc: number;
  readonly direction: 'sent' | 'received';
  readonly isAudio: boolean;
  readonly lossPct: number;
}

export interface ExtractedTransportMetrics {
  readonly hasStats: boolean;
  readonly rttMs: number | null;
  readonly packetLossPct: number | null;
  readonly availableOutgoingBitrateKbps: number | null;
}

export interface DownlinkLayerCap {
  readonly maxSpatialLayer: number;
  readonly maxTemporalLayer?: number;
}

export interface NetworkAdaptationControllerConfig {
  /** Stats polling cadence while connected (default: 2_500ms; 0 disables timer). */
  readonly pollIntervalMs?: number;
  /** Consecutive degraded ticks required before downgrading (default: 2). */
  readonly downgradeConsecutiveTicks?: number;
  /** Consecutive better ticks required before upgrading (default: 4, ~10s at 2.5s cadence). */
  readonly upgradeConsecutiveTicks?: number;
  readonly getSendTransport: () => MediaTransportLike | null;
  readonly getRecvTransport: () => MediaTransportLike | null;
  readonly getWebcamProducer: () => MediaProducerLike | null;
  /**
   * Asks the media server how much of these streams (by SSRC) got lost on the way to it, in percent.
   * Called only while there is loss to explain.
   */
  readonly fetchLossAtServer?: (ssrcs: readonly number[]) => Promise<ReadonlyMap<number, number>>;
  /**
   * Whether video is being sent (default: always). Without it the browser's bandwidth estimate
   * stays near what audio uses, so it is only held against what audio needs.
   */
  readonly isSendingVideo?: () => boolean;
  readonly onSnapshotChange: (snapshot: NetworkQualitySnapshot) => void;
  readonly onLevelChange?: (
    level: NetworkQualityLevel,
    prevLevel: NetworkQualityLevel,
  ) => void | Promise<void>;
  /** Called after every measurement has been taken into account. */
  readonly onSample?: (sample: NetworkSampleResult) => void;
}

export interface NetworkSampleResult {
  readonly level: NetworkQualityLevel;
  readonly sampleLevel: NetworkQualityLevel;
  /** `poor` only because of the outgoing bandwidth estimate. */
  readonly bitrateOnly: boolean;
}

export const DEFAULT_NETWORK_POLL_INTERVAL_MS = 2_500;
export const DEFAULT_DOWNGRADE_TICKS = 2;
export const DEFAULT_UPGRADE_TICKS = 4;

export const SEVERE_SCORE_THRESHOLD = 3;
export const CONSTRAINED_SCORE_THRESHOLD = 5;

export const POOR_LOSS_PCT = 10;
export const CONSTRAINED_LOSS_PCT = 4;

export const POOR_RTT_MS = 550;
export const CONSTRAINED_RTT_MS = 300;

export const POOR_OUTGOING_BITRATE_KBPS = 250;
export const CONSTRAINED_OUTGOING_BITRATE_KBPS = 650;
/** Below this even speech suffers; the only bandwidth limit while no video is being sent. */
export const AUDIO_POOR_OUTGOING_BITRATE_KBPS = 40;
/** Measurements after video starts in which its estimate is still climbing from the audio level. */
export const VIDEO_RAMP_UP_TICKS = 3;

export function createInitialNetworkQuality(): NetworkQualitySnapshot {
  return {
    level: 'good',
    uplinkScore: null,
    downlinkScore: null,
    rttMs: null,
    packetLossPct: null,
    availableOutgoingBitrateKbps: null,
    activeSimulcastLayers: 3,
    lowDataMode: false,
    updatedAt: 0,
  };
}

function levelSeverity(level: NetworkQualityLevel): number {
  switch (level) {
    case 'good':
      return 0;
    case 'constrained':
      return 1;
    case 'poor':
      return 2;
  }
}

export function defaultActiveLayersForLevel(level: NetworkQualityLevel): number {
  switch (level) {
    case 'good':
      return 3;
    case 'constrained':
      return 2;
    case 'poor':
      return 1;
  }
}

export function getDownlinkLayerCap(level: NetworkQualityLevel): DownlinkLayerCap {
  switch (level) {
    case 'good':
      return { maxSpatialLayer: 2 };
    case 'constrained':
      return { maxSpatialLayer: 1, maxTemporalLayer: 1 };
    case 'poor':
      return { maxSpatialLayer: 0, maxTemporalLayer: 1 };
  }
}

function minNullableNumber(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function maxNullableNumber(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function roundLossPct(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, Math.round(raw * 10) / 10));
}

function roundMetricInt(raw: number): number | null {
  if (!Number.isFinite(raw) || raw < 0) return null;
  return Math.round(raw);
}

/**
 * Classifies an instantaneous network telemetry snapshot into `good` | `constrained` | `poor`.
 */
export function classifyNetworkQuality(
  metrics: {
    readonly uplinkScore: number | null;
    readonly downlinkScore: number | null;
    readonly rttMs: number | null;
    readonly packetLossPct: number | null;
    readonly availableOutgoingBitrateKbps: number | null;
  },
  options: { readonly sendingVideo?: boolean } = {},
): NetworkQualityLevel {
  if (options.sendingVideo === false) {
    const { availableOutgoingBitrateKbps: kbps } = metrics;
    if (kbps !== null && kbps < AUDIO_POOR_OUTGOING_BITRATE_KBPS) return 'poor';
    return classifyNetworkQuality({ ...metrics, availableOutgoingBitrateKbps: null });
  }
  const effectiveScore = minNullableNumber(metrics.uplinkScore, metrics.downlinkScore);

  if (
    (metrics.packetLossPct !== null && metrics.packetLossPct >= POOR_LOSS_PCT) ||
    (metrics.rttMs !== null && metrics.rttMs >= POOR_RTT_MS) ||
    (effectiveScore !== null && effectiveScore <= SEVERE_SCORE_THRESHOLD) ||
    (metrics.availableOutgoingBitrateKbps !== null &&
      metrics.availableOutgoingBitrateKbps < POOR_OUTGOING_BITRATE_KBPS)
  ) {
    return 'poor';
  }

  if (
    (metrics.packetLossPct !== null && metrics.packetLossPct >= CONSTRAINED_LOSS_PCT) ||
    (metrics.rttMs !== null && metrics.rttMs >= CONSTRAINED_RTT_MS) ||
    (effectiveScore !== null && effectiveScore <= CONSTRAINED_SCORE_THRESHOLD) ||
    (metrics.availableOutgoingBitrateKbps !== null &&
      metrics.availableOutgoingBitrateKbps < CONSTRAINED_OUTGOING_BITRATE_KBPS)
  ) {
    return 'constrained';
  }

  return 'good';
}

/** Only our own link can lose the video we send: the server reports that as it is. */
function mayBeForeign(direction: LossSample['direction'], isAudio: boolean): boolean {
  return direction === 'received' || isAudio;
}

function iterateStats(report: RtcStatsReportLike | null | undefined): Array<Record<string, unknown>> {
  if (!report) return [];
  const entries: Array<Record<string, unknown>> = [];
  if (typeof (report as Map<string, Record<string, unknown>>).values === 'function') {
    for (const val of (report as Map<string, Record<string, unknown>>).values()) {
      if (val && typeof val === 'object') {
        entries.push(val);
      }
    }
    return entries;
  }
  if (typeof (report as Iterable<readonly [string, Record<string, unknown>]>)[Symbol.iterator] === 'function') {
    for (const item of report as Iterable<unknown>) {
      if (Array.isArray(item) && item[1] && typeof item[1] === 'object') {
        entries.push(item[1] as Record<string, unknown>);
      } else if (item && typeof item === 'object') {
        entries.push(item as Record<string, unknown>);
      }
    }
  }
  return entries;
}

/**
 * Extracts RTT, delta packet-loss %, and available outgoing bitrate (kbps) from an
 * `RTCStatsReport` (Chrome, Safari, Firefox, or libwebrtc/React Native).
 */
export function extractTransportStats(
  report: RtcStatsReportLike | null | undefined,
  prevCounters: Map<string, PacketCounterSample>,
  keyPrefix = '',
  judgeLoss?: (stream: LossSample) => number,
): ExtractedTransportMetrics {
  const entries = iterateStats(report);
  if (entries.length === 0) {
    return {
      hasStats: false,
      rttMs: null,
      packetLossPct: null,
      availableOutgoingBitrateKbps: null,
    };
  }

  let nominatedRttMs: number | null = null;
  let fallbackPairRttMs: number | null = null;
  let remoteInboundRttMs: number | null = null;

  let nominatedBitrateKbps: number | null = null;
  let fallbackBitrateKbps: number | null = null;

  let maxLossPct: number | null = null;
  const addLoss = (stat: Record<string, unknown>, direction: LossSample['direction'], pct: number) => {
    const own =
      judgeLoss && typeof stat.ssrc === 'number'
        ? judgeLoss({ ssrc: stat.ssrc, direction, isAudio: stat.kind === 'audio', lossPct: pct })
        : pct;
    maxLossPct = maxNullableNumber(maxLossPct, own);
  };
  const outboundPacketsBySsrc = new Map<number, number>();
  /** Streams that sent nothing since the last poll: the receiver's report on them is an old one. */
  const silentSsrcs = new Set<number>();

  for (const stat of entries) {
    if (stat.type === 'outbound-rtp' && typeof stat.ssrc === 'number') {
      const sent = typeof stat.packetsSent === 'number' ? stat.packetsSent : undefined;
      if (sent !== undefined && Number.isFinite(sent)) {
        outboundPacketsBySsrc.set(stat.ssrc, sent);
        const key = `${keyPrefix}outbound:${stat.ssrc}`;
        const prev = prevCounters.get(key);
        prevCounters.set(key, { packetsLost: 0, packetsTotal: sent });
        if (prev && prev.packetsTotal === sent) {
          silentSsrcs.add(stat.ssrc);
        }
      }
    }
  }

  for (const stat of entries) {
    const type = stat.type;

    if (type === 'candidate-pair') {
      const isSucceeded = stat.state === 'succeeded';
      const isNominated = stat.nominated === true;
      if (!isSucceeded && !isNominated) continue;

      if (typeof stat.currentRoundTripTime === 'number' && Number.isFinite(stat.currentRoundTripTime)) {
        const ms = roundMetricInt(stat.currentRoundTripTime * 1000);
        if (ms !== null) {
          if (isNominated) {
            nominatedRttMs = ms;
          } else if (fallbackPairRttMs === null) {
            fallbackPairRttMs = ms;
          }
        }
      }

      if (
        typeof stat.availableOutgoingBitrate === 'number' &&
        Number.isFinite(stat.availableOutgoingBitrate)
      ) {
        const kbps = roundMetricInt(stat.availableOutgoingBitrate / 1000);
        if (kbps !== null) {
          if (isNominated) {
            nominatedBitrateKbps = kbps;
          } else if (fallbackBitrateKbps === null) {
            fallbackBitrateKbps = kbps;
          }
        }
      }
    } else if (type === 'remote-inbound-rtp') {
      if (typeof stat.ssrc === 'number' && silentSsrcs.has(stat.ssrc)) continue;
      if (typeof stat.roundTripTime === 'number' && Number.isFinite(stat.roundTripTime)) {
        const ms = roundMetricInt(stat.roundTripTime * 1000);
        if (ms !== null) {
          remoteInboundRttMs = maxNullableNumber(remoteInboundRttMs, ms);
        }
      }

      if (typeof stat.fractionLost === 'number' && Number.isFinite(stat.fractionLost)) {
        addLoss(stat, 'sent', roundLossPct(stat.fractionLost * 100));
      } else if (typeof stat.packetsLost === 'number' && Number.isFinite(stat.packetsLost)) {
        const lost = Math.max(0, stat.packetsLost);
        const ssrc = typeof stat.ssrc === 'number' ? stat.ssrc : undefined;
        const received =
          typeof stat.packetsReceived === 'number' && Number.isFinite(stat.packetsReceived)
            ? Math.max(0, stat.packetsReceived)
            : ssrc !== undefined
              ? outboundPacketsBySsrc.get(ssrc)
              : undefined;
        if (received !== undefined) {
          const key = `${keyPrefix}remote-inbound:${String(stat.id ?? ssrc ?? 'default')}`;
          const prev = prevCounters.get(key);
          const total = received + lost;
          prevCounters.set(key, { packetsLost: lost, packetsTotal: total });
          const dLost = prev ? Math.max(0, lost - prev.packetsLost) : lost;
          const dTotal = prev ? Math.max(0, total - prev.packetsTotal) : total;
          if (dTotal > 0) {
            addLoss(stat, 'sent', roundLossPct((dLost / dTotal) * 100));
          }
        }
      }
    } else if (type === 'inbound-rtp') {
      if (
        typeof stat.packetsLost === 'number' &&
        Number.isFinite(stat.packetsLost) &&
        typeof stat.packetsReceived === 'number' &&
        Number.isFinite(stat.packetsReceived)
      ) {
        const lost = Math.max(0, stat.packetsLost);
        const received = Math.max(0, stat.packetsReceived);
        const total = received + lost;
        const key = `${keyPrefix}inbound:${String(stat.id ?? stat.ssrc ?? 'default')}`;
        const prev = prevCounters.get(key);
        prevCounters.set(key, { packetsLost: lost, packetsTotal: total });
        const dLost = prev ? Math.max(0, lost - prev.packetsLost) : lost;
        const dTotal = prev ? Math.max(0, total - prev.packetsTotal) : total;
        if (dTotal > 0) {
          addLoss(stat, 'received', roundLossPct((dLost / dTotal) * 100));
        }
      }
    }
  }

  const rttMs = nominatedRttMs ?? fallbackPairRttMs ?? remoteInboundRttMs;
  const availableOutgoingBitrateKbps = nominatedBitrateKbps ?? fallbackBitrateKbps;

  return {
    hasStats: rttMs !== null || maxLossPct !== null || availableOutgoingBitrateKbps !== null,
    rttMs,
    packetLossPct: maxLossPct,
    availableOutgoingBitrateKbps,
  };
}

export function shouldEncodingBeActive(
  encoding: RtpSenderEncodingLike,
  index: number,
  level: NetworkQualityLevel,
): boolean {
  const rid = encoding.rid;
  if (rid === 'r0' || (!rid && index === 0)) {
    return true;
  }
  if (rid === 'r1' || (!rid && index === 1)) {
    return level !== 'poor';
  }
  // r2 or higher spatial layers only active when network is 'good'
  return level === 'good';
}

/** Turns a producer's encodings on or off. False when the platform can't: pause it instead. */
export async function setEncodingsActive(
  producer: MediaProducerLike,
  isActive: (encoding: RtpSenderEncodingLike, index: number) => boolean,
): Promise<boolean> {
  const sender = producer.closed ? undefined : producer.rtpSender;
  if (typeof sender?.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
    return false;
  }
  try {
    const params = sender.getParameters() as RtpSenderParametersLike | undefined;
    if (!params?.encodings?.length) return false;
    const encodings = params.encodings.map((enc, idx) => ({ ...enc, active: isActive(enc, idx) }));
    await sender.setParameters({ ...params, encodings });
    return true;
  } catch {
    return false;
  }
}

/**
 * Applies the active simulcast layer mask directly to the webcam producer's `RTCRtpSender`:
 * - `good`: r0, r1, r2 all active
 * - `constrained`: r0 + r1 active, r2 deactivated
 * - `poor`: only r0 active (180p/15fps survival layer), r1 + r2 deactivated
 */
export async function applyWebcamSimulcastLayers(
  producer: MediaProducerLike | null,
  level: NetworkQualityLevel,
): Promise<number> {
  const fallbackCount = defaultActiveLayersForLevel(level);
  const sender = producer?.closed ? undefined : producer?.rtpSender;
  if (
    !sender ||
    typeof sender.getParameters !== 'function' ||
    typeof sender.setParameters !== 'function'
  ) {
    return fallbackCount;
  }

  try {
    const params = sender.getParameters() as RtpSenderParametersLike | undefined;
    if (!params || !Array.isArray(params.encodings) || params.encodings.length === 0) {
      return fallbackCount;
    }

    let changed = false;
    let activeCount = 0;
    const nextEncodings = params.encodings.map((enc, idx) => {
      const targetActive = shouldEncodingBeActive(enc, idx, level);
      if (targetActive) {
        activeCount += 1;
      }
      const prevActive = enc.active !== false;
      if (prevActive !== targetActive) {
        changed = true;
      }
      return {
        ...enc,
        active: targetActive,
      };
    });

    if (changed) {
      await sender.setParameters({
        ...params,
        encodings: nextEncodings,
      });
    }

    return activeCount > 0 ? activeCount : fallbackCount;
  } catch {
    return fallbackCount;
  }
}

function isSnapshotDataEqual(a: NetworkQualitySnapshot, b: NetworkQualitySnapshot): boolean {
  return (
    a.level === b.level &&
    a.uplinkScore === b.uplinkScore &&
    a.downlinkScore === b.downlinkScore &&
    a.rttMs === b.rttMs &&
    a.packetLossPct === b.packetLossPct &&
    a.availableOutgoingBitrateKbps === b.availableOutgoingBitrateKbps &&
    a.activeSimulcastLayers === b.activeSimulcastLayers &&
    a.lowDataMode === b.lowDataMode
  );
}

/**
 * Real-time WebRTC congestion & simulcast adaptation controller with hysteresis.
 *
 * - Polls `sendTransport.getStats()` and `recvTransport.getStats()` on a configurable interval (default 2.5s).
 * - Reacts immediately to severe mediasoup `media.producerScore` / `media.consumerScore` drops (<= 3).
 * - Downgrades after 2 consecutive degraded ticks; upgrades only after 4 consecutive improved ticks (~10s)
 *   to eliminate visual layer flapping on jittery cellular/Wi-Fi links.
 */
export class NetworkAdaptationController {
  private readonly pollIntervalMs: number;
  private readonly downgradeConsecutiveTicks: number;
  private readonly upgradeConsecutiveTicks: number;
  private readonly getSendTransport: () => MediaTransportLike | null;
  private readonly getRecvTransport: () => MediaTransportLike | null;
  private readonly getWebcamProducer: () => MediaProducerLike | null;
  private readonly fetchLossAtServer?: NetworkAdaptationControllerConfig['fetchLossAtServer'];
  /** The media server's last two answers per stream, the older one first. */
  private readonly lossAtServer = new Map<number, readonly number[]>();
  private readonly onSnapshotChange: (snapshot: NetworkQualitySnapshot) => void;
  private readonly onLevelChange?: (
    level: NetworkQualityLevel,
    prevLevel: NetworkQualityLevel,
  ) => void | Promise<void>;

  private snapshot: NetworkQualitySnapshot = createInitialNetworkQuality();
  private readonly packetCounters = new Map<string, PacketCounterSample>();
  private readonly consumerScores = new Map<string, number>();

  private consecutiveDegradedTicks = 0;
  private consecutiveBetterTicks = 0;
  private upgradeCandidateLevel: NetworkQualityLevel | null = null;

  private readonly isSendingVideo: () => boolean;
  private readonly onSample?: (sample: NetworkSampleResult) => void;
  private sendingVideoTicks = 0;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollingInFlight = false;
  private resets = 0;

  constructor(config: NetworkAdaptationControllerConfig) {
    this.pollIntervalMs = config.pollIntervalMs ?? DEFAULT_NETWORK_POLL_INTERVAL_MS;
    this.downgradeConsecutiveTicks = Math.max(
      1,
      config.downgradeConsecutiveTicks ?? DEFAULT_DOWNGRADE_TICKS,
    );
    this.upgradeConsecutiveTicks = Math.max(
      1,
      config.upgradeConsecutiveTicks ?? DEFAULT_UPGRADE_TICKS,
    );
    this.getSendTransport = config.getSendTransport;
    this.getRecvTransport = config.getRecvTransport;
    this.getWebcamProducer = config.getWebcamProducer;
    this.fetchLossAtServer = config.fetchLossAtServer;
    this.onSnapshotChange = config.onSnapshotChange;
    this.onLevelChange = config.onLevelChange;
    this.isSendingVideo = config.isSendingVideo ?? (() => true);
    this.onSample = config.onSample;
    // The first video of a call starts from the browser's own estimate, not from audio's
    this.sendingVideoTicks = VIDEO_RAMP_UP_TICKS;
  }

  getSnapshot(): NetworkQualitySnapshot {
    return this.snapshot;
  }

  start(): void {
    if (this.pollTimer !== null || this.pollIntervalMs <= 0) {
      return;
    }
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    if (typeof (this.pollTimer as { unref?: () => void }).unref === 'function') {
      (this.pollTimer as { unref?: () => void }).unref!();
    }
  }

  stop(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  reset(preserveLowDataMode = false): void {
    this.stop();
    this.resets += 1;
    const lowDataMode = preserveLowDataMode ? this.snapshot.lowDataMode : false;
    this.packetCounters.clear();
    this.consumerScores.clear();
    this.lossAtServer.clear();
    this.consecutiveDegradedTicks = 0;
    this.consecutiveBetterTicks = 0;
    this.upgradeCandidateLevel = null;
    this.sendingVideoTicks = VIDEO_RAMP_UP_TICKS;
    const next: NetworkQualitySnapshot = {
      ...createInitialNetworkQuality(),
      lowDataMode,
    };
    this.commitSnapshot(next);
  }

  setLowDataMode(enabled: boolean): void {
    if (this.snapshot.lowDataMode === enabled) {
      return;
    }
    this.commitSnapshot({
      ...this.snapshot,
      lowDataMode: enabled,
      updatedAt: Date.now(),
    });
  }

  async syncWebcamProducer(producer: MediaProducerLike | null): Promise<void> {
    if (!producer || producer.closed) {
      return;
    }
    const activeLayers = await applyWebcamSimulcastLayers(producer, this.snapshot.level);
    if (activeLayers !== this.snapshot.activeSimulcastLayers) {
      this.commitSnapshot({
        ...this.snapshot,
        activeSimulcastLayers: activeLayers,
        updatedAt: Date.now(),
      });
    }
  }

  recordProducerScore(score: number, now = Date.now()): void {
    if (!Number.isFinite(score)) return;
    const normalized = Math.max(0, Math.min(10, Math.round(score)));
    const prevLevel = this.snapshot.level;
    const nextSnapshotBase: NetworkQualitySnapshot = {
      ...this.snapshot,
      uplinkScore: normalized,
      updatedAt: now,
    };

    if (normalized <= SEVERE_SCORE_THRESHOLD && prevLevel !== 'poor') {
      this.consecutiveDegradedTicks = 0;
      this.consecutiveBetterTicks = 0;
      this.upgradeCandidateLevel = null;
      void this.transitionLevel(prevLevel, 'poor', nextSnapshotBase);
      return;
    }

    this.commitSnapshot(nextSnapshotBase);
  }

  recordConsumerScore(consumerId: string, score: number, now = Date.now()): void {
    if (!consumerId || !Number.isFinite(score)) return;
    const normalized = Math.max(0, Math.min(10, Math.round(score)));
    const prevValue = this.consumerScores.get(consumerId);
    if (prevValue === normalized && (normalized > SEVERE_SCORE_THRESHOLD || this.snapshot.level === 'poor')) {
      return;
    }
    this.consumerScores.set(consumerId, normalized);

    const downlinkScore = this.computeMinConsumerScore();
    const prevLevel = this.snapshot.level;
    const nextSnapshotBase: NetworkQualitySnapshot = {
      ...this.snapshot,
      downlinkScore,
      updatedAt: now,
    };

    if (
      downlinkScore !== null &&
      downlinkScore <= SEVERE_SCORE_THRESHOLD &&
      prevLevel !== 'poor'
    ) {
      this.consecutiveDegradedTicks = 0;
      this.consecutiveBetterTicks = 0;
      this.upgradeCandidateLevel = null;
      void this.transitionLevel(prevLevel, 'poor', nextSnapshotBase);
      return;
    }

    this.commitSnapshot(nextSnapshotBase);
  }

  /** Video stopped: what was measured of it no longer says anything about the network. */
  forgetVideoScores(videoConsumerIds: Iterable<string>): void {
    for (const id of videoConsumerIds) this.removeConsumer(id);
    if (this.snapshot.uplinkScore !== null) {
      this.commitSnapshot({ ...this.snapshot, uplinkScore: null, updatedAt: Date.now() });
    }
  }

  removeConsumer(consumerId: string): void {
    if (!this.consumerScores.delete(consumerId)) {
      return;
    }
    const downlinkScore = this.computeMinConsumerScore();
    if (downlinkScore !== this.snapshot.downlinkScore) {
      this.commitSnapshot({
        ...this.snapshot,
        downlinkScore,
        updatedAt: Date.now(),
      });
    }
  }

  async poll(): Promise<NetworkQualitySnapshot> {
    if (this.pollingInFlight) {
      return this.snapshot;
    }
    this.pollingInFlight = true;
    const { resets } = this;
    try {
      const sendTransport = this.getSendTransport();
      const recvTransport = this.getRecvTransport();

      const [sendReport, recvReport] = await Promise.all([
        sendTransport && !sendTransport.closed && typeof sendTransport.getStats === 'function'
          ? sendTransport.getStats().catch(() => null)
          : Promise.resolve(null),
        recvTransport && !recvTransport.closed && typeof recvTransport.getStats === 'function'
          ? recvTransport.getStats().catch(() => null)
          : Promise.resolve(null),
      ]);

      await this.askForLossAtServer(sendReport, recvReport);
      if (this.resets !== resets) return this.snapshot; // The call it measured is over
      const judgeLoss = (stream: LossSample) => this.ownLoss(stream);
      const sendMetrics = extractTransportStats(sendReport, this.packetCounters, 'send:', judgeLoss);
      const recvMetrics = extractTransportStats(recvReport, this.packetCounters, 'recv:', judgeLoss);

      const hasAnySignal =
        sendMetrics.hasStats ||
        recvMetrics.hasStats ||
        this.snapshot.uplinkScore !== null ||
        this.snapshot.downlinkScore !== null;

      if (!hasAnySignal) {
        return this.snapshot;
      }

      const rttMs = maxNullableNumber(sendMetrics.rttMs, recvMetrics.rttMs);
      const packetLossPct = maxNullableNumber(
        sendMetrics.packetLossPct,
        recvMetrics.packetLossPct,
      );
      const availableOutgoingBitrateKbps = sendMetrics.availableOutgoingBitrateKbps;

      return await this.ingestSample({
        ...(sendMetrics.hasStats || recvMetrics.hasStats
          ? { rttMs, packetLossPct, availableOutgoingBitrateKbps }
          : {}),
      });
    } finally {
      this.pollingInFlight = false;
    }
  }

  /**
   * Loss that others' links cause looks like our own in two places. The media server forwards what a
   * sender with a weak uplink lost as gaps in what we receive. And it reports the worst loss among
   * our listeners back as that of our microphone, for the codec to protect itself. Left in, one
   * person's weak network would look like everybody's.
   */
  private ownLoss({ ssrc, direction, isAudio, lossPct }: LossSample): number {
    const answers = this.lossAtServer.get(ssrc);
    if (!answers || !mayBeForeign(direction, isAudio)) return lossPct;
    // The server measures over other moments than we do, hence the margins
    const atServer = Math.max(...answers);
    if (direction === 'sent') return Math.min(lossPct, atServer);
    return atServer >= lossPct / 2 ? 0 : lossPct;
  }

  private async askForLossAtServer(
    sendReport: RtcStatsReportLike | null,
    recvReport: RtcStatsReportLike | null,
  ): Promise<void> {
    if (!this.fetchLossAtServer) return;
    const lossy = new Set<number>();
    const collect = (stream: LossSample) => {
      if (stream.lossPct >= CONSTRAINED_LOSS_PCT && mayBeForeign(stream.direction, stream.isAudio)) {
        lossy.add(stream.ssrc);
      }
      return stream.lossPct;
    };
    // On copies of the counters: the measurement itself comes after the answer
    extractTransportStats(sendReport, new Map(this.packetCounters), 'send:', collect);
    extractTransportStats(recvReport, new Map(this.packetCounters), 'recv:', collect);
    for (const ssrc of this.lossAtServer.keys()) {
      if (!lossy.has(ssrc)) this.lossAtServer.delete(ssrc);
    }
    if (lossy.size === 0) return;
    const answers = await this.fetchLossAtServer([...lossy]).catch(() => null);
    for (const ssrc of lossy) {
      const answer = answers?.get(ssrc);
      if (answer === undefined) this.lossAtServer.delete(ssrc);
      else this.lossAtServer.set(ssrc, [...(this.lossAtServer.get(ssrc) ?? []), answer].slice(-2));
    }
  }

  /**
   * Feeds a single periodic telemetry sample through the hysteresis state machine
   * and applies uplink simulcast + downlink layer adaptations when the level changes.
   */
  async ingestSample(sample: NetworkAdaptationSample): Promise<NetworkQualitySnapshot> {
    const now = sample.now ?? Date.now();
    const uplinkScore =
      sample.uplinkScore !== undefined ? sample.uplinkScore : this.snapshot.uplinkScore;
    const downlinkScore =
      sample.downlinkScore !== undefined ? sample.downlinkScore : this.snapshot.downlinkScore;
    const rttMs = sample.rttMs !== undefined ? sample.rttMs : this.snapshot.rttMs;
    const packetLossPct =
      sample.packetLossPct !== undefined ? sample.packetLossPct : this.snapshot.packetLossPct;
    const availableOutgoingBitrateKbps =
      sample.availableOutgoingBitrateKbps !== undefined
        ? sample.availableOutgoingBitrateKbps
        : this.snapshot.availableOutgoingBitrateKbps;

    const sendingVideo = this.isSendingVideo();
    this.sendingVideoTicks = sendingVideo ? this.sendingVideoTicks + 1 : 0;
    const judgeForVideo = sendingVideo && this.sendingVideoTicks > VIDEO_RAMP_UP_TICKS;
    const metrics = {
      uplinkScore,
      downlinkScore,
      rttMs,
      packetLossPct,
      availableOutgoingBitrateKbps,
    };
    const sampleLevel = classifyNetworkQuality(metrics, { sendingVideo: judgeForVideo });
    const reportSample = () => {
      this.onSample?.({
        level: this.snapshot.level,
        sampleLevel,
        bitrateOnly:
          sampleLevel === 'poor' &&
          classifyNetworkQuality({ ...metrics, availableOutgoingBitrateKbps: null }) !== 'poor',
      });
    };

    const prevLevel = this.snapshot.level;
    const effectiveScore = minNullableNumber(uplinkScore, downlinkScore);

    let nextLevel: NetworkQualityLevel = prevLevel;

    if (effectiveScore !== null && effectiveScore <= SEVERE_SCORE_THRESHOLD && prevLevel !== 'poor') {
      // Immediate severe drop (score <= 3) bypasses multi-tick downgrade delay
      nextLevel = 'poor';
      this.consecutiveDegradedTicks = 0;
      this.consecutiveBetterTicks = 0;
      this.upgradeCandidateLevel = null;
    } else if (levelSeverity(sampleLevel) > levelSeverity(prevLevel)) {
      this.consecutiveDegradedTicks += 1;
      this.consecutiveBetterTicks = 0;
      this.upgradeCandidateLevel = null;
      if (this.consecutiveDegradedTicks >= this.downgradeConsecutiveTicks) {
        nextLevel = sampleLevel;
        this.consecutiveDegradedTicks = 0;
      }
    } else if (levelSeverity(sampleLevel) < levelSeverity(prevLevel)) {
      this.consecutiveDegradedTicks = 0;
      this.consecutiveBetterTicks += 1;
      // Conservative target: never jump higher than the worst level seen across the recovery window
      if (
        this.upgradeCandidateLevel === null ||
        levelSeverity(sampleLevel) > levelSeverity(this.upgradeCandidateLevel)
      ) {
        this.upgradeCandidateLevel = sampleLevel;
      }
      if (this.consecutiveBetterTicks >= this.upgradeConsecutiveTicks) {
        nextLevel = this.upgradeCandidateLevel;
        this.consecutiveBetterTicks = 0;
        this.upgradeCandidateLevel = null;
      }
    } else {
      this.consecutiveDegradedTicks = 0;
      this.consecutiveBetterTicks = 0;
      this.upgradeCandidateLevel = null;
    }

    const baseNext: NetworkQualitySnapshot = {
      level: nextLevel,
      uplinkScore,
      downlinkScore,
      rttMs,
      packetLossPct,
      availableOutgoingBitrateKbps,
      activeSimulcastLayers: this.snapshot.activeSimulcastLayers,
      lowDataMode: this.snapshot.lowDataMode,
      updatedAt: now,
    };

    if (nextLevel !== prevLevel) {
      await this.transitionLevel(prevLevel, nextLevel, baseNext);
      reportSample();
      return this.snapshot;
    }

    this.commitSnapshot(baseNext);
    reportSample();
    return this.snapshot;
  }

  private async transitionLevel(
    prevLevel: NetworkQualityLevel,
    nextLevel: NetworkQualityLevel,
    baseSnapshot: NetworkQualitySnapshot,
  ): Promise<void> {
    // Commit level transition synchronously first so rapid consecutive score events
    // never race or double-trigger transitions while setParameters() is awaiting.
    const optimistic: NetworkQualitySnapshot = {
      ...baseSnapshot,
      level: nextLevel,
      activeSimulcastLayers: defaultActiveLayersForLevel(nextLevel),
    };
    this.commitSnapshot(optimistic);

    const activeSimulcastLayers = await applyWebcamSimulcastLayers(
      this.getWebcamProducer(),
      nextLevel,
    );
    if (
      this.snapshot.level === nextLevel &&
      activeSimulcastLayers !== this.snapshot.activeSimulcastLayers
    ) {
      this.commitSnapshot({
        ...this.snapshot,
        activeSimulcastLayers,
      });
    }

    if (this.onLevelChange) {
      try {
        await this.onLevelChange(nextLevel, prevLevel);
      } catch {
        // Non-fatal: adaptation callbacks must never crash telemetry polling
      }
    }
  }

  private computeMinConsumerScore(): number | null {
    if (this.consumerScores.size === 0) {
      return null;
    }
    let min = Infinity;
    for (const score of this.consumerScores.values()) {
      if (score < min) {
        min = score;
      }
    }
    return min === Infinity ? null : min;
  }

  private commitSnapshot(next: NetworkQualitySnapshot): void {
    if (isSnapshotDataEqual(this.snapshot, next)) {
      return;
    }
    this.snapshot = next;
    this.onSnapshotChange(next);
  }
}
