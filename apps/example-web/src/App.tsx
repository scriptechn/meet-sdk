import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { MeetClient } from '@scriptechn/meet-client-core';
import {
  MeetingScreen,
  createWebMediaAdapter,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-web';
import {
  fetchOrSimulateSummary,
  requestVisitToken,
  resolveWsUrl,
  type SoapNoteSummary,
  type TelemedRole,
  type VisitTokenResponse,
} from './api.js';
import {
  createTelemedConsentPlugin,
  createVitalsPlugin,
  ePrescriptionPlugin,
  patientChartPlugin,
} from './plugins/index.js';

interface ActiveConsultation {
  readonly client: MeetClient;
  readonly session: VisitTokenResponse;
  readonly apiBaseUrl: string;
}

function PostCallSoapSummary({ ctx }: PluginComponentProps): ReactNode {
  const apiBaseUrl = String(ctx.metadata.apiBaseUrl ?? '');
  const visitId = String(ctx.metadata.visitId ?? ctx.state.roomId ?? 'visit-101');
  const [summary, setSummary] = useState<SoapNoteSummary | null>(null);
  const [loading, setLoading] = useState(false);

  const loadSummary = async (simulate: boolean) => {
    setLoading(true);
    try {
      const doc = await fetchOrSimulateSummary(apiBaseUrl, visitId, simulate);
      setSummary(doc);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSummary(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBaseUrl, visitId]);

  return (
    <div className="tm-soap-card">
      <strong>Clinical SOAP Note Summary</strong>
      {summary ? (
        <>
          <p>
            <strong>S:</strong> {summary.subjective}
          </p>
          <p>
            <strong>O:</strong> {summary.objective}
          </p>
          <p>
            <strong>A:</strong> {summary.assessment}
          </p>
          <p>
            <strong>P:</strong> {summary.plan}
          </p>
        </>
      ) : (
        <>
          <p>No transcript SOAP summary generated yet for this visit.</p>
          <button
            type="button"
            className="meet-btn meet-btn--subtle meet-btn--sm"
            disabled={loading}
            onClick={() => void loadSummary(true)}
          >
            {loading ? 'Generating…' : 'Generate Demo SOAP Summary'}
          </button>
        </>
      )}
    </div>
  );
}

export function App(): ReactNode {
  const [role, setRole] = useState<TelemedRole>('doctor');
  const [visitId, setVisitId] = useState('visit-101');
  const [displayName, setDisplayName] = useState('Dr. Sarah Chen');
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [active, setActive] = useState<ActiveConsultation | null>(null);

  const handleRoleSwitch = (nextRole: TelemedRole) => {
    setRole(nextRole);
    setDisplayName((prev) => {
      if (prev === 'Dr. Sarah Chen' || prev === 'Alex Rivera' || !prev.trim()) {
        return nextRole === 'doctor' ? 'Dr. Sarah Chen' : 'Alex Rivera';
      }
      return prev;
    });
  };

  const handleEnterPrejoin = async (ev: FormEvent) => {
    ev.preventDefault();
    const cleanVisitId = visitId.trim() || 'visit-101';
    setConnecting(true);
    setSetupError(null);

    try {
      const session = await requestVisitToken(apiBaseUrl, cleanVisitId, {
        role,
        displayName: displayName.trim() || undefined,
      });

      const wsUrl = resolveWsUrl(apiBaseUrl, session.wsPath);
      const client = new MeetClient({
        url: wsUrl,
        mediaAdapter: createWebMediaAdapter(),
        enableSimulcast: true,
        enableEncryption: true,
      });
      client.enterPrejoin(session.visitId);

      setActive({
        client,
        session,
        apiBaseUrl,
      });
    } catch (err) {
      setSetupError(
        err instanceof Error
          ? err.message
          : 'Unable to reach Telemedicine API. Ensure apps/example-nestjs-api is running.',
      );
    } finally {
      setConnecting(false);
    }
  };

  const handleReturnToLobby = useCallback(() => {
    if (active) {
      void active.client.destroy();
    }
    setActive(null);
  }, [active]);

  // Clean up MeetClient if App unmounts
  useEffect(() => {
    return () => {
      if (active) {
        void active.client.destroy();
      }
    };
  }, [active]);

  // Compose all 4 custom Telemedicine plugins cleanly per consultation session
  const telemedPlugins = useMemo<readonly MeetingPlugin[]>(() => {
    if (!active) return [];

    const consentPlugin = createTelemedConsentPlugin();
    const vitals = createVitalsPlugin();
    const visitChromePlugin: MeetingPlugin = {
      id: 'telemed:visit-chrome',
      slots: {
        'header.start': [
          {
            id: 'role-badge',
            order: 1,
            component: ({ ctx }) => (
              <span className="meet-chip">
                {String(ctx.metadata.role ?? '').toUpperCase()}
              </span>
            ),
          },
        ],
        postcall: [
          {
            id: 'soap-summary',
            order: 1,
            component: PostCallSoapSummary,
          },
        ],
      },
    };

    return [
      consentPlugin,
      patientChartPlugin,
      ePrescriptionPlugin,
      vitals,
      visitChromePlugin,
    ];
  }, [active]);

  if (!active) {
    return (
      <div className="tm-landing">
        <div className="tm-landing__card">
          <div className="tm-brand">
            <div>
              <h1 className="tm-brand__title">PulseCare Telehealth</h1>
              <p className="tm-brand__subtitle">
                Generic <code>@scriptechn/meet-web</code> extended with 4 Telemedicine plugins
              </p>
            </div>
            <span className="meet-pill meet-pill--success">E2E Demo</span>
          </div>

          <div className="tm-role-grid" role="radiogroup" aria-label="Select consultation role">
            <button
              type="button"
              role="radio"
              aria-checked={role === 'doctor'}
              className={`tm-role-card ${role === 'doctor' ? 'tm-role-card--selected' : ''}`}
              onClick={() => handleRoleSwitch('doctor')}
            >
              <strong>Doctor</strong>
              <span>Patient Chart, e-Rx Pad, Recording &amp; Moderation</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={role === 'patient'}
              className={`tm-role-card ${role === 'patient' ? 'tm-role-card--selected' : ''}`}
              onClick={() => handleRoleSwitch('patient')}
            >
              <strong>Patient</strong>
              <span>Live Vitals Badge, Consent Gate &amp; Rx Notifications</span>
            </button>
          </div>

          <form className="tm-form" onSubmit={(ev) => void handleEnterPrejoin(ev)}>
            <div className="tm-form__row">
              <label className="tm-field">
                <span>Visit ID</span>
                <input
                  type="text"
                  className="meet-input"
                  value={visitId}
                  onChange={(ev) => setVisitId(ev.target.value)}
                  placeholder="visit-101"
                  required
                />
              </label>

              <label className="tm-field">
                <span>Display Name</span>
                <input
                  type="text"
                  className="meet-input"
                  value={displayName}
                  onChange={(ev) => setDisplayName(ev.target.value)}
                  placeholder={role === 'doctor' ? 'Dr. Sarah Chen' : 'Alex Rivera'}
                  required
                />
              </label>
            </div>

            <label className="tm-field">
              <span>API Base URL (leave empty to use Vite proxy → :3001)</span>
              <input
                type="text"
                className="meet-input"
                value={apiBaseUrl}
                onChange={(ev) => setApiBaseUrl(ev.target.value)}
                placeholder="http://127.0.0.1:3001"
              />
            </label>

            {setupError && (
              <div className="meet-inline-error" role="alert">
                {setupError}
              </div>
            )}

            <button
              type="submit"
              className="meet-btn meet-btn--primary meet-btn--lg"
              disabled={connecting}
            >
              {connecting ? 'Minting Visit Token…' : 'Enter Consultation Pre-Join'}
            </button>
          </form>

          <p className="tm-muted">
            Tip: Open two tabs with the same Visit ID — one as <strong>Doctor</strong> and one as{' '}
            <strong>Patient</strong> — to test encrypted Chat, S3 file uploads, keepMounted e-Rx
            drafts, real-time Vitals badges, and Recording Consent!
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="tm-shell">
      <MeetingScreen
        client={active.client}
        title={`${active.session.visit.title} (${active.session.visitId})`}
        builtInPlugins={{ chat: true, participants: true, recording: true }}
        plugins={telemedPlugins}
        metadata={{
          visitId: active.session.visitId,
          role: active.session.role,
          apiBaseUrl: active.apiBaseUrl,
          patientChart: active.session.visit.patientChart,
        }}
        joinOptions={{
          roomId: active.session.visitId,
          token: active.session.token,
        }}
        onRejoin={handleReturnToLobby}
      />
    </div>
  );
}
