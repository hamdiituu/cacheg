import { Suspense, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { colourLimitMessage, JsonTokens, longLineMessage } from './JsonSyntax.js';
import { LargeValueText } from './large-value.js';
import { hasUncolouredLine, jsonColours } from './json-syntax.js';

export function ValueTextInput({ id, label, value, json, disabled, onChange }: {
  id: string; label: string; value: string; json: boolean; disabled?: boolean; onChange(text: string): void;
}) {
  // Hold the editor choice for the life of the draft so crossing the limit
  // while typing does not replace the input or clear its undo stack.
  const [large] = useState(() => json && !jsonColours(value));
  if (large) return <div className="value-text-input">
    <Suspense fallback={<p role="status">Opening editor…</p>}>
      <LargeValueText label={label} value={value} disabled={disabled} onChange={onChange} />
    </Suspense>
    {json && hasUncolouredLine(value) && <p className="keys-write-note">{longLineMessage}</p>}
  </div>;
  return <NativeValueTextInput id={id} value={value} json={json} onChange={onChange} />;
}

function NativeValueTextInput({ id, value, json, onChange }: {
  id: string; value: string; json: boolean; onChange(text: string): void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLPreElement>(null);
  const [composing, setComposing] = useState(false);
  const tokens = useMemo(() => json && !composing ? jsonColours(value) : undefined, [value, json, composing]);

  function syncScroll() {
    if (!mirror.current || !input.current) return;
    mirror.current.scrollTop = input.current.scrollTop;
    mirror.current.scrollLeft = input.current.scrollLeft;
  }
  useLayoutEffect(syncScroll, [tokens]);

  return <div className="value-text-input">
    <div className="value-text-layer">
      {tokens && <pre className="form-input value-text-mirror" ref={mirror} aria-hidden="true"><JsonTokens tokens={tokens} />{'\n'}</pre>}
      <textarea className="form-input" ref={input} id={id} rows={4} maxLength={6_291_456} value={value}
        wrap={json ? 'off' : 'soft'} data-coloured={!!tokens} spellCheck={false}
        aria-describedby={json && !tokens && !composing ? id + '-colour-limit' : undefined}
        onScroll={syncScroll} onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
        onChange={(event) => onChange(event.target.value)} />
    </div>
    {json && !tokens && !composing && <p id={id + '-colour-limit'} className="keys-write-note">{colourLimitMessage}</p>}
  </div>;
}
