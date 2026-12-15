import { useEffect, useState, type ReactNode } from 'react';
import {
  SparklesIcon,
  type MeetingPlugin,
  type PluginComponentProps,
} from '@scriptechn/meet-web';
import { fetchOrSimulateSummary, type SoapNoteSummary } from '../api.js';
import { ThemeToggle } from '../ThemeToggle.js';

const SECTIONS = [
  ['Subjective', 'subjective'],
  ['Objective', 'objective'],
  ['Assessment', 'assessment'],
  ['Plan', 'plan'],
] as const;

function SoapSummary({ ctx }: PluginComponentProps): ReactNode {
  const apiBaseUrl = String(ctx.metadata.apiBaseUrl ?? '');
  const visitId = String(ctx.metadata.visitId ?? '');
  const authToken = typeof ctx.metadata.authToken === 'string' ? ctx.metadata.authToken : undefined;
  const [summary, setSummary] = useState<SoapNoteSummary | null>(null);
  const [generating, setGenerating] = useState(false);
  const [failed, setFailed] = useState(false);

  // A recorded visit may already have a note by the time the call ends
  useEffect(() => {
    let active = true;
    void fetchOrSimulateSummary(apiBaseUrl, visitId, false, authToken)
      .then((note) => active && setSummary(note))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [apiBaseUrl, visitId, authToken]);

  const generate = async () => {
    setGenerating(true);
    setFailed(false);
    try {
      const note = await fetchOrSimulateSummary(apiBaseUrl, visitId, true, authToken);
      setSummary(note);
      setFailed(note === null);
    } catch {
      setFailed(true);
    } finally {
      setGenerating(false);
    }
  };

  return (
    <section className="tm-soap" aria-busy={generating} data-telemed-soap={summary ? 'ready' : 'empty'}>
      <header className="tm-soap__header">
        <h2>Clinical SOAP note</h2>
        {summary?.provider === 'mock' && (
          <span className="meet-pill meet-pill--muted">Sample transcript</span>
        )}
      </header>

      {summary ? (
        <>
          <dl className="tm-soap__note">
            {SECTIONS.map(([label, key]) => (
              <div key={key}>
                <dt>{label}</dt>
                <dd>{summary[key]}</dd>
              </div>
            ))}
          </dl>
          <p className="tm-note">Drafted by AI from the visit transcript. Review it before signing.</p>
        </>
      ) : (
        <>
          <p className="tm-note">
            Recorded visits get a drafted note here once the transcript is ready. This visit has none
            yet, so you can preview one from a sample transcript.
          </p>
          {failed && (
            <div className="meet-inline-error" role="alert">
              The note could not be generated. Check that the clinic server is running, then try again.
            </div>
          )}
          <button
            type="button"
            className="meet-btn meet-btn--subtle"
            disabled={generating}
            data-action="generate-soap"
            onClick={() => void generate()}
          >
            <SparklesIcon size={18} />
            {generating ? 'Generating…' : 'Generate Sample SOAP Summary'}
          </button>
        </>
      )}
    </section>
  );
}

/** Theme switch in the call header, plus the post-call note and the way back to the schedule. */
export function createVisitWrapUpPlugin({ onClose }: { readonly onClose: () => void }): MeetingPlugin {
  return {
    id: 'telemed:visit-wrap-up',
    slots: {
      'header.end': [{ id: 'theme-toggle', order: 50, component: ThemeToggle }],
      postcall: [
        { id: 'soap-summary', order: 1, component: SoapSummary },
        {
          id: 'back-to-schedule',
          order: 2,
          component: () => (
            <button type="button" className="meet-btn tm-back" onClick={onClose}>
              Back to today's visits
            </button>
          ),
        },
      ],
    },
  };
}
