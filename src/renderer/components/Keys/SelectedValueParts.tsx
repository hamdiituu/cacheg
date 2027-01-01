import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { CopyButton } from '../Common/CopyButton.js';
import { ColouredCell } from './KeyColours.js';
import { JsonTokens, longLineMessage } from './JsonSyntax.js';
import { LargeValueText } from './large-value.js';
import { hasUncolouredLine, jsonColourLength, jsonColours } from './json-syntax.js';
import type { ValuePart, ValueRow } from './value-table.js';

const pageSize = 24;

export function SelectedValueParts({ row }: { row: ValueRow }) {
  const [page, setPage] = useState(0);
  const first = Math.min(page * pageSize, Math.max(0, Math.ceil(row.partCount / pageSize) - 1) * pageSize);
  const end = Math.min(first + pageSize, row.partCount);
  const parts = useMemo(() => row.parts(first, end), [row, first, end]);
  return <div className="keys-selected-parts">
    {parts.map((part, index) => <SelectedValuePart key={first + index} part={part} />)}
    {row.partCount > pageSize && <div className="keys-value-actions">
      <button type="button" className="btn" disabled={first === 0} onClick={() => setPage(first / pageSize - 1)}>Previous parts</button>
      <span>{first + 1}–{end} of {row.partCount}</span>
      <button type="button" className="btn" disabled={end === row.partCount} onClick={() => setPage(first / pageSize + 1)}>Next parts</button>
    </div>}
  </div>;
}

function SelectedValuePart({ part }: { part: ValuePart }) {
  const { label, kind, text, field, copy } = part;
  const tokens = useMemo(() => kind === 'json' ? jsonColours(text) : undefined, [kind, text]);
  const large = text.length > jsonColourLength || (kind === 'json' && !tokens);
  return <section aria-label={field === undefined ? label : `Value of ${field.slice(0, 180)}`}>
    <div className="copy-cell">
      {field === undefined ? <strong>{label}</strong> : <>
        <span className="copy-cell-text"><ColouredCell kind="field" text={field.length > 180 ? `${field.slice(0, 180)}…` : field} /></span>
        <CopyButton action={{ label: 'Copy field name', read: () => field }} />
      </>}
    </div>
    {large && kind === 'json' && hasUncolouredLine(text) && <p className="keys-write-note" role="status">{longLineMessage}</p>}
    <div className="keys-selected-value">
      {large ? <LargePart label={label} kind={kind} text={text} />
        : <pre tabIndex={0}>{tokens ? <span data-value-kind="json"><JsonTokens tokens={tokens} /></span>
          : <ColouredCell kind={kind} text={text} />}</pre>}
      {copy && <CopyButton action={copy} />}
    </div>
  </section>;
}

function LargePart({ label, kind, text }: Pick<ValuePart, 'label' | 'kind' | 'text'>) {
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);
  return <div ref={host} className="keys-selected-large" data-value-kind={kind}>
    {visible && <Suspense fallback={<p role="status">Opening item…</p>}>
      <LargeValueText label={label} value={text} plain={kind !== 'json'} />
    </Suspense>}
  </div>;
}
