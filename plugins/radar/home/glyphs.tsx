// Inline Lucide glyphs (ISC license) for the shapes bb's host icon set does
// not promise to have. Each one draws at the size of its className, in
// currentColor, with Lucide's 2px stroke.
import type { ReactNode } from "react";

function Glyph({
  className,
  strokeWidth = 2,
  children,
  name,
}: {
  className?: string;
  strokeWidth?: number;
  children: ReactNode;
  name: string;
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      data-home-icon={name}
    >
      {children}
    </svg>
  );
}

type GlyphProps = { className?: string; strokeWidth?: number };

/** Lucide `inbox`: the tray. Also the rail icon. */
export function TrayGlyph(props: GlyphProps) {
  return (
    <Glyph name="tray" {...props}>
      <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </Glyph>
  );
}

/** Lucide `check`. */
export function CheckGlyph(props: GlyphProps) {
  return (
    <Glyph name="check" {...props}>
      <path d="M20 6 9 17l-5-5" />
    </Glyph>
  );
}

/** Lucide `split`: a choice between ways. */
export function SplitGlyph(props: GlyphProps) {
  return (
    <Glyph name="split" {...props}>
      <path d="M16 3h5v5" />
      <path d="M8 3H3v5" />
      <path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3" />
      <path d="m15 9 6-6" />
    </Glyph>
  );
}

/** Lucide `badge-check`: a yes or no. */
export function ApproveGlyph(props: GlyphProps) {
  return (
    <Glyph name="approve" {...props}>
      <path d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z" />
      <path d="m9 12 2 2 4-4" />
    </Glyph>
  );
}

/** Lucide `hand`: a task for the user's own hands. */
export function HandGlyph(props: GlyphProps) {
  return (
    <Glyph name="hand" {...props}>
      <path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2" />
      <path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2" />
      <path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </Glyph>
  );
}

/** Lucide `thumbs-up`: the recommended answer. */
export function ThumbGlyph(props: GlyphProps) {
  return (
    <Glyph name="thumb" {...props}>
      <path d="M7 10v12" />
      <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
    </Glyph>
  );
}

/** Lucide `circle-check`: settled. */
export function CircleCheckGlyph(props: GlyphProps) {
  return (
    <Glyph name="circle-check" {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </Glyph>
  );
}

/** Lucide `bell`: snooze. */
export function BellGlyph(props: GlyphProps) {
  return (
    <Glyph name="bell" {...props}>
      <path d="M10.268 21a2 2 0 0 0 3.464 0" />
      <path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" />
    </Glyph>
  );
}

/** Lucide `x`: dismiss. */
export function XGlyph(props: GlyphProps) {
  return (
    <Glyph name="x" {...props}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </Glyph>
  );
}

/** Lucide `chevron-down`. */
export function ChevronDownGlyph(props: GlyphProps) {
  return (
    <Glyph name="chevron-down" {...props}>
      <path d="m6 9 6 6 6-6" />
    </Glyph>
  );
}

/** Lucide `chevron-right`: the breadcrumb separator. */
export function ChevronRightGlyph(props: GlyphProps) {
  return (
    <Glyph name="chevron-right" {...props}>
      <path d="m9 18 6-6-6-6" />
    </Glyph>
  );
}

/** Lucide `arrow-up-right`: open the thread. */
export function ArrowUpRightGlyph(props: GlyphProps) {
  return (
    <Glyph name="arrow-up-right" {...props}>
      <path d="M7 7h10v10" />
      <path d="M7 17 17 7" />
    </Glyph>
  );
}

/** Lucide `plug-zap`: the Inbox is not connected. */
export function UnpluggedGlyph(props: GlyphProps) {
  return (
    <Glyph name="unplugged" {...props}>
      <path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z" />
      <path d="m2 22 3-3" />
      <path d="M7.5 13.5 10 11" />
      <path d="M10.5 16.5 13 14" />
      <path d="m18 3-4 4h6l-4 4" />
    </Glyph>
  );
}

/** Lucide `ban`: reject, "this is not an inbox item". */
export function BanGlyph(props: GlyphProps) {
  return (
    <Glyph name="ban" {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="m4.9 4.9 14.2 14.2" />
    </Glyph>
  );
}

/** Lucide `panel-right`: open in the side panel. */
export function PanelRightGlyph(props: GlyphProps) {
  return (
    <Glyph name="panel-right" {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M15 3v18" />
    </Glyph>
  );
}

/** Lucide `reply`: answer in your own words. */
export function ReplyGlyph(props: GlyphProps) {
  return (
    <Glyph name="reply" {...props}>
      <path d="m9 17-5-5 5-5" />
      <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
    </Glyph>
  );
}

/** Lucide `alarm-clock`: snooze. */
export function AlarmGlyph(props: GlyphProps) {
  return (
    <Glyph name="alarm" {...props}>
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9v4l2 2" />
      <path d="M5 3 2 6" />
      <path d="m22 6-3-3" />
      <path d="M6.38 18.7 4 21" />
      <path d="M17.64 18.67 20 21" />
    </Glyph>
  );
}

/** Lucide `ellipsis`: more actions. */
export function EllipsisGlyph(props: GlyphProps) {
  return (
    <Glyph name="ellipsis" {...props}>
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </Glyph>
  );
}

/** Lucide `sparkle`: the agent's own words. */
export function SparkleGlyph(props: GlyphProps) {
  return (
    <Glyph name="sparkle" {...props}>
      <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
    </Glyph>
  );
}

/** Lucide `message-square-text`: steer, and an agent message. */
export function MessageGlyph(props: GlyphProps) {
  return (
    <Glyph name="message" {...props}>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      <path d="M13 8H7" />
      <path d="M17 12H7" />
    </Glyph>
  );
}

/** Lucide `square-pen`: new chat. */
export function PenGlyph(props: GlyphProps) {
  return (
    <Glyph name="pen" {...props}>
      <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
    </Glyph>
  );
}

/** Lucide `arrow-left`. */
export function ArrowLeftGlyph(props: GlyphProps) {
  return (
    <Glyph name="arrow-left" {...props}>
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </Glyph>
  );
}

/** Lucide `arrow-up`: send. */
export function ArrowUpGlyph(props: GlyphProps) {
  return (
    <Glyph name="arrow-up" {...props}>
      <path d="m5 12 7-7 7 7" />
      <path d="M12 19V5" />
    </Glyph>
  );
}

/** Lucide `chevron-up`. */
export function ChevronUpGlyph(props: GlyphProps) {
  return (
    <Glyph name="chevron-up" {...props}>
      <path d="m18 15-6-6-6 6" />
    </Glyph>
  );
}

/** Lucide `archive`. */
export function ArchiveGlyph(props: GlyphProps) {
  return (
    <Glyph name="archive" {...props}>
      <rect width="20" height="5" x="2" y="3" rx="1" />
      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </Glyph>
  );
}

/** Lucide `eye-off`: don't show again. */
export function EyeOffGlyph(props: GlyphProps) {
  return (
    <Glyph name="eye-off" {...props}>
      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
      <path d="m2 2 20 20" />
    </Glyph>
  );
}

/** Lucide `user`: waiting on you. */
export function UserGlyph(props: GlyphProps) {
  return (
    <Glyph name="user" {...props}>
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </Glyph>
  );
}

/** Lucide `circle-help`: the agent asked. */
export function AskGlyph(props: GlyphProps) {
  return (
    <Glyph name="ask" {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
      <path d="M12 17h.01" />
    </Glyph>
  );
}

/** Lucide `radar`: the empty state. */
export function RadarGlyph(props: GlyphProps) {
  return (
    <Glyph name="radar" {...props}>
      <path d="M19.07 4.93A10 10 0 0 0 6.99 3.34" />
      <path d="M4 6h.01" />
      <path d="M2.29 9.62A10 10 0 1 0 21.31 8.35" />
      <path d="M16.24 7.76A6 6 0 1 0 8.23 16.67" />
      <path d="M12 18h.01" />
      <path d="M17.99 11.66A6 6 0 0 1 15.77 16.67" />
      <circle cx="12" cy="12" r="2" />
      <path d="m13.41 10.59 5.66-5.66" />
    </Glyph>
  );
}

/** Lucide `list`: the focus view's item list on a narrow pane. */
export function ListGlyph(props: GlyphProps) {
  return (
    <Glyph name="list" {...props}>
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
      <path d="M3 6h.01" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
      <path d="M8 6h13" />
    </Glyph>
  );
}

/** Lucide `undo-2`: Reopen. */
export function UndoGlyph(props: GlyphProps) {
  return (
    <Glyph name="undo" {...props}>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
    </Glyph>
  );
}
