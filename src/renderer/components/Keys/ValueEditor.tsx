import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { KeyTypeBadge } from './KeyColours.js';
import { checkItemRows, itemRowsDirty, ItemRows, itemsToWrite, newItemRow } from './ItemRows.js';
import { ValueInput } from './ValueInput.js';
import type { EditableKind, EncodedValue, KeyScope, KeyTtl, KeyWrite, ValueCell } from '../../../shared/domain/index.js';
import { VALUE_MAX_BYTES, VALUE_ROW_BYTES } from '../../../shared/domain/index.js';
import { keyBytes } from './key-names.js';
import { checkValue, createKinds, emptyValue as empty, formatDraft, initialExpiry, initialValue, kindNames, savedDraft, ttlDuration, ttlNote, ttlUnits, validHazelcastValue, validScore, type ExpiryUnit } from './value-edit.js';
import { localExpiry } from './key-ttl.js';
import { registerValueDraft } from './value-drafts.js';

export type EditMode = 'create' | 'save' | 'addItem' | 'saveItem' | 'ttl';

export function ValueEditor({ id, tabId, scope, mode, kind: currentKind, cells, single, currentTtl, busy, disabled, overwrite, json = false, onSave, onCancel, onDiscard }: {
  id: string; tabId: string; scope: KeyScope; mode: EditMode; kind: EditableKind; cells?: ValueCell[]; single?: EncodedValue; currentTtl?: KeyTtl;
  busy: boolean; disabled?: boolean; overwrite?: boolean; json?: boolean; onSave(input: KeyWrite): void; onCancel(): void; onDiscard(): void;
}) {
  const [kind, setKind] = useState(currentKind);
  const [name, setName] = useState('');
  const [opened] = useState(() => {
    const value = single ?? (mode === 'saveItem' && (currentKind === 'list' || currentKind === 'hash') ? initialValue(cells?.[1]) : empty);
    const member = mode === 'saveItem' ? initialValue(cells?.[0]) : empty;
    return { value, member, valueDraft: formatDraft(value), memberDraft: formatDraft(member),
      score: currentKind === 'zset' && cells?.[1]?.kind === 'text' ? cells[1].value : '0',
      expiry: initialExpiry(scope.kind, mode === 'ttl' ? currentTtl : undefined) };
  });
  const [expiry, setExpiry] = useState(opened.expiry);
  const [value, setValue] = useState(opened.valueDraft);
  const [member, setMember] = useState(opened.memberDraft);
  const [score, setScore] = useState(opened.score);
  const [rows, setRows] = useState(() => [newItemRow(currentKind)]);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState('');
  const create = mode === 'create';
  const hazelcast = scope.kind === 'hazelcast';
  const existing = mode === 'saveItem';
  const collection = kind === 'hash' || kind === 'list' || kind === 'set' || kind === 'zset';
  const showRows = (create && collection) || (kind === 'stream' && (create || mode === 'addItem'));
  const showMember = mode !== 'ttl' && !showRows && ((kind === 'hash' && !existing) || kind === 'set' || kind === 'zset');
  const showValue = mode !== 'ttl' && !showRows && kind !== 'set' && kind !== 'zset';
  const showTtl = create || mode === 'ttl';
  const memberHex = existing && opened.member.format === 'hex';
  const valueHex = !hazelcast && opened.value.format === 'hex';

  const ttl = expiry.persist ? 'persist' : ttlDuration(expiry.amount, expiry.unit, scope.kind);
  const date = ttl && ttl !== 'persist' ? now + Number(ttl) * (scope.kind === 'memcached' ? 1000 : 1) : undefined;
  const draftValue = savedDraft(opened.value, opened.valueDraft, value);
  const draftMember = savedDraft(opened.member, opened.memberDraft, member);
  const dirty = kind !== currentKind || name !== '' || (showValue && draftValue !== opened.value)
    || (showMember && draftMember !== opened.member) || (kind === 'zset' && score !== opened.score) || (showRows && itemRowsDirty(rows))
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
    const body = kind === 'json' ? { ...draftValue, format: 'json' as const } : draftValue;
    const problem = (create && !name ? 'Enter a key name.' : '')
      || (showTtl && !ttl ? 'Enter a positive duration within range using the server’s time resolution, or choose Remove expiry.' : '')
      || (showRows ? checkItemRows(kind, rows) : '')
      || (showMember ? checkValue(draftMember, limit) : '')
      || (showValue ? checkValue(body, limit) : '')
      || (showValue && hazelcast && !validHazelcastValue(kind, body.text) ? `Enter a valid ${kindNames[kind]} value.` : '')
      || (kind === 'zset' && mode !== 'ttl' && !showRows && !validScore(score) ? 'Enter a valid sorted set score.' : '');
    setError(problem);
    if (problem) return;
    onSave({
      action: mode, kind, value: showValue ? body : undefined, member: showMember ? draftMember : undefined,
      score: kind === 'zset' && mode !== 'ttl' && !showRows ? score : undefined,
      items: showRows ? itemsToWrite(kind, rows) : undefined, ttl: showTtl ? ttl : undefined,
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
          const next = event.target.value as EditableKind;
          setKind(next);
          setRows([newItemRow(next)]);
          setError('');
          setValue(empty);
          setMember(empty);
        }}>
          {createKinds(scope.kind, json).map((option) => <option key={option} value={option}>{kindNames[option]}</option>)}
        </select></label>
        <KeyTypeBadge type={kind} />
      </div>}
      {create && scope.kind === 'redis' && <p className="keys-write-note">{json ? '' : 'This server has no JSON type. A string can hold JSON. '}Vector sets and time series cannot be created here.</p>}
      {showRows && <ItemRows kind={kind} rows={rows} onChange={setRows} single={!create} disabled={busy || disabled} />}
      {showMember && <ValueInput label={kind === 'hash' ? 'Field' : 'Member'} value={member} onChange={setMember} disabled={busy || disabled} binary={memberHex} wasJson={opened.member.format === 'json'} />}
      {showValue && <ValueInput label={kind === 'list' ? 'List item' : 'Value'} value={value} onChange={setValue}
        disabled={busy || disabled} binary={valueHex} wasJson={opened.value.format === 'json'} type={hazelcast || kind === 'json' ? kind : undefined} />}
      {kind === 'zset' && mode !== 'ttl' && !showRows && <label className="form-field">Score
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
      <button className="btn btn-primary" type="submit" disabled={busy || disabled}>{busy ? 'Saving…' : overwrite && mode !== 'addItem' ? 'Overwrite' : 'Save'}</button>
    </div>
  </form>;
}

export function ConfirmKeyWrite({ title, message, confirm, children, onCancel, onConfirm }: {
  title: string; message: string; confirm: string; children?: React.ReactNode; onCancel(): void; onConfirm(): void;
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
    {children}
  </dialog>;
}
