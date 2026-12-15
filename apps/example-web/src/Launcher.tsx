import { useState, type FormEvent, type ReactNode } from 'react';
import type { TelemedRole } from './api.js';
import { APPOINTMENTS, nameForRole, type Appointment } from './appointments.js';
import { PulseCareLogo } from './branding.js';
import { ThemeToggle } from './ThemeToggle.js';

export interface VisitRequest {
  readonly visitId: string;
  readonly role: TelemedRole;
  readonly displayName: string;
  readonly apiBaseUrl: string;
  readonly appointment?: Appointment;
}

const CUSTOM = 'custom';

export function Launcher({
  connecting,
  error,
  onOpen,
}: {
  readonly connecting: boolean;
  readonly error: string | null;
  readonly onOpen: (request: VisitRequest) => void;
}): ReactNode {
  const [role, setRole] = useState<TelemedRole>('doctor');
  const [selectedId, setSelectedId] = useState(APPOINTMENTS[0]!.visitId);
  const [customVisitId, setCustomVisitId] = useState('');
  // Empty until edited, so the suggested name keeps following the appointment and role
  const [typedName, setTypedName] = useState('');
  const [apiBaseUrl, setApiBaseUrl] = useState('');

  const appointment = APPOINTMENTS.find((a) => a.visitId === selectedId);
  const suggestedName = nameForRole(appointment ?? APPOINTMENTS[0]!, role);

  const handleSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    onOpen({
      visitId: appointment?.visitId ?? customVisitId.trim(),
      role,
      displayName: typedName.trim() || suggestedName,
      apiBaseUrl,
      appointment,
    });
  };

  const openButton = (
    <button type="submit" className="meet-btn meet-btn--primary" disabled={connecting}>
      {connecting && <span className="meet-spinner" aria-hidden="true" />}
      {connecting ? 'Opening visit…' : 'Open visit room'}
    </button>
  );

  return (
    <div className="tm-landing">
      <header className="tm-topbar">
        <span className="tm-wordmark">
          <PulseCareLogo size={34} />
          PulseCare Clinical
        </span>
        <ThemeToggle />
      </header>

      <form className="tm-day" onSubmit={handleSubmit}>
        <section className="tm-day__intro">
          <h1>
            {new Date().toLocaleDateString('en-US', {
              weekday: 'long',
              month: 'long',
              day: 'numeric',
            })}
          </h1>
          <p>Choose a visit to open its video room. You can check your camera before anyone sees you.</p>

          <fieldset className="tm-role">
            <legend>Join as</legend>
            {(['doctor', 'patient'] as const).map((value) => (
              <label key={value} className="tm-role__option">
                <input
                  type="radio"
                  name="role"
                  value={value}
                  checked={role === value}
                  onChange={() => setRole(value)}
                />
                <span>{value === 'doctor' ? 'Doctor' : 'Patient'}</span>
              </label>
            ))}
          </fieldset>

          <label className="tm-field">
            <span>Name shown in the visit</span>
            <input
              type="text"
              className="meet-input"
              value={typedName}
              placeholder={suggestedName}
              autoComplete="off"
              onChange={(ev) => setTypedName(ev.target.value)}
            />
          </label>

          <details className="tm-advanced">
            <summary>Server connection</summary>
            <label className="tm-field">
              <span>API address. Leave empty to use this site.</span>
              <input
                type="text"
                className="meet-input"
                value={apiBaseUrl}
                placeholder="http://127.0.0.1:3001"
                onChange={(ev) => setApiBaseUrl(ev.target.value)}
              />
            </label>
          </details>
        </section>

        <section className="tm-schedule" aria-label="Visits today">
          <ol>
            {APPOINTMENTS.map((item) => {
              const selected = item.visitId === selectedId;
              return (
                <li key={item.visitId} className="tm-slot" data-selected={selected}>
                  <time className="tm-slot__time">{item.time}</time>
                  <div className="tm-slot__card">
                    <label className="tm-slot__pick">
                      <input
                        type="radio"
                        name="visit"
                        value={item.visitId}
                        checked={selected}
                        onChange={() => setSelectedId(item.visitId)}
                      />
                      <span className="tm-slot__title">{item.title}</span>
                      <span className="tm-slot__who">
                        {role === 'doctor' ? item.patientName : item.doctorName}, {item.minutes} min
                      </span>
                    </label>
                    {selected && (
                      <div className="tm-slot__detail">
                        <p>{item.reason}</p>
                        {openButton}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}

            <li className="tm-slot" data-selected={selectedId === CUSTOM}>
              <span className="tm-slot__time" aria-hidden="true" />
              <div className="tm-slot__card tm-slot__card--custom">
                <label className="tm-slot__pick">
                  <input
                    type="radio"
                    name="visit"
                    value={CUSTOM}
                    checked={selectedId === CUSTOM}
                    onChange={() => setSelectedId(CUSTOM)}
                  />
                  <span className="tm-slot__title">Another visit</span>
                  <span className="tm-slot__who">Use the visit ID from your invitation</span>
                </label>
                {selectedId === CUSTOM && (
                  <div className="tm-slot__detail tm-slot__detail--row">
                    <input
                      type="text"
                      className="meet-input"
                      aria-label="Visit ID"
                      placeholder="visit-305"
                      value={customVisitId}
                      pattern="\s*[A-Za-z0-9_\-]+\s*"
                      title="Letters, numbers, dashes and underscores"
                      required
                      autoFocus
                      onChange={(ev) => setCustomVisitId(ev.target.value)}
                    />
                    {openButton}
                  </div>
                )}
              </div>
            </li>
          </ol>
          {error && (
            <div className="meet-inline-error" role="alert">
              {error}
            </div>
          )}
        </section>
      </form>
    </div>
  );
}
