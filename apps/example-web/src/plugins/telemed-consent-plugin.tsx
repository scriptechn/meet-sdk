import { useSyncExternalStore, type ReactNode } from 'react';
import type { MeetingPlugin, PluginComponentProps } from '@scriptechn/meet-web';

export const TELEMED_CONSENT_PLUGIN_ID = 'telemed:consent';

class ConsentStore {
  private accepted = false;
  private readonly listeners = new Set<() => void>();

  readonly getSnapshot = (): boolean => this.accepted;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  setAccepted(next: boolean): void {
    if (this.accepted === next) return;
    this.accepted = next;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

/**
 * Custom Telemedicine Plugin #4: `prejoin.content` Telehealth Informed Consent
 * checkbox paired with a `beforeJoin` guard that blocks joining until checked!
 */
export function createTelemedConsentPlugin(): MeetingPlugin & {
  resetConsent: () => void;
} {
  const store = new ConsentStore();

  function TelehealthConsentCard({ ctx }: PluginComponentProps): ReactNode {
    const accepted = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const visitId = String(ctx.metadata.visitId ?? ctx.state.roomId ?? 'visit-101');
    const role = String(ctx.metadata.role ?? 'participant');

    return (
      <div className="tm-consent-card" data-telemed-consent="true">
        <div className="tm-consent-card__header">
          <strong>Telehealth Informed Consent</strong>
          <span className="meet-pill meet-pill--muted">{visitId}</span>
        </div>
        <p className="tm-consent-card__body">
          You are joining an encrypted clinical consultation as <strong>{role}</strong>. Media and
          chat are encrypted in transit; clinical recording requires explicit consent from all
          participants before capture begins.
        </p>
        <label className="tm-consent-card__checkbox">
          <input
            type="checkbox"
            checked={accepted}
            onChange={(ev) => store.setAccepted(ev.target.checked)}
            data-consent-checkbox="true"
          />
          <span>
            I acknowledge and consent to participate in this telehealth video consultation.
          </span>
        </label>
      </div>
    );
  }

  return {
    id: TELEMED_CONSENT_PLUGIN_ID,
    resetConsent: () => store.setAccepted(false),
    slots: {
      'prejoin.content': [
        {
          id: 'telehealth-consent-checkbox',
          order: 1,
          component: TelehealthConsentCard,
        },
      ],
    },
    guards: {
      beforeJoin: () => {
        if (!store.getSnapshot()) {
          return {
            allow: false,
            reason:
              'Please check the Telehealth Informed Consent box before joining the consultation.',
          };
        }
        return { allow: true };
      },
    },
  };
}

export const telemedConsentPlugin = createTelemedConsentPlugin();
