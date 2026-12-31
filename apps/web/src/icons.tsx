import type { SVGProps } from 'react';

function Svg({
  children,
  size = 20,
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

export function SparkleIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M10 2.5l1.6 4.4L16 8.5l-4.4 1.6L10 14.5l-1.6-4.4L4 8.5l4.4-1.6L10 2.5z" />
      <path d="M15.5 13.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8z" />
    </Svg>
  );
}

export function TextIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4 5.5h12" />
      <path d="M10 5.5v10" />
      <path d="M7.5 15.5h5" />
    </Svg>
  );
}

export function HeadingIcon({ level, size = 20 }: { level: 1 | 2 | 3 | 4; size?: number }) {
  return (
    <Svg size={size}>
      <path d="M3.5 5v10" />
      <path d="M9.5 5v10" />
      <path d="M3.5 10h6" />
      {level === 1 && <path d="M13 7.5l2-1.5v9" />}
      {level === 2 && <path d="M12.5 7.5a2 2 0 0 1 3.5 1.3c0 1.7-3.5 3.2-3.5 6.2h4" />}
      {level === 3 && (
        <path d="M12.5 7a2 2 0 0 1 3.5 1.3c0 1-1 1.7-2 1.7 1.2 0 2.2.8 2.2 2a2 2 0 0 1-3.7 1" />
      )}
      {level === 4 && (
        <>
          <path d="M15.5 6v9" />
          <path d="M15.5 6l-3 6h4.5" />
        </>
      )}
    </Svg>
  );
}

export function BulletListIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="4.5" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="4.5" cy="10" r="1" fill="currentColor" stroke="none" />
      <circle cx="4.5" cy="14" r="1" fill="currentColor" stroke="none" />
      <path d="M8 6h8" />
      <path d="M8 10h8" />
      <path d="M8 14h8" />
    </Svg>
  );
}

export function NumberedListIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M3.5 5.5l1-.7v3.2" />
      <path d="M3.5 12.2a1.2 1.2 0 0 1 2 .9c0 .9-2 1.7-2 2.9h2.2" />
      <path d="M8.5 6h8" />
      <path d="M8.5 10h8" />
      <path d="M8.5 14h8" />
    </Svg>
  );
}

export function TodoIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="3.5" y="3.5" width="13" height="13" rx="2.5" />
      <path d="M6.8 10.2l2.2 2.2 4.2-4.5" />
    </Svg>
  );
}

export function ToggleIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M7.5 5.5l5 4.5-5 4.5V5.5z" />
    </Svg>
  );
}

export function PageIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M5.5 3.5h6l3.5 3.5v9.5a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1z" />
      <path d="M11.5 3.5V7H15" />
    </Svg>
  );
}

export function CalloutIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="3" y="4.5" width="14" height="11" rx="2.5" />
      <path d="M10 8v2.5" />
      <circle cx="10" cy="12.8" r=".7" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function QuoteIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4.5 5v10" />
      <path d="M8 7.5h8" />
      <path d="M8 10.5h6" />
      <path d="M8 13.5h7" />
    </Svg>
  );
}

export function TableIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="3.5" y="4" width="13" height="12" rx="2" />
      <path d="M3.5 8.5h13" />
      <path d="M3.5 12.5h13" />
      <path d="M8.5 4v12" />
      <path d="M12.5 4v12" />
    </Svg>
  );
}

export function DividerIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M3.5 10h13" />
    </Svg>
  );
}

export function PageLinkIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M8.5 11.5l3-3" />
      <path d="M10.5 6.5l1.3-1.3a2.5 2.5 0 0 1 3.5 3.5L14 10" />
      <path d="M9.5 13.5l-1.3 1.3a2.5 2.5 0 0 1-3.5-3.5L6 10" />
    </Svg>
  );
}

export function ImageIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="3.5" y="4" width="13" height="12" rx="2" />
      <circle cx="7.5" cy="8" r="1.2" />
      <path d="M4.5 14l3.5-3.5 2.5 2.5 2-2 3 3" />
    </Svg>
  );
}

export function CodeIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M7.5 6.5L4 10l3.5 3.5" />
      <path d="M12.5 6.5L16 10l-3.5 3.5" />
      <path d="M11 5.5l-2 9" />
    </Svg>
  );
}

export function ShareIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M7 8.5H6a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 6 16.5h8a1.5 1.5 0 0 0 1.5-1.5v-5A1.5 1.5 0 0 0 14 8.5h-1" />
      <path d="M10 12V3.5" />
      <path d="M7.2 6.2L10 3.5l2.8 2.7" />
    </Svg>
  );
}

export function SendIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M10 15.5V4.5" />
      <path d="M5.5 9L10 4.5 14.5 9" />
    </Svg>
  );
}

export function ClockIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.5V10l2.5 1.5" />
    </Svg>
  );
}

export function TrashIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4.5 6h11" />
      <path d="M8 6V4.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V6" />
      <path d="M6 6l.7 9.2a1.2 1.2 0 0 0 1.2 1.1h4.2a1.2 1.2 0 0 0 1.2-1.1L14 6" />
      <path d="M8.5 9.2v4" />
      <path d="M11.5 9.2v4" />
    </Svg>
  );
}

export function RestoreIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4.5 9.5a5.5 5.5 0 1 1 1.6 3.9" />
      <path d="M4.5 5.5v4h4" />
    </Svg>
  );
}

export function CloseIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M5.5 5.5l9 9" />
      <path d="M14.5 5.5l-9 9" />
    </Svg>
  );
}


export function ChevronDownIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M5.5 7.5L10 12l4.5-4.5" />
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

export function UsersIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="7.5" cy="7" r="2.5" />
      <path d="M3 15.5c.6-2.5 2.4-4 4.5-4s3.9 1.5 4.5 4" />
      <circle cx="13.5" cy="7.5" r="2" />
      <path d="M13 11.7c1.8.2 3.3 1.4 3.8 3.8" />
    </Svg>
  );
}

export function LockIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="4.5" y="9" width="11" height="7.5" rx="2" />
      <path d="M7 9V6.8a3 3 0 0 1 6 0V9" />
    </Svg>
  );
}

export function LayersIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M10 3.5L3.5 7 10 10.5 16.5 7 10 3.5z" />
      <path d="M3.5 10.5L10 14l6.5-3.5" />
      <path d="M3.5 13.5L10 17l6.5-3.5" />
    </Svg>
  );
}

export function PlusIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M10 4.5v11" />
      <path d="M4.5 10h11" />
    </Svg>
  );
}

export function MoreHorizontalIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="5" cy="10" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="10" cy="10" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="15" cy="10" r="1.2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function CopyIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="7" y="7" width="9" height="9" rx="1.5" />
      <path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7" />
    </Svg>
  );
}

export function LogOutIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M8 4.5H5.5a1.5 1.5 0 0 0-1.5 1.5v8a1.5 1.5 0 0 0 1.5 1.5H8" />
      <path d="M12.5 7l3 3-3 3" />
      <path d="M15.5 10H8" />
    </Svg>
  );
}


export function CommentIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4 5.5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2H8.5L4.5 17v-3.2A2 2 0 0 1 4 12.4V5.5z" />
    </Svg>
  );
}

export function BellIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M15 13.5H5c.8-.9 1.5-2.1 1.5-4.5a3.5 3.5 0 0 1 7 0c0 2.4.7 3.6 1.5 4.5z" />
      <path d="M8.5 15.5a1.5 1.5 0 0 0 3 0" />
    </Svg>
  );
}

export function ReopenIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4.5 10a5.5 5.5 0 1 1 1.6 3.9" />
      <path d="M4.5 14.5v-4h4" />
    </Svg>
  );
}

export function EditIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M13.5 4.5l2 2-8.5 8.5-3 1 1-3 8.5-8.5z" />
    </Svg>
  );
}


export function ActivityIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M2.5 10h3l2-5 3.5 10 2-5h4.5" />
    </Svg>
  );
}

export function DownloadIcon({ size = 16 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M10 3.5v9" />
      <path d="M6.5 9.5L10 13l3.5-3.5" />
      <path d="M4 15.5h12" />
    </Svg>
  );
}

export function ComposeIcon({ size = 20 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M11 4.5H5.5a1.5 1.5 0 0 0-1.5 1.5v8.5A1.5 1.5 0 0 0 5.5 16H14a1.5 1.5 0 0 0 1.5-1.5V9" />
      <path d="M14.5 3.5l2 2-6.5 6.5-2.5.5.5-2.5 6.5-6.5z" />
    </Svg>
  );
}
