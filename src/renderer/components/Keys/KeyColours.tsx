import { useSyncExternalStore, type ReactNode } from 'react';
import type { KeyTtl } from '../../../shared/domain/index.js';
import { formatKeyTtl, ttlUrgency } from './key-ttl.js';
import { JsonSyntax } from './JsonSyntax.js';
import { keyTypeKind, keyTypeLabels, type CellKind } from './value-kinds.js';

export function KeyTypeBadge({ type }: { type: string }) {
  const kind = keyTypeKind(type);
  return <span className="key-type-badge" data-key-type={kind} title={type}>
    {kind === 'other' ? type : keyTypeLabels[kind]}
  </span>;
}

const kindLabels: Record<CellKind, string> = {
  text: 'String', number: 'Number', boolean: 'Boolean', null: 'Null',
  date: 'ISO date string', binary: 'Binary', field: 'Field', json: 'JSON', muted: '',
};

export function ColouredCell({ text, kind }: { text: string; kind: CellKind }) {
  if (!text) return <span className="value-cell-muted" title={kindLabels[kind]}>Empty</span>;
  return <span data-value-kind={kind} title={kindLabels[kind]}>{kind === 'json' ? <JsonSyntax text={text} /> : text}</span>;
}

const clockListeners = new Set<() => void>();
let timer: number | undefined;
let now = Date.now();
function subscribeClock(listener: () => void) {
  if (!clockListeners.size) {
    now = Date.now();
    timer = window.setInterval(() => {
      now = Date.now();
      for (const update of clockListeners) update();
    }, 1_000);
  }
  clockListeners.add(listener);
  return () => {
    clockListeners.delete(listener);
    if (!clockListeners.size) window.clearInterval(timer);
  };
}
const noSubscription = () => () => {};
const clockTime = () => now;

export function KeyTtlText({ ttl, children }: { ttl: KeyTtl; children?: ReactNode }) {
  const time = useSyncExternalStore(typeof ('millis' in ttl && ttl.millis) === 'number' ? subscribeClock : noSubscription, clockTime);
  const urgency = ttlUrgency(ttl, time);
  return <span data-ttl-urgency={urgency}>{formatKeyTtl(ttl, time)}
    {urgency === 'soon' ? ' · Expiring soon' : urgency === 'expired' ? ' · Expired' : ''}{children}
  </span>;
}
