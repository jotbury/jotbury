// Icons for the share popover. Inline SVG only (no emoji); stroke follows the
// currentColor convention of icons.tsx.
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

export function UserPlusIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="8" cy="7" r="3" />
      <path d="M3 16.5c0-2.8 2.2-5 5-5s5 2.2 5 5" />
      <path d="M15.5 6v4" />
      <path d="M13.5 8h4" />
    </Svg>
  );
}

export function CopyIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="7.5" y="7.5" width="9" height="9" rx="1.5" />
      <path d="M12.5 4.5H6A1.5 1.5 0 0 0 4.5 6v6.5" />
    </Svg>
  );
}

export function CheckIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4.5 10.5l3.5 3.5 7.5-8" />
    </Svg>
  );
}

export function LinkIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M8 12l4-4" />
      <path d="M7.5 9.5l-2 2a3.54 3.54 0 0 0 5 5l2-2" />
      <path d="M12.5 10.5l2-2a3.54 3.54 0 0 0-5-5l-2 2" />
    </Svg>
  );
}

export function GlobeIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M3.5 10h13" />
      <path d="M10 3.5c1.8 1.8 1.8 11.2 0 13" />
      <path d="M10 3.5c-1.8 1.8-1.8 11.2 0 13" />
    </Svg>
  );
}

export function LockIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="5" y="9.5" width="10" height="7" rx="1.5" />
      <path d="M7.5 9.5V7a2.5 2.5 0 0 1 5 0v2.5" />
    </Svg>
  );
}

export function UsersIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="7.5" cy="7.5" r="2.75" />
      <path d="M3 15.5c0-2.5 2-4.5 4.5-4.5s4.5 2 4.5 4.5" />
      <circle cx="14.25" cy="8.5" r="2.25" />
      <path d="M15 11.3c1.7.6 3 2.1 3 4.2" />
    </Svg>
  );
}

export function FolderIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M3 6a1.5 1.5 0 0 1 1.5-1.5h3L9.5 7h6A1.5 1.5 0 0 1 17 8.5V14a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14V6z" />
    </Svg>
  );
}
