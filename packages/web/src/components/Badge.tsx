import type { ReactNode } from 'react';
import type { BadgeValue } from '@scriptechn/meet-react-core';
import { cx } from '../utils.js';

/** Count badge. `true` renders a plain dot; `null`, `undefined` and `false` render nothing. */
export function Badge({
  value,
  className,
  itemId,
}: {
  readonly value: BadgeValue;
  readonly className?: string;
  readonly itemId?: string;
}): ReactNode {
  if (value === null || value === undefined || value === false) return null;
  return (
    <span
      className={cx('meet-badge', value === true && 'meet-badge--dot', className)}
      data-toolbar-badge={itemId}
    >
      {value === true ? '' : String(value)}
    </span>
  );
}
