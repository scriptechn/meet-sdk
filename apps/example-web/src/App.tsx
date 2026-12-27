import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { MeetClient } from '@scriptechn/meet-client-core';
import {
  MeetingScreen,
  createWebMediaAdapter,
  getMeetThemeStyle,
  type MeetingPlugin,
} from '@scriptechn/meet-web';
import { requestVisitToken, resolveWsUrl, type VisitTokenResponse } from './api.js';
import {
  ThemeModeContext,
  pulseCareBrand,
  pulseCareFormatters,
  pulseCareLabels,
  pulseCareRoleLabels,
  pulseCareThemes,
  type ThemeMode,
} from './branding.js';
import { Launcher, type VisitRequest } from './Launcher.js';
import {
  createTelemedConsentPlugin,
  createVisitWrapUpPlugin,
  createVitalsPlugin,
  ePrescriptionPlugin,
  patientChartPlugin,
} from './plugins/index.js';

interface ActiveVisit {
  readonly client: MeetClient;
  readonly session: VisitTokenResponse;
  readonly request: VisitRequest;
}

async function openVisit(request: VisitRequest): Promise<ActiveVisit> {
  const lobbyParam =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('lobby') === '1';
  const session = await requestVisitToken(request.apiBaseUrl, request.visitId, {
    role: request.role,
    displayName: request.displayName,
    ...(lobbyParam && request.role === 'patient' ? { lobby: true } : {}),
  });
  const client = new MeetClient({
    url: resolveWsUrl(request.apiBaseUrl, session.wsPath),
    mediaAdapter: createWebMediaAdapter(),
    enableSimulcast: true,
    enableEncryption: true,
  });
  client.enterPrejoin(session.visitId);
  return { client, session, request };
}

export function App(): ReactNode {
  const [mode, setMode] = useState<ThemeMode>('light');
  const [visit, setVisit] = useState<ActiveVisit | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const theme = pulseCareThemes[mode];
  const themeMode = useMemo(() => ({ mode, setMode }), [mode]);

  const open = async (request: VisitRequest) => {
    setConnecting(true);
    setError(null);
    try {
      setVisit(await openVisit(request));
    } catch {
      setVisit(null);
      setError('The clinic server did not respond. Check that the API is running, then try again.');
    } finally {
      setConnecting(false);
    }
  };

  // Each visit owns its client: release it when switching visits or leaving the page
  useEffect(() => {
    if (!visit) return;
    return () => void visit.client.destroy();
  }, [visit]);

  const plugins = useMemo<readonly MeetingPlugin[]>(
    () =>
      visit
        ? [
            createTelemedConsentPlugin(),
            patientChartPlugin,
            ePrescriptionPlugin,
            createVitalsPlugin(),
            createVisitWrapUpPlugin({ onClose: () => setVisit(null) }),
          ]
        : [],
    [visit],
  );

  const metadata = useMemo(() => {
    if (!visit) return undefined;
    const { session, request } = visit;
    return {
      visitId: session.visitId,
      role: session.role,
      apiBaseUrl: request.apiBaseUrl,
      authToken: session.token,
      patientChart: request.appointment
        ? { ...session.visit.patientChart, chiefComplaint: request.appointment.reason }
        : session.visit.patientChart,
    };
  }, [visit]);

  const joinOptions = useMemo(
    () => (visit ? { roomId: visit.session.visitId, token: visit.session.token } : undefined),
    [visit],
  );

  return (
    <ThemeModeContext.Provider value={themeMode}>
      <div className="tm-app" style={getMeetThemeStyle(theme)}>
        {visit ? (
          <MeetingScreen
            key={visit.session.token}
            client={visit.client}
            title={visit.request.appointment?.title ?? visit.session.visit.title}
            theme={theme}
            brand={pulseCareBrand}
            labels={pulseCareLabels}
            formatters={pulseCareFormatters}
            roleLabels={pulseCareRoleLabels}
            plugins={plugins}
            metadata={metadata}
            joinOptions={joinOptions}
            onRejoin={() => void open(visit.request)}
          />
        ) : (
          <Launcher connecting={connecting} error={error} onOpen={(request) => void open(request)} />
        )}
      </div>
    </ThemeModeContext.Provider>
  );
}
