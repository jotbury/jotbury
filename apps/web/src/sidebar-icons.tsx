import type { SVGProps } from 'react';

function Svg({
  children,
  size = 16,
  ...props
}: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export function StarIcon({ size = 15, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <Svg size={size}>
      <path
        d="M10 2.8l2.2 4.5 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5-3.6-3.5 5-.7L10 2.8z"
        fill={filled ? 'currentColor' : 'none'}
      />
    </Svg>
  );
}

export function ChevronRightIcon({ size = 13 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M7.5 5.5L12 10l-4.5 4.5" />
    </Svg>
  );
}

export function LockRestrictedIcon({ size = 12 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="4.5" y="9" width="11" height="7.5" rx="2" />
      <path d="M7 9V6.8a3 3 0 0 1 6 0V9" />
    </Svg>
  );
}

export function DuplicateIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="7" y="7" width="9" height="9" rx="1.5" />
      <path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7" />
    </Svg>
  );
}

export function GripIcon({ size = 12 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="7.5" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="7.5" cy="10" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="10" r="1" fill="currentColor" stroke="none" />
      <circle cx="7.5" cy="14" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="14" r="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function SearchIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="9" cy="9" r="5" />
      <path d="M13 13l4 4" />
    </Svg>
  );
}

export function SettingsIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="10" cy="10" r="2.8" />
      <path d="M10 2.5V5M10 15v2.5M2.5 10H5M15 10h2.5M4.7 4.7l1.8 1.8M13.5 13.5l1.8 1.8M15.3 4.7l-1.8 1.8M6.5 13.5l-1.8 1.8" />
    </Svg>
  );
}
