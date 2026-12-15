import type { ReactNode } from 'react';
import type { MeetingPlugin, PluginComponentProps } from '@scriptechn/meet-web';
import type { PatientChart } from '../api.js';

export const PATIENT_CHART_PLUGIN_ID = 'telemed:patient-chart';

function PatientChartPanel({ ctx }: PluginComponentProps): ReactNode {
  const chart = ctx.metadata.patientChart as PatientChart | undefined;

  if (!chart) {
    return (
      <div className="tm-panel">
        <p className="tm-muted">Patient chart metadata not loaded for this visit.</p>
      </div>
    );
  }

  return (
    <div className="tm-panel" data-telemed-panel="patient-chart">
      <div className="tm-chart-header">
        <div>
          <h3 className="tm-chart-header__name">{chart.patientName}</h3>
          <span className="tm-muted">
            {chart.mrn} · {chart.age}y {chart.sex}
          </span>
        </div>
        <span className="meet-pill meet-pill--muted">EHR Sync</span>
      </div>

      <div className="tm-section">
        <h4 className="tm-section__title">Chief Complaint</h4>
        <p className="tm-chart-complaint">{chart.chiefComplaint}</p>
      </div>

      <div className="tm-section">
        <h4 className="tm-section__title">Allergies ({chart.allergies.length})</h4>
        <ul className="tm-list">
          {chart.allergies.map((allergy) => (
            <li key={allergy.substance} className="tm-card-item">
              <div className="tm-card-item__top">
                <strong>{allergy.substance}</strong>
                <span
                  className={`meet-pill ${
                    allergy.severity === 'severe'
                      ? 'tm-pill--danger'
                      : allergy.severity === 'moderate'
                        ? 'meet-pill--warning'
                        : 'meet-pill--muted'
                  }`}
                >
                  {allergy.severity}
                </span>
              </div>
              <span className="tm-muted">{allergy.reaction}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="tm-section">
        <h4 className="tm-section__title">Active Medications ({chart.medications.length})</h4>
        <ul className="tm-list">
          {chart.medications.map((med) => (
            <li key={`${med.name}:${med.dosage}`} className="tm-card-item">
              <div className="tm-card-item__top">
                <strong>{med.name}</strong>
                <span className="meet-chip">{med.dosage}</span>
              </div>
              <span className="tm-muted">
                {med.frequency} · Since {med.startedAt}
              </span>
            </li>
          ))}
        </ul>
      </div>

      <div className="tm-section">
        <h4 className="tm-section__title">Recent Labs</h4>
        <table className="tm-labs-table">
          <thead>
            <tr>
              <th>Test</th>
              <th>Result</th>
              <th>Ref</th>
            </tr>
          </thead>
          <tbody>
            {chart.recentLabs.map((lab) => (
              <tr key={lab.testName}>
                <td>
                  <div>{lab.testName}</div>
                  <div className="tm-labs-table__date">{lab.collectedAt}</div>
                </td>
                <td className={lab.flag && lab.flag !== 'normal' ? 'tm-lab-abnormal' : ''}>
                  {lab.value}
                </td>
                <td className="tm-muted">{lab.referenceRange}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
      placement: 'primary',
      order: 35,
      visible: (ctx) => ctx.state.me?.role === 'doctor',
      active: (ctx) => ctx.commands.activePanelId === 'patient-chart',
      onPress: (ctx) => ctx.commands.togglePanel('patient-chart'),
    },
  ],
};
