import { memo, useContext, useState, type ReactNode } from 'react';
import {
  MeetingInternalContext,
  useAudioOnly,
  useNetworkQuality,
  usePluginContext,
} from '@scriptechn/meet-react-core';
import { formatMeetLabel } from '../theme.js';
import { cx } from '../utils.js';
import { SignalIcon, VideoOffIcon } from './Icons.js';
import { useMeetLabels } from './MeetUi.js';

/**
 * Isolated leaf badge subscribed ONLY to `useNetworkQuality()` so periodic stats ticks
 * never re-render `HeaderBar`, `MeetingScreen`, or `VideoTile`.
 */
export const NetworkQualityBadge = memo(function NetworkQualityBadge(): ReactNode {
  const internalCtx = useContext(MeetingInternalContext);
  if (!internalCtx) {
    return null;
  }
  return <ConnectedNetworkQualityBadge />;
});

const ConnectedNetworkQualityBadge = memo(function ConnectedNetworkQualityBadge(): ReactNode {
  const labels = useMeetLabels();
  const { level, rttMs, packetLossPct, activeSimulcastLayers, lowDataMode } = useNetworkQuality();
  const { active: audioOnly } = useAudioOnly();
  const noVideo = audioOnly || lowDataMode;

  if (!noVideo && level === 'good') {
    return null;
  }

  const text = audioOnly
    ? labels.audioOnly
    : lowDataMode
      ? labels.lowDataMode
      : level === 'poor'
        ? labels.networkWeak
        : labels.networkOptimizing;

  const detailParts: string[] = [text];
  if (rttMs !== null) {
    detailParts.push(formatMeetLabel(labels.networkRtt, { rtt: Math.round(rttMs) }));
  }
  if (packetLossPct !== null) {
    detailParts.push(formatMeetLabel(labels.networkLoss, { loss: packetLossPct }));
  }
  if (!noVideo && activeSimulcastLayers > 0) {
    detailParts.push(
      formatMeetLabel(labels.networkLayers, { layers: activeSimulcastLayers }),
    );
  }
  const title = detailParts.join(' · ');

  const toneClass = noVideo
    ? 'meet-pill--accent'
    : level === 'poor'
      ? 'meet-pill--danger'
      : 'meet-pill--warning';

  return (
    <span
      className={cx('meet-pill', 'meet-network-badge', toneClass)}
      role="status"
      title={title}
      aria-label={title}
      data-network-quality-badge="true"
      data-network-level={level}
      data-low-data-mode={lowDataMode ? 'true' : 'false'}
      data-audio-only={audioOnly ? 'true' : 'false'}
    >
      {noVideo ? <VideoOffIcon size={13} /> : <SignalIcon size={13} />}
      <span>{text}</span>
    </span>
  );
});

/**
 * Slim isolated banner shown over the stage while the call runs on audio only or Low-Data Mode is
 * active, with a 1-click resume button.
 */
export const LowDataModeBanner = memo(function LowDataModeBanner(): ReactNode {
  const internalCtx = useContext(MeetingInternalContext);
  if (!internalCtx) {
    return null;
  }
  return <ConnectedLowDataModeBanner />;
});

const ConnectedLowDataModeBanner = memo(function ConnectedLowDataModeBanner(): ReactNode {
  const labels = useMeetLabels();
  const { lowDataMode } = useNetworkQuality();
  const audioOnly = useAudioOnly();
  const { commands } = usePluginContext();
  const [resuming, setResuming] = useState(false);

  if (!lowDataMode && !audioOnly.active) {
    return null;
  }

  const handleResume = async () => {
    if (resuming) return;
    setResuming(true);
    try {
      if (audioOnly.active) await audioOnly.setAudioOnly(false);
      if (lowDataMode) await commands.setLowDataMode(false);
    } finally {
      setResuming(false);
    }
  };

  return (
    <div
      className="meet-banner meet-banner--low-data"
      role="status"
      data-low-data-banner="true"
      data-audio-only-reason={audioOnly.reason ?? undefined}
    >
      <VideoOffIcon size={16} />
      <span>
        {!audioOnly.active
          ? labels.dataSaverBanner
          : audioOnly.reason === 'network'
            ? labels.audioOnlyBanner
            : labels.audioOnly}
      </span>
      <button
        type="button"
        className="meet-btn meet-btn--subtle meet-btn--xs"
        disabled={resuming}
        data-action="resume-video"
        onClick={() => void handleResume()}
      >
        {labels.resumeVideo}
      </button>
    </div>
  );
});

function DataSaverToggleButton({
  enabled,
  busy = false,
  onToggle,
}: {
  readonly enabled: boolean;
  readonly busy?: boolean;
  readonly onToggle: () => void;
}): ReactNode {
  const labels = useMeetLabels();
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={enabled}
      disabled={busy}
      className="meet-menu-item meet-menu-toggle"
      data-control="low-data-mode"
      onClick={onToggle}
    >
      <span className="meet-menu-item__icon">
        <VideoOffIcon size={16} />
      </span>
      <span className="meet-menu-toggle__text">
        <span className="meet-menu-toggle__title">{labels.dataSaver}</span>
        <span className="meet-menu-toggle__hint">{labels.dataSaverHint}</span>
      </span>
      <span
        className={cx('meet-switch', enabled && 'meet-switch--on')}
        aria-hidden="true"
      >
        <span className="meet-switch__thumb" />
      </span>
    </button>
  );
}

const ConnectedDataSaverMenuItem = memo(function ConnectedDataSaverMenuItem(): ReactNode {
  const { lowDataMode } = useNetworkQuality();
  const { commands } = usePluginContext();
  const [busy, setBusy] = useState(false);

  const handleToggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await commands.setLowDataMode(!lowDataMode);
    } finally {
      setBusy(false);
    }
  };

  return (
    <DataSaverToggleButton
      enabled={lowDataMode}
      busy={busy}
      onToggle={() => void handleToggle()}
    />
  );
});

export interface DataSaverMenuItemProps {
  /** Optional explicit override for standalone rendering outside `<MeetingProvider>`. */
  readonly lowDataMode?: boolean;
  /** Optional explicit toggle handler; defaults to `commands.setLowDataMode(!lowDataMode)`. */
  readonly onToggleLowDataMode?: () => void;
}

/**
 * Isolated menu checkbox toggle for Low-Data Mode ("Data Saver (Audio Only)").
 * Connects automatically to `useNetworkQuality()` when inside `<MeetingProvider>`.
 */
export const DataSaverMenuItem = memo(function DataSaverMenuItem({
  lowDataMode,
  onToggleLowDataMode,
}: DataSaverMenuItemProps): ReactNode {
  const internalCtx = useContext(MeetingInternalContext);
  if (onToggleLowDataMode) {
    return (
      <DataSaverToggleButton
        enabled={Boolean(lowDataMode)}
        onToggle={onToggleLowDataMode}
      />
    );
  }
  if (!internalCtx) {
    return null;
  }
  return <ConnectedDataSaverMenuItem />;
});
