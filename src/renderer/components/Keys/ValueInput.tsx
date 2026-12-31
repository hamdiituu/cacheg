import { useId, useState } from 'react';
import type { EditableKind, EncodedValue, ValueFormat } from '../../../shared/domain/index.js';
import { ValueTextInput } from './ValueTextInput.js';
import { formatDraft } from './value-edit.js';
import { parseValueJson } from './value-json.js';

export function ValueInput({ label, value, onChange, binary, wasJson, type, disabled }: {
  label: string; value: EncodedValue; onChange(value: EncodedValue): void; binary?: boolean; wasJson?: boolean; type?: EditableKind; disabled?: boolean;
}) {
  const [formatError, setFormatError] = useState(false);
  const inputId = useId();
  const json = value.format === 'json' || type === 'json';
  return <>
    <div className="keys-value-actions">
      {(!type || type === 'string' || binary) && <label className="form-field">{label} format
        <select className="form-input" value={value.format} disabled={binary}
          onChange={(event) => onChange({ ...value, format: event.target.value as ValueFormat })}>
          {!binary && <><option value="text">Text</option><option value="json">JSON</option></>}
          {!type && !wasJson && <option value="hex">Hex</option>}
        </select>
      </label>}
      {json && <button className="btn" type="button" onClick={() => {
        const formatted = formatDraft({ ...value, format: 'json' });
        setFormatError(formatted.text === value.text && !parseValueJson(value.text));
        onChange(formatted);
      }}>Format</button>}
    </div>
    {formatError && <p className="error-banner" role="alert">Enter valid JSON before formatting.</p>}
    <div className={`form-field${type === 'boolean' ? '' : ' keys-editor-text'}`}>
      <label htmlFor={inputId}>{label}</label>
      {type === 'boolean' ? <select id={inputId} className="form-input" value={value.text} onChange={(event) => onChange({ format: 'text', text: event.target.value })}>
        <option value="" disabled>Choose a boolean</option><option value="true">true</option><option value="false">false</option>
      </select> : <ValueTextInput id={inputId} label={label} value={value.text} json={json} disabled={disabled}
        onChange={(text) => { setFormatError(false); onChange({ ...value, text }); }} />}
    </div>
  </>;
}
