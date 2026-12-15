import type { ReactNode } from 'react';

/** Clinic-specific icons, drawn to the same 24px grid and 1.75px stroke as the SDK set. */
function Svg({ size = 20, children }: { readonly size?: number; readonly children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const ChartIcon = ({ size }: { readonly size?: number }) => (
  <Svg size={size}>
    <rect x="5" y="4.5" width="14" height="16.5" rx="2.5" />
    <path d="M9 4.5V4a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 4v.5a1.5 1.5 0 0 1-1.5 1.5h-3A1.5 1.5 0 0 1 9 4.5Z" />
    <path d="M12 10v6M9 13h6" />
  </Svg>
);

export const PillIcon = ({ size }: { readonly size?: number }) => (
  <Svg size={size}>
    <rect x="1.6" y="7.5" width="20.8" height="9" rx="4.5" transform="rotate(-45 12 12)" />
    <path d="m8.8 8.8 6.4 6.4" />
  </Svg>
);

export const HeartIcon = ({ size }: { readonly size?: number }) => (
  <Svg size={size}>
    <path d="M12 20.5C6.5 16.6 3 13.4 3 9.3A4.8 4.8 0 0 1 12 6.8a4.8 4.8 0 0 1 9 2.5c0 4.1-3.5 7.3-9 11.2Z" />
  </Svg>
);

export const SunIcon = ({ size }: { readonly size?: number }) => (
  <Svg size={size}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
  </Svg>
);

export const MoonIcon = ({ size }: { readonly size?: number }) => (
  <Svg size={size}>
    <path d="M20.5 14.2A8.7 8.7 0 0 1 9.8 3.5a8.7 8.7 0 1 0 10.7 10.7Z" />
  </Svg>
);
