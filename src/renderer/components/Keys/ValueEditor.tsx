import { useLayoutEffect, useRef, useState } from 'react';
import type { EditableKind, EncodedValue, KeyScope, KeyWrite, ValueCell, ValueFormat } from '../../../shared/domain/index.js';
import { VALUE_MAX_BYTES, VALUE_ROW_BYTES } from '../../../shared/domain/index.js';
import { keyBytes } from './key-names.js';
import { checkValue, hazelcastKinds, initialValue, kindNames, redisKinds, ttlNote, validHazelcastValue, validScore, validTtl } from './value-edit.js';

export type EditMode = 'create' | 'save' | 'addItem' | 'saveItem' | 'ttl';
const empty: EncodedValue = { format: 'text', text: '' };

export function ValueEditor({ scope, mode, kind: currentKind, cells, single, busy, disabled, overwrite, onSave, onCancel }: {
  scope: KeyScope; mode: EditMode; kind: EditableKind; cells?: ValueCell[]; single?: EncodedValue;
  busy: boolean; disabled?: boolean; overwrite?: boolean; onSave(input: KeyWrite): void; onCancel(): void;
}) {
  const [kind, setKind] = useState(currentKind);
  const [name, setName] = useState('');
  const [ttl, setTtl] = useState(mode === 'ttl' ? '' : 'persist');
  const [value, setValue] = useState(single ?? initialValue(cells?.[1]));
  const [member, setMember] = useState(initialValue(cells?.[0]));
  const [score, setScore] = useState(cells?.[1]?.kind === 'text' ? cells[1].value : '0');
  const [error, setError] = useState('');
  const create = mode === 'create';
  const hazelcast = scope.kind === 'hazelcast';
  const existing = mode === 'saveItem';
  const showMember = mode !== 'ttl' && ((kind === 'hash' && !existing) || kind === 'set' || kind === 'zset');
  const showValue = mode !== 'ttl' && kind !== 'set' && kind !== 'zset';
  const showTtl = create || mode === 'ttl';
  const memberHex = existing && initialValue(cells?.[0]).format === 'hex';
  const valueHex = !hazelcast && (single?.format === 'hex' || (existing && initialValue(cells?.[1]).format === 'hex'));
  const collection = kind === 'hash' || kind === 'list' || kind === 'set' || kind === 'zset';

  function save() {
    const limit = collection ? VALUE_ROW_BYTES : VALUE_MAX_BYTES;
    const body = hazelcast && kind === 'json' ? { ...value, format: 'json' as const } : value;
    const problem = (create && !name ? 'Enter a key name.' : '')
      || (showTtl && !validTtl(ttl, scope.kind) ? 'Enter a positive whole duration within range, or choose Remove expiry.' : '')
      || (showMember ? checkValue(member, limit) : '')
      || (showValue ? checkValue(body, limit) : '')
      || (showValue && hazelcast && !validHazelcastValue(kind, body.text) ? `Enter a valid ${kindNames[kind]} value.` : '')
      || (kind === 'zset' && mode !== 'ttl' && !validScore(score) ? 'Enter a valid sorted set score.' : '');
    setError(problem);
    if (problem) return;
    onSave({
      action: mode, kind, value: showValue ? body : undefined, member: showMember ? member : undefined,
      score: kind === 'zset' && mode !== 'ttl' ? score : undefined, ttl: showTtl ? ttl : undefined,
      scope: create ? scope : undefined, name: create ? keyBytes(name) : undefined,
    });
  }

  return <form className="keys-value-editor" aria-label={create ? 'Create key' : mode === 'ttl' ? 'Edit TTL' : 'Edit value'}
    onSubmit={(event) => { event.preventDefault(); if (!busy && !disabled) save(); }}>
    <fieldset disabled={busy || disabled}>
      {create && <div className="keys-value-actions">
        <label className="form-field">New key name<input className="form-input" maxLength={4096} value={name}
          onChange={(event) => setName(event.target.value)} autoFocus /></label>
        <label className="form-field">Value type<select className="form-input" value={kind} onChange={(event) => {
          setKind(event.target.value as EditableKind);
          setValue(empty);
          setMember(empty);
        }}>
          {(scope.kind === 'redis' ? redisKinds : hazelcast ? hazelcastKinds : ['item'] as const)
            .map((option) => <option key={option} value={option}>{kindNames[option]}</option>)}
        </select></label>
      </div>}
      {showMember && <ValueInput label={kind === 'hash' ? 'Field' : 'Member'} value={member} onChange={setMember} binary={memberHex} />}
      {showValue && <ValueInput label={kind === 'list' ? 'List item' : 'Value'} value={value} onChange={setValue}
        binary={valueHex} type={hazelcast ? kind : undefined} />}
      {kind === 'zset' && mode !== 'ttl' && <label className="form-field">Score
        <input className="form-input" value={score} onChange={(event) => setScore(event.target.value)} maxLength={128} />
      </label>}
      {showTtl && <>
        <div className="keys-value-actions">
          <label className="form-field">Expiry
            <select className="form-input" value={ttl === 'persist' ? 'persist' : 'after'}
              onChange={(event) => setTtl(event.target.value === 'persist' ? 'persist' : '')}>
              <option value="after">Expire after</option>
              <option value="persist">{create ? 'No expiry' : 'Remove expiry'}</option>
            </select>
          </label>
          {ttl !== 'persist' && <label className="form-field">TTL ({scope.kind === 'memcached' ? 'seconds' : 'milliseconds'})
            <input className="form-input" value={ttl} maxLength={32} inputMode="numeric" onChange={(event) => setTtl(event.target.value)} />
          </label>}
        </div>
        <p className="keys-write-note">{ttlNote(scope.kind)}</p>
      </>}
      {scope.kind === 'memcached' && (mode === 'save' || mode === 'ttl') &&
        <p className="keys-write-note">Memcached checks the item’s CAS token. Other clients can touch its expiry without changing that token.</p>}
      {hazelcast && mode === 'save' && <p className="keys-write-note">Hazelcast resets expiry on replacement. CacheG restores the remaining TTL under a lock. The exact expiry and idle deadline may move, and an interrupted save can leave the map default in effect.</p>}
      {kind === 'hash' && existing && <p className="keys-write-note">The server must support preserving the field’s current expiry for an expiring field to be edited.</p>}
    </fieldset>
    {error && <p className="error-banner" role="alert">{error}</p>}
    <div className="keys-value-actions">
      <button className="btn" type="button" onClick={onCancel} disabled={busy}>Cancel</button>
      <button className="btn btn-primary" type="submit" disabled={busy || disabled}>{busy ? 'Saving…' : overwrite ? 'Overwrite' : 'Save'}</button>
    </div>
  </form>;
}

function ValueInput({ label, value, onChange, binary, type }: {
  label: string; value: EncodedValue; onChange(value: EncodedValue): void; binary?: boolean; type?: EditableKind;
}) {
  return <>
    {(!type || binary) && <label className="form-field">{label} format
      <select className="form-input" value={value.format} disabled={binary}
        onChange={(event) => onChange({ ...value, format: event.target.value as ValueFormat })}>
        {!binary && <><option value="text">Text</option><option value="json">JSON</option></>}
        <option value="hex">Hex</option>
      </select>
    </label>}
    <label className="form-field">{label}
      {type === 'boolean' ? <select className="form-input" value={value.text} onChange={(event) => onChange({ format: 'text', text: event.target.value })}>
        <option value="" disabled>Choose a boolean</option><option value="true">true</option><option value="false">false</option>
      </select> : <textarea className="form-input" rows={4} maxLength={6_291_456} value={value.text}
        spellCheck={false} onChange={(event) => onChange({ ...value, text: event.target.value })} />}
    </label>
  </>;
}

export function ConfirmKeyWrite({ title, message, confirm, onCancel, onConfirm }: {
  title: string; message: string; confirm: string; onCancel(): void; onConfirm(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className="keys-write-dialog" aria-label={title} onCancel={(event) => { event.preventDefault(); onCancel(); }}>
    <strong>{title}</strong>
    <p>{message}</p>
    <div className="keys-value-actions">
      <button className="btn" type="button" autoFocus onClick={onCancel}>Cancel</button>
      <button className="btn btn-danger" type="button" onClick={onConfirm}>{confirm}</button>
    </div>
  </dialog>;
}
