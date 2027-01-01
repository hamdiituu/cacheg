// last and end are exclusive. Keep a row available even before measurement.
export function virtualWindow(scrollTop: number, height: number, count: number, rowHeight: number, overscan: number) {
  const viewport = Math.max(0, height);
  const top = Math.max(0, Math.min(scrollTop || 0, count * rowHeight - viewport));
  const first = Math.min(Math.floor(top / rowHeight), Math.max(0, count - 1));
  const last = Math.min(count, Math.max(first + 1, Math.ceil((top + viewport) / rowHeight)));
  return { top, first, last, start: Math.max(0, first - overscan), end: Math.min(count, last + overscan) };
}
