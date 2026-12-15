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

  function TelehealthConsentCard(_props: PluginComponentProps): ReactNode {
    const accepted = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

    return (
      <label className="tm-consent" data-telemed-consent="true">
        <input
          type="checkbox"
          checked={accepted}
          onChange={(ev) => store.setAccepted(ev.target.checked)}
          data-consent-checkbox="true"
        />
        <span>
          <strong>I consent to a telehealth visit</strong>
          <span className="tm-note">
            Care by video has limits compared with an exam in person, and you can stop at any time.
            The visit is recorded only if everyone agrees.
          </span>
        </span>
      </label>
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
            reason: 'Tick the telehealth consent box to join the consultation.',
          };
        }
        return { allow: true };
      },
    },
  };
}

export const telemedConsentPlugin = createTelemedConsentPlugin();
