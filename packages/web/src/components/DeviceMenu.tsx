import { useContext, type ReactNode } from 'react';
import { MeetingInternalContext } from '@scriptechn/meet-react-core';
import { useMediaDevices } from '../hooks/use-media-devices.js';
import { formatMeetLabel } from '../theme.js';
import { cx } from '../utils.js';
import { AudioLinesIcon, CheckIcon } from './Icons.js';
import { useMeetLabels } from './MeetUi.js';
import { DataSaverMenuItem } from './NetworkQualityBadge.js';

export type DeviceKind = 'microphone' | 'camera' | 'speaker';

function DeviceGroup({
  heading,
  devices,
  fallbackName,
  selectedId,
  onSelect,
}: {
  readonly heading: string;
  readonly devices: readonly MediaDeviceInfo[];
  readonly fallbackName: string;
  readonly selectedId: string;
  readonly onSelect: (deviceId: string) => void;
}): ReactNode {
  const labels = useMeetLabels();
  // No explicit choice yet: the browser's "default" entry, or the first device, is in use
  const currentId = devices.some((d) => d.deviceId === selectedId)
    ? selectedId
    : devices[0]?.deviceId;

  return (
    <div role="group" aria-label={heading} className="meet-menu__group">
      <div className="meet-menu__heading" aria-hidden="true">
        {heading}
      </div>
      {devices.length === 0 && <p className="meet-menu__hint">{labels.noDevices}</p>}
      {devices.map((device, index) => {
        const selected = device.deviceId === currentId;
        return (
          <button
            key={device.deviceId}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            className="meet-menu-item"
            onClick={() => onSelect(device.deviceId)}
          >
            <span className="meet-menu-item__icon">{selected && <CheckIcon size={16} />}</span>
            <span className="meet-menu-item__label">
              {device.label || formatMeetLabel(fallbackName, { index: index + 1 })}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function DeviceMenu({
  kind,
  selected,
  onSelect,
  noiseSuppressionEnabled = false,
  onToggleNoiseSuppression,
  lowDataMode,
  onToggleLowDataMode,
}: {
  readonly kind: 'audio' | 'video';
  readonly selected: Readonly<Record<DeviceKind, string>>;
  readonly onSelect: (kind: DeviceKind, deviceId: string) => void;
  readonly noiseSuppressionEnabled?: boolean;
  readonly onToggleNoiseSuppression?: () => void;
  readonly lowDataMode?: boolean;
  readonly onToggleLowDataMode?: () => void;
}): ReactNode {
  const labels = useMeetLabels();
  const devices = useMediaDevices();
  const internalCtx = useContext(MeetingInternalContext);
  const showDataSaver = kind === 'video' && Boolean(onToggleLowDataMode || internalCtx);

  return (
    <div
      className="meet-popover"
      role="menu"
      aria-label={kind === 'audio' ? labels.audioDevices : labels.videoDevices}
      data-popover={`${kind}-devices`}
    >
      {devices.loading ? (
        <p className="meet-menu__hint">{labels.detectingDevices}</p>
      ) : kind === 'audio' ? (
        <>
          <DeviceGroup
            heading={labels.microphone}
            devices={devices.microphones}
            fallbackName={labels.microphoneNumber}
            selectedId={selected.microphone}
            onSelect={(id) => onSelect('microphone', id)}
          />
          {devices.speakers.length > 0 && (
            <DeviceGroup
              heading={labels.speaker}
              devices={devices.speakers}
              fallbackName={labels.speakerNumber}
              selectedId={selected.speaker}
              onSelect={(id) => onSelect('speaker', id)}
            />
          )}
        </>
      ) : (
        <DeviceGroup
          heading={labels.camera}
          devices={devices.cameras}
          fallbackName={labels.cameraNumber}
          selectedId={selected.camera}
          onSelect={(id) => onSelect('camera', id)}
        />
      )}

      {kind === 'audio' && onToggleNoiseSuppression && (
        <div
          role="group"
          aria-label={labels.noiseSuppression}
          className="meet-menu__group"
        >
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={noiseSuppressionEnabled}
            className="meet-menu-item meet-menu-toggle"
            data-control="noise-suppression"
            onClick={onToggleNoiseSuppression}
          >
            <span className="meet-menu-item__icon">
              <AudioLinesIcon size={16} />
            </span>
            <span className="meet-menu-toggle__text">
              <span className="meet-menu-toggle__title">{labels.noiseSuppression}</span>
              <span className="meet-menu-toggle__hint">{labels.noiseSuppressionHint}</span>
            </span>
            <span
              className={cx('meet-switch', noiseSuppressionEnabled && 'meet-switch--on')}
              aria-hidden="true"
            >
              <span className="meet-switch__thumb" />
            </span>
          </button>
        </div>
      )}
      {showDataSaver && (
        <div
          role="group"
          aria-label={labels.dataSaver}
          className="meet-menu__group"
        >
          <DataSaverMenuItem
            lowDataMode={lowDataMode}
            onToggleLowDataMode={onToggleLowDataMode}
          />
        </div>
      )}
    </div>
  );
}
