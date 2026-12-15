import { useSyncExternalStore, type ReactNode } from 'react';
import type {
  MeetingPlugin,
  PluginComponentProps,
  VideoTileSlotExtra,
} from '@scriptechn/meet-web';

export const VITALS_PLUGIN_ID = 'telemed:vitals';
export const VITALS_UPDATE_TOPIC = 'vitals.update';

export interface PatientVitals {
  readonly hr: number;
  readonly spo2: number;
  readonly bpSys: number;
  readonly bpDia: number;
  readonly updatedAt: number;
  readonly encrypted: boolean;
}

class VitalsStore {
  private snapshot: PatientVitals = {
    hr: 74,
    spo2: 99,
    bpSys: 124,
    bpDia: 80,
    updatedAt: Date.now(),
    encrypted: false,
  };
  private readonly listeners = new Set<() => void>();

  readonly getSnapshot = (): PatientVitals => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  set(next: PatientVitals): void {
    this.snapshot = next;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

function generateNextVitals(prev: PatientVitals): Omit<PatientVitals, 'encrypted'> {
  const clamp = (val: number, min: number, max: number) => Math.max(min, Math.min(max, val));
  const delta = (range: number) => Math.round((Math.random() - 0.5) * range * 2);
  return {
    hr: clamp(prev.hr + delta(4), 58, 112),
    spo2: clamp(prev.spo2 + delta(1), 95, 100),
    bpSys: clamp(prev.bpSys + delta(5), 108, 148),
    bpDia: clamp(prev.bpDia + delta(3), 68, 94),
    updatedAt: Date.now(),
  };
}

/**
 * Custom Telemedicine Plugin #3: `tile.badge` live vitals overlay showing
 * HR / SpO2 / BP on the Patient's video tile, updated in real time over encrypted
 * plugin messages (`ctx.messages.send` / `ctx.messages.on`).
 */
export function createVitalsPlugin(): MeetingPlugin {
  const store = new VitalsStore();

  function PatientVitalsTileBadge({ extra }: PluginComponentProps): ReactNode {
    const vitals = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const tile = extra as Partial<VideoTileSlotExtra> | undefined;

    // Show ONLY on the Patient's camera tile (never on Doctor or screen share)
    if (tile?.role !== 'patient' || tile.isScreenShare) {
      return null;
    }

    return (
      <div
        className="tm-vitals-pill"
        title={
          vitals.encrypted
            ? 'Live patient vitals (encrypted via AES-256-GCM)'
            : 'Live patient vitals'
        }
        data-telemed-vitals="true"
      >
        <span className="tm-vitals-pill__metric">
          <span className="tm-vitals-pill__dot" aria-hidden="true" />
          HR <strong>{vitals.hr}</strong>
        </span>
        <span className="tm-vitals-pill__sep">·</span>
        <span className="tm-vitals-pill__metric">
          SpO2 <strong>{vitals.spo2}%</strong>
        </span>
        <span className="tm-vitals-pill__sep">·</span>
        <span className="tm-vitals-pill__metric">
          BP <strong>{vitals.bpSys}/{vitals.bpDia}</strong>
        </span>
      </div>
    );
  }

  return {
    id: VITALS_PLUGIN_ID,
    setup: (ctx) => {
      return ctx.messages.on<Partial<PatientVitals>>(
        VITALS_PLUGIN_ID,
        VITALS_UPDATE_TOPIC,
        (ev) => {
          const p = ev.payload;
          if (!p || typeof p.hr !== 'number') return;
          store.set({
            hr: p.hr,
            spo2: typeof p.spo2 === 'number' ? p.spo2 : 99,
            bpSys: typeof p.bpSys === 'number' ? p.bpSys : 120,
            bpDia: typeof p.bpDia === 'number' ? p.bpDia : 80,
            updatedAt: ev.sentAt,
            encrypted: ev.encrypted,
          });
        },
      );
    },
    toolbar: [
      {
        id: 'send-vitals',
        label: 'Pulse Vitals Update',
        placement: 'overflow',
        order: 10,
        visible: (ctx) => ctx.state.me?.role === 'patient',
        onPress: async (ctx) => {
          const next = generateNextVitals(store.getSnapshot());
          store.set({ ...next, encrypted: ctx.state.encryptionActive });
          await ctx.messages.send(VITALS_PLUGIN_ID, VITALS_UPDATE_TOPIC, next);
        },
      },
    ],
    slots: {
      'tile.badge': [
        {
          id: 'patient-vitals-badge',
          order: 1,
          component: PatientVitalsTileBadge,
        },
      ],
    },
  };
}

export const vitalsPlugin: MeetingPlugin = createVitalsPlugin();
