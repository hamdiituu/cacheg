/** One 16px outline icon set, so the shell does not mix emoji and font glyphs. */
const paths = {
  chevron: <path d="m6 4 4 4-4 4" />,
  folder: <path d="M1.75 4.250h4.500l1.35 1.500h6.650v7H1.750z" />,
  home: <><path d="M2 7.25 8 2.500l6 4.75" /><path d="M3.5 6.500v7h3v-4h3v4h3v-7" /></>,
  plus: <path d="M8 3v10M3 8h10" />,
  copy: <><rect x="5" y="5" width="8" height="8" rx="1" /><path d="M3 10V3h7" /></>,
  edit: <><path d="m3 11-.5 2.5L5 13l7-7-2-2zM9 5l2 2" /></>,
  trash: <><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.75 8h5.5l.75-8M7 7v3.5m2-3.5v3.5" /></>,
  settings: <><path d="M2 4.500h6M12 4.500h2M2 11.500h2M8 11.500h6" /><circle cx="10" cy="4.5" r="1.75" /><circle cx="6" cy="11.5" r="1.75" /></>,
  search: <><circle cx="7" cy="7" r="4.25" /><path d="m10.25 10.25 3.25 3.25" /></>,
  connection: <><path d="M5.5 2v3M10.5 2v3M3.5 5h9v2.500a4.5 4.5 0 0 1-9 0Z" /><path d="M8 12v2.5" /></>,
  database: <><ellipse cx="8" cy="4" rx="5" ry="2.25" /><path d="M3 4v8c0 1.25 2.25 2.25 5 2.25s5-1 5-2.25V4M3 8c0 1.25 2.25 2.25 5 2.25s5-1 5-2.25" /></>,
  key: <><circle cx="5" cy="5.5" r="2.75" /><path d="m7 7.5 6.5 6.5m-2-2 2-2m-4 0 2-2" /></>,
  history: <><circle cx="8" cy="8" r="5.75" /><path d="M8 4.750V8l2.25 1.5" /></>,
  notes: <><path d="M3.5 2.500h9v11h-9z" /><path d="M6 5.500h4M6 8h4M6 10.500h2.5" /></>,
  update: <><path d="M8 10.500v-8M5 5.500l3-3 3 3" /><path d="M3 13.500h10" /></>,
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 14, style }: { name: IconName; size?: number; style?: React.CSSProperties }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flexShrink: 0, ...style }}
    >
      {paths[name]}
    </svg>
  );
}

/** Disclosure arrow of trees and menus: points right when closed, down when open. */
export function Chevron({ open, size = 12 }: { open: boolean; size?: number }) {
  return <Icon name="chevron" size={size} style={{ transform: open ? 'rotate(90deg)' : undefined }} />;
}
