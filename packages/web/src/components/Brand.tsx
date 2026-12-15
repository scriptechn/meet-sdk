import type { ReactNode } from 'react';
import { formatMeetLabel } from '../theme.js';
import { useMeetUi } from './MeetUi.js';

/** Logo and, optionally, the brand name. Renders nothing when the host set neither. */
export function BrandMark({ showName = false }: { readonly showName?: boolean }): ReactNode {
  const { brand } = useMeetUi();
  if (!brand.logo && !(showName && brand.name)) return null;
  return (
    <span className="meet-brand" data-meet-brand={brand.name}>
      {brand.logo && (
        <span
          className="meet-brand__logo"
          role={brand.name && !showName ? 'img' : undefined}
          aria-label={showName ? undefined : brand.name}
        >
          {brand.logo}
        </span>
      )}
      {showName && brand.name && <span className="meet-brand__name">{brand.name}</span>}
    </span>
  );
}

export function PoweredBy(): ReactNode {
  const { brand, labels } = useMeetUi();
  if (!brand.showPoweredBy || !brand.name) return null;
  return (
    <p className="meet-powered-by">{formatMeetLabel(labels.poweredBy, { brand: brand.name })}</p>
  );
}
