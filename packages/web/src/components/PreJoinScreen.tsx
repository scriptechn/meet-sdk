import { useEffect, useRef, useState, type ReactNode } from 'react';
import { PluginSlot } from '@scriptechn/meet-react-core';
import { useMediaDevices } from '../hooks/use-media-devices.js';
import { useMediaPreview, type MediaPreview } from '../hooks/use-media-preview.js';
import { useShortcuts } from '../hooks/use-shortcuts.js';
import { formatMeetLabel, type MeetLabels } from '../theme.js';
import { cx } from '../utils.js';
import { BrandMark, PoweredBy } from './Brand.js';
import {
  AudioLinesIcon,
  ChevronDownIcon,
  MicIcon,
  MicOffIcon,
  ShieldLockIcon,
  VideoIcon,
  VideoOffIcon,
  Volume2Icon,
  type IconComponent,
} from './Icons.js';
import { useMeetLabels } from './MeetUi.js';
import { WebPluginErrorFallback } from './PluginErrorFallback.js';

export interface MediaChoices {
  readonly audio: boolean;
  readonly video: boolean;
  readonly noiseSuppression: boolean;
  /** Empty string means the system default. */
  readonly microphoneId: string;
  readonly cameraId: string;
  readonly speakerId: string;
}

export interface PreJoinScreenProps {
  readonly title: string;
  readonly choices: MediaChoices;
  readonly onChoicesChange: (patch: Partial<MediaChoices>) => void;
  /** Captures the camera and microphone for the preview. */
  readonly previewEnabled: boolean;
  readonly shortcutsEnabled: boolean;
  readonly joining: boolean;
  readonly errors: readonly { readonly id: string; readonly message: string }[];
  /** Omitted when the host gave no way to join. Receives what can actually be captured. */
  readonly onJoin?: (media: { audio: boolean; video: boolean }) => void;
}

const METER_BARS = 24;

/** Live input level, drawn straight to the DOM so it never re-renders React. */
function MicMeter({ stream }: { readonly stream: MediaStream | null }): ReactNode {
  const labels = useMeetLabels();
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const node = ref.current;
    const AudioCtx =
      typeof AudioContext !== 'undefined'
        ? AudioContext
        : (globalThis as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
    if (!stream || !node || typeof AudioCtx !== 'function') return;

    const context = new AudioCtx();
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    const source = context.createMediaStreamSource(stream);
    source.connect(analyser);
    void context.resume().catch(() => {});

    const samples = new Float32Array(analyser.fftSize);
    let level = 0;
    let frame = 0;
    const draw = () => {
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
      // -60 dB..-10 dB covers silence to loud speech; fall slower than we rise
      const target = Math.min(1, Math.max(0, (20 * Math.log10(rms || 1e-6) + 60) / 50));
      level = target > level ? target : level * 0.9 + target * 0.1;
      node.style.setProperty('--meet-level', level.toFixed(3));
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(frame);
      node.style.removeProperty('--meet-level');
      source.disconnect();
      void context.close().catch(() => {});
    };
  }, [stream]);

  return (
    <div ref={ref} className="meet-meter" role="img" aria-label={labels.microphoneLevel}>
      {Array.from({ length: METER_BARS }, (_, i) => (
        <i
          key={i}
          style={{ opacity: `clamp(0.16, calc(var(--meet-level, 0) * ${METER_BARS} - ${i}), 1)` }}
        />
      ))}
    </div>
  );
}

function DevicePill({
  icon: Icon,
  label,
  devices,
  fallbackName,
  value,
  onChange,
}: {
  readonly icon: IconComponent;
  readonly label: string;
  readonly devices: readonly MediaDeviceInfo[];
  readonly fallbackName: string;
  readonly value: string;
  readonly onChange: (deviceId: string) => void;
}): ReactNode {
  const labels = useMeetLabels();
  return (
    <label className="meet-device-pill">
      <Icon size={16} />
      <select
        aria-label={label}
        value={devices.some((d) => d.deviceId === value) ? value : ''}
        disabled={devices.length === 0}
        onChange={(ev) => onChange(ev.target.value)}
      >
        <option value="">{labels.systemDefault}</option>
        {devices
          .filter((d) => d.deviceId !== 'default')
          .map((d, index) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || formatMeetLabel(fallbackName, { index: index + 1 })}
            </option>
          ))}
      </select>
      <ChevronDownIcon size={14} />
    </label>
  );
}

function cameraMessage(status: MediaPreview['status'], labels: MeetLabels): string {
  if (status === 'starting') return labels.cameraStarting;
  if (status === 'blocked') return labels.cameraBlocked;
  if (status === 'missing') return labels.cameraMissing;
  return labels.cameraIsOff;
}

const isUnavailable = (status: MediaPreview['status']) =>
  status === 'blocked' || status === 'missing';

export function PreJoinScreen({
  title,
  choices,
  onChoicesChange,
  previewEnabled,
  shortcutsEnabled,
  joining,
  errors,
  onJoin,
}: PreJoinScreenProps): ReactNode {
  const labels = useMeetLabels();
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [attempt, setAttempt] = useState({ audio: 0, video: 0 });

  const camera = useMediaPreview(
    'video',
    previewEnabled && choices.video,
    choices.cameraId,
    attempt.video,
  );
  const mic = useMediaPreview(
    'audio',
    previewEnabled && choices.audio,
    choices.microphoneId,
    attempt.audio,
  );
  const devices = useMediaDevices(`${camera.status}:${mic.status}`);

  const micOn = choices.audio && !isUnavailable(mic.status);
  const camOn = choices.video && !isUnavailable(camera.status);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.srcObject = camera.stream;
    if (camera.stream) void el.play().catch(() => {});
    return () => {
      el.srcObject = null;
    };
  }, [camera.stream]);

  // Apply noise suppression preference live to the preview microphone track without restarting capture
  useEffect(() => {
    const track = mic.stream?.getAudioTracks()[0];
    if (!track || typeof track.applyConstraints !== 'function') return;
    void track
      .applyConstraints({
        echoCancellation: true,
        autoGainControl: true,
        noiseSuppression: choices.noiseSuppression,
      })
      .catch(() => {});
  }, [mic.stream, choices.noiseSuppression]);

  // A device that failed is still wanted, so pressing its button again retries it
  const toggle = (key: 'audio' | 'video', isOn: boolean) => {
    if (!isOn && choices[key]) setAttempt((prev) => ({ ...prev, [key]: prev[key] + 1 }));
    else onChoicesChange({ [key]: !isOn });
  };
  const toggleMic = () => toggle('audio', micOn);
  const toggleCam = () => toggle('video', camOn);
  const toggleNoiseSuppression = () =>
    onChoicesChange({ noiseSuppression: !choices.noiseSuppression });

  useShortcuts(shortcutsEnabled && !joining, { mic: toggleMic, camera: toggleCam });

  const micProblem =
    mic.status === 'blocked'
      ? labels.microphoneBlocked
      : mic.status === 'missing'
        ? labels.microphoneMissing
        : null;

  return (
    <div className="meet-prejoin" data-slot-container="prejoin">
      <section className="meet-prejoin__studio" aria-label={labels.cameraPreview}>
        <div className="meet-preview" data-preview-status={camera.status}>
          <video
            ref={videoRef}
            className="meet-preview__video"
            hidden={camera.status !== 'live'}
            autoPlay
            playsInline
            muted
          />
          {camera.status !== 'live' && (
            <p className="meet-preview__message" role="status">
              {cameraMessage(camera.status, labels)}
            </p>
          )}
          <div className="meet-preview__controls">
            <button
              type="button"
              className={cx('meet-round-btn', 'meet-round-btn--glass', !micOn && 'meet-round-btn--off')}
              aria-label={micOn ? labels.mute : labels.unmute}
              title={`${micOn ? labels.mute : labels.unmute} (M)`}
              data-control="prejoin-mic"
              onClick={toggleMic}
            >
              {micOn ? <MicIcon size={22} /> : <MicOffIcon size={22} />}
            </button>
            <button
              type="button"
              className={cx('meet-round-btn', 'meet-round-btn--glass', !camOn && 'meet-round-btn--off')}
              aria-label={camOn ? labels.stopVideo : labels.startVideo}
              title={`${camOn ? labels.stopVideo : labels.startVideo} (V)`}
              data-control="prejoin-cam"
              onClick={toggleCam}
            >
              {camOn ? <VideoIcon size={22} /> : <VideoOffIcon size={22} />}
            </button>
            <button
              type="button"
              className={cx(
                'meet-preview-pill',
                choices.noiseSuppression && 'meet-preview-pill--active',
              )}
              aria-pressed={choices.noiseSuppression}
              aria-label={
                choices.noiseSuppression ? labels.noiseSuppressionOn : labels.noiseSuppressionOff
              }
              title={labels.noiseSuppressionHint}
              data-control="prejoin-noise-suppression"
              onClick={toggleNoiseSuppression}
            >
              <AudioLinesIcon size={18} />
              <span>{labels.noiseSuppression}</span>
            </button>
          </div>
        </div>

        <div className="meet-prejoin__meter">
          {micOn ? <MicIcon size={16} /> : <MicOffIcon size={16} />}
          <MicMeter stream={micOn ? mic.stream : null} />
        </div>
        {micProblem && (
          <p className="meet-prejoin__hint" role="status">
            {micProblem}
          </p>
        )}

        <div className="meet-prejoin__devices">
          <DevicePill
            icon={MicIcon}
            label={labels.microphone}
            devices={devices.microphones}
            fallbackName={labels.microphoneNumber}
            value={choices.microphoneId}
            onChange={(microphoneId) => onChoicesChange({ microphoneId })}
          />
          <DevicePill
            icon={VideoIcon}
            label={labels.camera}
            devices={devices.cameras}
            fallbackName={labels.cameraNumber}
            value={choices.cameraId}
            onChange={(cameraId) => onChoicesChange({ cameraId })}
          />
          {devices.speakers.length > 0 && (
            <DevicePill
              icon={Volume2Icon}
              label={labels.speaker}
              devices={devices.speakers}
              fallbackName={labels.speakerNumber}
              value={choices.speakerId}
              onChange={(speakerId) => onChoicesChange({ speakerId })}
            />
          )}
        </div>
      </section>

      <section className="meet-prejoin__details">
        <BrandMark showName />
        <header className="meet-prejoin__header">
          <h1 className="meet-title">{title}</h1>
          <p className="meet-subtitle">{labels.prejoinSubtitle}</p>
        </header>

        <div className="meet-slot" data-slot="prejoin.content">
          <PluginSlot slotId="prejoin.content" fallback={WebPluginErrorFallback} />
        </div>

        {errors.map((error) => (
          <div
            key={error.id}
            className="meet-inline-error"
            role="alert"
            data-guard-error={error.id === 'guard' ? 'true' : undefined}
          >
            {error.message}
          </div>
        ))}

        {onJoin && (
          <button
            type="button"
            className="meet-btn meet-btn--primary meet-btn--lg meet-btn--block"
            disabled={joining}
            aria-busy={joining}
            data-action="join-meeting"
            onClick={() => onJoin({ audio: micOn, video: camOn })}
          >
            {joining && <span className="meet-spinner" aria-hidden="true" />}
            {joining ? labels.joining : labels.join}
          </button>
        )}

        <p className="meet-encryption" title={labels.encryptionHint}>
          <ShieldLockIcon size={16} />
          <span>{labels.encryptionBadge}</span>
        </p>
        <PoweredBy />
      </section>
    </div>
  );
}
