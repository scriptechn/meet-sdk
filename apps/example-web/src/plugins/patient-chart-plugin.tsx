import type { ReactNode } from 'react';
import type { MeetingPlugin, PluginComponentProps } from '@scriptechn/meet-web';
import type { PatientChart } from '../api.js';
import { ChartIcon } from '../icons.js';

export const PATIENT_CHART_PLUGIN_ID = 'telemed:patient-chart';

function formatDate(isoDate: string): string {
  // Parsed as local time: a bare ISO date is UTC midnight, which is the day before in the Americas
  return new Date(`${isoDate}T00:00`).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function PatientChartPanel({ ctx }: PluginComponentProps): ReactNode {
  const chart = ctx.metadata.patientChart as PatientChart | undefined;

  if (!chart) {
    return (
      <div className="tm-panel">
        <p className="tm-note">No chart is linked to this visit.</p>
      </div>
    );
  }

  return (
    <div className="tm-panel" data-telemed-panel="patient-chart">
      <header className="tm-patient">
        <h3>{chart.patientName}</h3>
        <dl>
          <div>
            <dt>Age</dt>
            <dd>{chart.age}</dd>
          </div>
          <div>
            <dt>Sex</dt>
            <dd>{chart.sex}</dd>
          </div>
          <div>
            <dt>Record</dt>
            <dd>{chart.mrn}</dd>
          </div>
        </dl>
      </header>

      <section className="tm-section">
        <h4>Allergies</h4>
        {chart.allergies.length === 0 ? (
          <p className="tm-note">None recorded.</p>
        ) : (
          <ul className="tm-allergies">
            {chart.allergies.map((allergy) => (
              <li key={allergy.substance} data-severity={allergy.severity}>
                <strong>{allergy.substance}</strong>
                <span>
                  {allergy.severity}, {allergy.reaction.toLowerCase()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="tm-section">
        <h4>Reason for visit</h4>
        <p>{chart.chiefComplaint}</p>
      </section>

      <section className="tm-section">
        <h4>Active medications</h4>
        <ul className="tm-rows">
          {chart.medications.map((med) => (
            <li key={`${med.name}:${med.dosage}`}>
              <div>
                <strong>{med.name}</strong> {med.dosage}
              </div>
              <span className="tm-note">
                {med.frequency}, since {formatDate(med.startedAt)}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="tm-section">
        <h4>Recent labs</h4>
        <table className="tm-labs">
          <thead>
            <tr>
              <th scope="col">Test</th>
              <th scope="col">Result</th>
              <th scope="col">Reference</th>
            </tr>
          </thead>
          <tbody>
            {chart.recentLabs.map((lab) => {
              const abnormal = lab.flag === 'high' || lab.flag === 'low' ? lab.flag : null;
              return (
                <tr key={lab.testName}>
                  <th scope="row">
                    {lab.testName}
                    <span className="tm-note">{formatDate(lab.collectedAt)}</span>
                  </th>
                  <td data-flag={abnormal ?? undefined}>
                    {lab.value}
                    {abnormal && <span>{abnormal === 'high' ? 'High' : 'Low'}</span>}
                  </td>
                  <td className="tm-note">{lab.referenceRange}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}

/**
 * Custom Telemedicine Plugin #2: Doctor-only resizable side drawer (`width: 420`)
 * displaying patient allergies, active medications, and recent lab results.
 */
export const patientChartPlugin: MeetingPlugin = {
  id: PATIENT_CHART_PLUGIN_ID,
  panels: [
    {
      id: 'patient-chart',
      title: 'Patient Chart',
      width: 420,
      keepMounted: true,
      order: 5,
      visible: (ctx) => ctx.state.me?.role === 'doctor',
      component: PatientChartPanel,
    },
  ],
  toolbar: [
    {
      id: 'patient-chart',
      label: 'Patient Chart',
      icon: () => <ChartIcon />,
      placement: 'primary',
      order: 35,
      visible: (ctx) => ctx.state.me?.role === 'doctor',
      active: (ctx) => ctx.commands.activePanelId === 'patient-chart',
      onPress: (ctx) => ctx.commands.togglePanel('patient-chart'),
    },
  ],
};
