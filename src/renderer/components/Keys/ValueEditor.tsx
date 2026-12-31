import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { KeyTypeBadge } from './KeyColours.js';
import { largeJsonLength } from './large-value.js';
import { ValueTextInput } from './ValueTextInput.js';
import type { EditableKind, EncodedValue, KeyScope, KeyTtl, KeyWrite, ValueCell, ValueFormat } from '../../../shared/domain/index.js';
import { VALUE_MAX_BYTES, VALUE_ROW_BYTES } from '../../../shared/domain/index.js';
import { keyBytes } from './key-names.js';
import { checkValue, formatDraft, hazelcastKinds, initialExpiry, initialValue, kindNames, redisKinds, savedDraft, ttlDuration, ttlNote, ttlUnits, validHazelcastValue, validScore, type ExpiryUnit } from './value-edit.js';
import { parseValueJson } from './value-json.js';
import { localExpiry } from './key-ttl.js';
import { registerValueDraft } from './value-drafts.js';

export type EditMode = 'create' | 'save' | 'addItem' | 'saveItem' | 'ttl';
const empty: EncodedValue = { format: 'text', text: '' };
function openDraft(value: EncodedValue): EncodedValue {
  if (value.format !== 'json' || value.text.length <= largeJsonLength) return formatDraft(value);
  return { ...value, text: value.text.replace(/\r\n?/g, '\n') };
}

export function ValueEditor({ id, tabId, scope, mode, kind: currentKind, cells, single, currentTtl, busy, disabled, overwrite, onSave, onCancel, onDiscard }: {
  id: string; tabId: string; scope: KeyScope; mode: EditMode; kind: EditableKind; cells?: ValueCell[]; single?: EncodedValue; currentTtl?: KeyTtl;
  busy: boolean; disabled?: boolean; overwrite?: boolean; onSave(input: KeyWrite): void; onCancel(): void; onDiscard(): void;
}) {
  const [kind, setKind] = useState(currentKind);
  const [name, setName] = useState('');
  const [opened] = useState(() => {
    const value = single ?? (mode === 'saveItem' && (currentKind === 'list' || currentKind === 'hash') ? initialValue(cells?.[1]) : empty);
    const member = mode === 'saveItem' ? initialValue(cells?.[0]) : empty;
    return { value, member, valueDraft: openDraft(value), memberDraft: openDraft(member),
      score: currentKind === 'zset' && cells?.[1]?.kind === 'text' ? cells[1].value : '0',
      expiry: initialExpiry(scope.kind, mode === 'ttl' ? currentTtl : undefined) };
  });
  const [expiry, setExpiry] = useState(opened.expiry);
  const [value, setValue] = useState(opened.valueDraft);
  const [member, setMember] = useState(opened.memberDraft);
  const [score, setScore] = useState(opened.score);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState('');
  const create = mode === 'create';
  const hazelcast = scope.kind === 'hazelcast';
  const existing = mode === 'saveItem';
  const showMember = mode !== 'ttl' && ((kind === 'hash' && !existing) || kind === 'set' || kind === 'zset');
  const showValue = mode !== 'ttl' && kind !== 'set' && kind !== 'zset';
  const showTtl = create || mode === 'ttl';
  const memberHex = existing && opened.member.format === 'hex';
  const valueHex = !hazelcast && opened.value.format === 'hex';
  const collection = kind === 'hash' || kind === 'list' || kind === 'set' || kind === 'zset';

  const ttl = expiry.persist ? 'persist' : ttlDuration(expiry.amount, expiry.unit, scope.kind);
  const date = ttl && ttl !== 'persist' ? now + Number(ttl) * (scope.kind === 'memcached' ? 1000 : 1) : undefined;
  const draftValue = savedDraft(opened.value, opened.valueDraft, value);
  const draftMember = savedDraft(opened.member, opened.memberDraft, member);
  const dirty = kind !== currentKind || name !== '' || (showValue && draftValue !== opened.value)
    || (showMember && draftMember !== opened.member) || (kind === 'zset' && score !== opened.score)
    || (showTtl && (expiry.persist !== opened.expiry.persist || (!expiry.persist
      && (expiry.unit !== opened.expiry.unit || expiry.amount !== opened.expiry.amount))));
  useLayoutEffect(() => registerValueDraft(id, tabId, busy, dirty, onDiscard), [id, tabId, busy, dirty, onDiscard]);
  useEffect(() => {
    if (!showTtl || expiry.persist) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [showTtl, expiry.persist]);

  function save() {
    const limit = collection ? VALUE_ROW_BYTES : VALUE_MAX_BYTES;
    const body = hazelcast && kind === 'json' ? { ...draftValue, format: 'json' as const } : draftValue;
    const problem = (create && !name ? 'Enter a key name.' : '')
      || (showTtl && !ttl ? 'Enter a positive duration within range using the server’s time resolution, or choose Remove expiry.' : '')
      || (showMember ? checkValue(draftMember, limit) : '')
      || (showValue ? checkValue(body, limit) : '')
      || (showValue && hazelcast && !validHazelcastValue(kind, body.text) ? `Enter a valid ${kindNames[kind]} value.` : '')
      || (kind === 'zset' && mode !== 'ttl' && !validScore(score) ? 'Enter a valid sorted set score.' : '');
    setError(problem);
    if (problem) return;
    onSave({
      action: mode, kind, value: showValue ? body : undefined, member: showMember ? draftMember : undefined,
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
        <KeyTypeBadge type={kind} />
      </div>}
      {showMember && <ValueInput label={kind === 'hash' ? 'Field' : 'Member'} value={member} onChange={setMember} disabled={busy || disabled} binary={memberHex} wasJson={opened.member.format === 'json'} />}
      {showValue && <ValueInput label={kind === 'list' ? 'List item' : 'Value'} value={value} onChange={setValue}
        disabled={busy || disabled} binary={valueHex} wasJson={opened.value.format === 'json'} type={hazelcast ? kind : undefined} />}
      {kind === 'zset' && mode !== 'ttl' && <label className="form-field">Score
        <input className="form-input" value={score} onChange={(event) => setScore(event.target.value)} maxLength={128} />
      </label>}
      {showTtl && <>
        <div className="keys-value-actions">
          <label className="form-field">Expiry
            <select className="form-input" value={expiry.persist ? 'persist' : 'after'}
              onChange={(event) => {
                setNow(Date.now());
                setExpiry({ ...expiry, persist: event.target.value === 'persist' });
              }}>
              <option value="after">Expire after</option>
              <option value="persist">{create ? 'No expiry' : 'Remove expiry'}</option>
            </select>
          </label>
          {!expiry.persist && <>
            <label className="form-field">TTL amount
              <input className="form-input" value={expiry.amount} maxLength={26} inputMode="decimal"
                onChange={(event) => { setNow(Date.now()); setExpiry({ ...expiry, amount: event.target.value }); }} />
            </label>
            <label className="form-field">TTL unit
              <select className="form-input" value={expiry.unit}
                onChange={(event) => { setNow(Date.now()); setExpiry({ ...expiry, unit: event.target.value as ExpiryUnit }); }}>
                {ttlUnits(scope.kind).map((unit) => <option key={unit} value={unit}>{unit}</option>)}
              </select>
            </label>
          </>}
        </div>
        {date !== undefined && <p className="keys-write-note">Estimated expiry · <time>{localExpiry(date)}</time></p>}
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

function ValueInput({ label, value, onChange, binary, wasJson, type, disabled }: {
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
