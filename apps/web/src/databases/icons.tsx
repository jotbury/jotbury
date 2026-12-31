import type { PropertyType, ViewType } from '@jotbury/shared';

type IconProps = { size?: number; className?: string };

const base = (size: number, className?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true as const,
  className,
});

export function DatabaseIcon({ size = 16, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <ellipse cx="8" cy="3.5" rx="5.5" ry="2" />
      <path d="M2.5 3.5v9c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2v-9" />
      <path d="M2.5 8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2" />
    </svg>
  );
}

export function TableViewIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M2 6h12M2 9.5h12M6.5 6v7.5" />
    </svg>
  );
}

export function BoardViewIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="2" y="2.5" width="3.2" height="10" rx="1" />
      <rect x="6.4" y="2.5" width="3.2" height="7" rx="1" />
      <rect x="10.8" y="2.5" width="3.2" height="11" rx="1" />
    </svg>
  );
}

export function TimelineViewIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M2.5 4.5h5M5.5 8h6M4 11.5h5.5" strokeWidth="2" />
      <path d="M2 2.5v11" strokeWidth="1.2" />
    </svg>
  );
}

export function CalendarViewIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="2" y="3" width="12" height="11" rx="1.5" />
      <path d="M2 6.5h12M5 1.75V4M11 1.75V4" />
    </svg>
  );
}

export function ListViewIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M5.5 4h8M5.5 8h8M5.5 12h8" />
      <circle cx="2.75" cy="4" r="0.75" fill="currentColor" stroke="none" />
      <circle cx="2.75" cy="8" r="0.75" fill="currentColor" stroke="none" />
      <circle cx="2.75" cy="12" r="0.75" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function GalleryViewIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="2" y="2.5" width="5" height="4.8" rx="1" />
      <rect x="9" y="2.5" width="5" height="4.8" rx="1" />
      <rect x="2" y="8.8" width="5" height="4.8" rx="1" />
      <rect x="9" y="8.8" width="5" height="4.8" rx="1" />
    </svg>
  );
}

export function ViewTypeIcon({ type, size = 14, className }: { type: ViewType; size?: number; className?: string }) {
  switch (type) {
    case 'table':
      return <TableViewIcon size={size} className={className} />;
    case 'board':
      return <BoardViewIcon size={size} className={className} />;
    case 'timeline':
      return <TimelineViewIcon size={size} className={className} />;
    case 'calendar':
      return <CalendarViewIcon size={size} className={className} />;
    case 'list':
      return <ListViewIcon size={size} className={className} />;
    case 'gallery':
      return <GalleryViewIcon size={size} className={className} />;
  }
}

export function FilterIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M2 3.5h12l-4.5 5v4l-3 1.5v-5.5L2 3.5z" />
    </svg>
  );
}

export function SortIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M5 3v10M2.75 10.5L5 13l2.25-2.5M11 13V3M8.75 5.5L11 3l2.25 2.5" />
    </svg>
  );
}

export function GroupIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="2" y="2.5" width="12" height="4" rx="1" />
      <rect x="2" y="9.5" width="12" height="4" rx="1" />
    </svg>
  );
}

export function EyeIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </svg>
  );
}

export function ColorIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M8 2.2C8 2.2 3.5 7 3.5 10a4.5 4.5 0 009 0C12.5 7 8 2.2 8 2.2z" />
    </svg>
  );
}

export function SearchIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </svg>
  );
}

export function PlusIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

export function ChevronDownIcon({ size = 12, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

export function ChevronLeftIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M10 3.5L5.5 8 10 12.5" />
    </svg>
  );
}

export function ChevronRightIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M6 3.5L10.5 8 6 12.5" />
    </svg>
  );
}

export function MoreIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function DragHandleIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="5.5" cy="4" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="10.5" cy="4" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="5.5" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="10.5" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="5.5" cy="12" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="10.5" cy="12" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ExpandIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M9.5 2.5h4v4M13.5 2.5l-4.5 4.5M6.5 13.5h-4v-4M2.5 13.5L7 9" />
    </svg>
  );
}

export function CloseIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

export function TrashIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M3 4.5h10M6 4.5V3a1 1 0 011-1h2a1 1 0 011 1v1.5M4.5 4.5l.7 8.5a1 1 0 001 .9h3.6a1 1 0 001-.9l.7-8.5" />
    </svg>
  );
}

export function CheckIcon({ size = 13, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M3 8.5l3.2 3.2L13 4.5" />
    </svg>
  );
}

export function TemplateIcon({ size = 15, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="2" y="2" width="12" height="12" rx="2" />
      <path d="M2 6h12M6.5 6v8" />
    </svg>
  );
}

export function ExternalLinkIcon({ size = 13, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M9.5 2.5h4v4M13.5 2.5l-6 6M6.5 4H3.5a1 1 0 00-1 1v7.5a1 1 0 001 1H11a1 1 0 001-1v-3" />
    </svg>
  );
}

export function CopyIcon({ size = 13, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V4a1.5 1.5 0 00-1.5-1.5H4A1.5 1.5 0 002.5 4v5A1.5 1.5 0 004 10.5h1.5" />
    </svg>
  );
}

export function PropertyTypeIcon({
  type,
  size = 13,
  className,
}: {
  type: PropertyType;
  size?: number;
  className?: string;
}) {
  switch (type) {
    case 'title':
      return (
        <svg {...base(size, className)}>
          <path d="M3 3.5h10M8 3.5v9.5" />
        </svg>
      );
    case 'text':
      return (
        <svg {...base(size, className)}>
          <path d="M2.5 4h11M2.5 8h11M2.5 12h7" />
        </svg>
      );
    case 'number':
      return (
        <svg {...base(size, className)}>
          <path d="M6 2.5L4.5 13.5M11.5 2.5L10 13.5M2.5 6h11M2 10h11" />
        </svg>
      );
    case 'select':
      return (
        <svg {...base(size, className)}>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M5.75 7.25L8 9.5l2.25-2.25" />
        </svg>
      );
    case 'multi_select':
      return (
        <svg {...base(size, className)}>
          <path d="M3 5h10M3 8.5h10M3 12h6" />
        </svg>
      );
    case 'status':
      return (
        <svg {...base(size, className)}>
          <circle cx="8" cy="8" r="5.5" strokeDasharray="3 2" />
          <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'date':
      return <CalendarViewIcon size={size} className={className} />;
    case 'person':
    case 'created_by':
    case 'last_edited_by':
      return (
        <svg {...base(size, className)}>
          <circle cx="8" cy="5.5" r="2.5" />
          <path d="M3 13.5c.6-2.5 2.5-3.8 5-3.8s4.4 1.3 5 3.8" />
        </svg>
      );
    case 'checkbox':
      return (
        <svg {...base(size, className)}>
          <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
          <path d="M5.2 8.2l1.9 1.9 3.8-4.1" />
        </svg>
      );
    case 'url':
      return (
        <svg {...base(size, className)}>
          <path d="M6.5 9.5l3-3M5 7.5L3.5 9a2.5 2.5 0 003.5 3.5L8.5 11M11 8.5L12.5 7A2.5 2.5 0 009 3.5L7.5 5" />
        </svg>
      );
    case 'email':
      return (
        <svg {...base(size, className)}>
          <rect x="2" y="3.5" width="12" height="9" rx="1.5" />
          <path d="M2.5 4.5L8 8.8l5.5-4.3" />
        </svg>
      );
    case 'relation':
      return (
        <svg {...base(size, className)}>
          <path d="M4.5 11.5l7-7M6.5 4.5h5v5" />
        </svg>
      );
    case 'phone':
      return (
        <svg {...base(size, className)}>
          <path d="M4 3.5h2.5l1.2 3-1.7 1.3a9 9 0 003.2 3.2l1.3-1.7 3 1.2v2.5a1.3 1.3 0 01-1.4 1.3A11.5 11.5 0 012.7 4.9 1.3 1.3 0 014 3.5z" />
        </svg>
      );
    case 'files':
      return (
        <svg {...base(size, className)}>
          <path d="M9.5 2.5H4.5a1 1 0 00-1 1v9a1 1 0 001 1h7a1 1 0 001-1v-7L9.5 2.5z" />
          <path d="M9.5 2.5v3h3" />
        </svg>
      );
    case 'formula':
      return (
        <svg {...base(size, className)}>
          <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
          <path d="M6 6.2c1.6 0 1.6 1.6 0 1.6h-1.4c-1.6 0-1.6 3.4 0 3.4H10M8.5 5.5v7" />
        </svg>
      );
    case 'autonumber':
      return (
        <svg {...base(size, className)}>
          <path d="M4 11.5L6.5 5M8.5 5.5L7 12M3.5 8.5h5.5M2.5 11.5h5.5" />
          <path d="M11 5.5v6.5M11 5.5c1.8 0 2.5.8 2.5 1.9" />
        </svg>
      );
    case 'rollup':
      return (
        <svg {...base(size, className)}>
          <circle cx="7" cy="7" r="4" />
          <path d="M10 10l3.5 3.5M7 5v2l1.5 1" />
        </svg>
      );
    case 'created_time':
    case 'last_edited_time':
      return (
        <svg {...base(size, className)}>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3l2 1.5" />
        </svg>
      );
  }
}
